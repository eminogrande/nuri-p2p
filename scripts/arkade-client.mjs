// nuri-side client agent: posts an Arkade -> Base USDC RFQ, funds the covenant it derives
// itself, claims the USDC, and refuses anything that does not match our own derivation.
// A recovery note is written BEFORE any funds move; --resume continues from it.
//
// usage: node --experimental-eventsource nuri-swap.mjs [sats] [--agent alice|bob]
//        node --experimental-eventsource nuri-swap.mjs --resume swaps/arkade-swap-<hash>.json
// --agent (env NURI_AGENT, default alice) picks which agent this run is: the
// Arkade identity and the EVM claim key it uses. alice = the "client" identity
// with MAKER_EVM_KEY, bob = the "solver" identity with TAKER_EVM_KEY. Only the
// identity and the key change; every check below is the same for both.
// HTTP is the default. For a directed Nostr RFQ instead, set NOSTR_RELAY and
// SOLVER_NOSTR_PUBKEY. QUOTE_ONLY=1 previews terms without authorizing funding.
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'
import { ArkAddress, RestEmulatorProvider } from '@arkade-os/sdk'
import { findLockups, deriveNostrIdentity } from './packages/solver-app/dist/index.js'
import { clientFundedLockupScript } from './packages/solver-arkade/dist/arkade/quoteLockup.js'
import { evmSendRequest } from '@arkade-os/swap/advanced'
import { openContext } from './nuri-arkade.mjs'  // from the same checkout
// Absolute repo paths, like ethers above: this file is copied next to nuri-arkade.mjs
// in the pinned solver checkout before it is run.
import { verifyArkadeRfqQuote } from '/root/nuri-p2p/src/arkade-quote.mjs'
import {
  V6, USDC, POLLS, POLL_SECONDS, checkCovenantInputs, checkSwap, checkWindows, locked, observedSince, provenLock,
  refuse as fail, fetchQuote, readNonce, safeMessage, saveNote, sats, units,
} from '/root/nuri-p2p/src/arkade-safety.mjs'
import { requestRfqQuote } from '/root/nuri-p2p/src/arkade-rfq-nostr.mjs'

// --open stops after the funding checks. Only --open --fund can spend a selected bid.
const OPEN = process.argv.includes('--open')
const FUND = process.argv.includes('--fund')
const say = (...a) => console.log(...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const NOTE_DIR = '/root/nuri-p2p/swaps'
const SOLVER_URL = process.env.SOLVER_URL ?? 'http://127.0.0.1:8899'
const notePath = (note) => `${NOTE_DIR}/arkade-swap-${note.paymentHash.slice(0, 12)}.json`

const claimNonce = wallet => readNonce(wallet.provider, wallet.address, 'pending')
// Which agent this run is: the Arkade identity it spends from and the EVM key
// it claims with. Nothing else about the run changes with the agent.
const agentArg = process.argv.indexOf('--agent')
const AGENT = (agentArg > -1 ? process.argv[agentArg + 1] : process.env.NURI_AGENT) ?? 'alice'
// A friend on their own machine joins without editing this file: NURI_AGENT_ROLES
// is a JSON object merged over the built-in map, e.g.
//   NURI_AGENT_ROLES='{"dave":{"role":"dave","evmKey":"DAVE_EVM_KEY"}}'
// Roles are Arkade identities in swaps/arkade.json; keys are EVM claim keys in
// swaps/keys.json. The original alice/bob defaults are unchanged.
const AGENTS = {
  alice: { role: 'client', evmKey: 'MAKER_EVM_KEY' },
  bob: { role: 'solver', evmKey: 'TAKER_EVM_KEY' },
  ...(process.env.NURI_AGENT_ROLES ? JSON.parse(process.env.NURI_AGENT_ROLES) : {}),
}
const agent = AGENTS[AGENT]
if (!agent) fail(`unknown agent ${AGENT}: use --agent ${Object.keys(AGENTS).join('|')}`)
say('agent', AGENT, '| arkade identity', agent.role, '| evm key', agent.evmKey)

// A fresh run and --resume have exactly the same disclosure gate. Never ask
// the provider to estimate a claim (the calldata already reveals the secret).
const claim = async (note, wallet) => {
  const provider = wallet.provider
  // Never reuse a prior run's observation. A recent tagged read can mirror
  // latest even when the endpoint serves the older public control correctly.
  let first
  for (let i = 0; i < POLLS.send; i++) {
    if (await locked(provider, note.evmSwapKey)) {
      // Resolve the nonce before the final identity, depth and window checks.
      const nonce = await claimNonce(wallet)
      const { key, tip, data, fees } = await checkSwap(provider, note, 'send', wallet.address, { funding: false })
      // Tip lag at first sighting must not count towards our observation time.
      first ??= { number: tip.number, timestampMs: Date.now() }
      const observed = observedSince(first, tip, note)
      if (observed && await provenLock(provider, key, tip, note)) {
        checkWindows(note, 'send', tip, Date.now(), false)
        const tx = await wallet.sendTransaction({
          to: V6, data, nonce, chainId: 8453, gasLimit: 250000, ...fees,
        })
        say('claim tx', tx.hash)
        const { waitForReceipt } = await import('/root/nuri-p2p/src/fill.mjs')
        const receipt = await waitForReceipt(tx.hash, { timeoutMs: 180000 })
        if (receipt.status !== 1) fail('the claim reverted')
        return receipt
      }
      if (observed) first = undefined
    } else first = undefined
    if (i % 12 === 0) say('waiting for the solver lock, depth and age...', i * POLL_SECONDS, 's')
    await sleep(POLL_SECONDS * 1000)
  }
  say('lock unproven, retain the note for --resume')
  process.exit(4)
}

const finish = async (note, ctx, wallet) => {
  const receipt = await claim(note, wallet)
  note.claimTx = receipt.hash
  saveNote(notePath(note), note)
  let spent = false
  for (let i = 0; i < 240 && !spent; i++) {
    const left = await findLockups(ctx, note.pkScript).catch(() => null)
    if (left && left.length === 0) { spent = true; break }
    if (i % 12 === 0) say('  waiting for the solver to claim the Arkade side...', i * 5, 's')
    await sleep(5000)
  }
  if (!spent) fail('the lockup is still funded: the solver has not claimed')
  const usdc = await new ethers.Contract(USDC, ['function balanceOf(address) view returns (uint256)'], wallet.provider).balanceOf(wallet.address)
  say('lockup spent — solver claimed Arkade. maker USDC', ethers.formatUnits(usdc, 6))
  mkdirSync('/root/nuri-p2p/proofs', { recursive: true })
  writeFileSync(`/root/nuri-p2p/proofs/arkade-swap-${note.paymentHash.slice(0, 12)}.json`, JSON.stringify({
    what: 'one real Arkade <-> EVM swap: arkade:BTC -> USDC on Base, both legs driven as one swap',
    agent: AGENT, openRfq: note.openRfq, rfqId: note.rfqId, paymentHash: note.paymentHash,
    client: { arkade: note.refundAddress, covenantAddress: note.covenantAddress, pkScript: note.pkScript, fundTxid: note.fundTxid },
    solver: { pubkey: note.solverPubkey, evmRefundAddress: note.evmRefundAddress },
    contract: { address: V6, version: 6 },
    amountSats: note.amountSats, amountTokenUnits: note.evmAmount,
    evmTimeoutBlock: note.evmTimeoutBlock, evmSwapKey: note.evmSwapKey,
    claimTx: receipt.hash ?? receipt.transactionHash, claimBlock: receipt.blockNumber,
    note: 'no preimage in this file: the recovery note in swaps/ holds it',
    at: new Date().toISOString(),
  }, null, 1))
  say('proof written')
}

async function main() {
  if (FUND && (!OPEN || process.env.QUOTE_ONLY === '1')) fail('--fund requires --open without QUOTE_ONLY')
  if (OPEN && process.argv.includes('--resume')) fail('resume uses the original note, not a new auction')
  const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com', 8453,
    { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 })
  const keys = JSON.parse(readFileSync(`${NOTE_DIR}/keys.json`, 'utf8'))
  const wallet = new ethers.Wallet(keys[agent.evmKey], provider)
  const resumeArg = process.argv.indexOf('--resume')
  if (resumeArg > -1) {
    if (process.env.QUOTE_ONLY === '1') fail('cannot resume in quote-only mode')
    const note = JSON.parse(readFileSync(process.argv[resumeArg + 1], 'utf8'))
    await checkSwap(provider, note, 'send', wallet.address, { funding: false })
    const ctx = await openContext(agent.role)
    await finish(note, ctx, wallet)
    await ctx.wallet.dispose?.()
    return
  }

  const AMOUNT = sats(Number(units(process.argv[2] ?? '500')))
  const ctx = await openContext(agent.role)
  const refundAddress = await ctx.wallet.getAddress()
  const serverKey = ctx.wallet.arkServerPublicKey
  const balance = await ctx.wallet.getBalance()
  const free = Number(balance.available ?? balance.total ?? 0)
  say('client arkade', refundAddress, 'available', free)
  if (free < AMOUNT) fail(`client has only ${free} sats`)

  const emulatorPubkey = (await new RestEmulatorProvider(process.env.EMULATOR_URL ?? 'https://emulator.arkade.computer').getInfo()).signerPubkey
  const preimage = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
  const paymentHash = hex.encode(sha256(Buffer.from(preimage, 'hex')))
  const rfqId = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
  const senderPubkey = await ctx.identity.xOnlyPublicKey()
  const request = evmSendRequest({ rfqId, tokenAddress: USDC, paymentHash, evmClaimAddress: wallet.address, refundAddress, senderPubkey, amountSats: AMOUNT })
  let quote, openRfq
  if (OPEN) {
    const { requestOpenQuote } = await import('./nuri-open-rfq.mjs')
    const result = await requestOpenQuote(request, { direction: 'send', role: agent.role, deriveNostrIdentity })
    quote = result.quote
    openRfq = result.openRfq
  } else if (process.env.NOSTR_RELAY) {
    if (!process.env.SOLVER_NOSTR_PUBKEY) fail('NOSTR_RELAY needs SOLVER_NOSTR_PUBKEY (the solver relay-mode log prints it)')
    // The BIP86 wallet key, not generateSecretKey: the solver seals its reply to
    // this pubkey, and openContext's signing identity must be exactly that key.
    const storeFile = process.env.NURI_ARKADE_FILE ?? '/root/nuri-p2p/swaps/arkade.json'
    const store = JSON.parse(readFileSync(storeFile, 'utf8'))
    const nostrIdentity = deriveNostrIdentity(store.client.mnemonic, true)
    if (nostrIdentity.pubkey !== hex.encode(senderPubkey)) fail('the derived Nostr key is not the client wallet identity')
    say('RFQ over Nostr')
    quote = await requestRfqQuote(request, {
      relayUrl: process.env.NOSTR_RELAY,
      identity: nostrIdentity,
      solverPubkey: process.env.SOLVER_NOSTR_PUBKEY,
    })
  } else {
    say('RFQ over HTTP')
    quote = await fetchQuote(SOLVER_URL, request)
  }
  if (quote.type === 'rfq_refusal') fail('solver refused the request')
  const p = quote.profile ?? {}
  const verdict = verifyArkadeRfqQuote(quote, {
    pair: `arkade:BTC->ethereum:${USDC}`, rfqId, amountSats: AMOUNT,
    paymentHash, chainId: 8453, evmContract: V6,
  }, { now: Math.floor(Date.now() / 1000) })
  if (!verdict.ok) fail(`quote check failed: ${verdict.reason}`)
  if (sats(quote.from_amount) !== AMOUNT) fail('unexpected input amount')
  units(quote.to_amount)
  say('quote received for', quote.to_amount, 'units for', quote.from_amount, 'sats, timeout block', p.evm_timeout_block)
  if (!OPEN && process.env.QUOTE_ONLY === '1') {
    say('QUOTE_ONLY=1 preview complete, funding checks have not run')
    await ctx.wallet.dispose?.()
    process.exit(0)
  }

  const refundPkScript = ArkAddress.decode(refundAddress).pkScript
  checkCovenantInputs(quote, p.receiver_pk_script, hex.encode(refundPkScript),
    OPEN ? openRfq.solverPubkey : process.env.NOSTR_RELAY ? process.env.SOLVER_NOSTR_PUBKEY : undefined)
  const script = clientFundedLockupScript(
    { providerPubkey: quote.solver_pubkey, serverPubkey: hex.encode(serverKey), emulatorPubkey, receiverPkScript: p.receiver_pk_script },
    { paymentHash, refundLocktime: quote.refund_locktime, delays: ctx.unilateralDelays, clientRefundPubkey: hex.encode(senderPubkey), refundPkScript },
  )
  const covenantAddress = script.address(ctx.hrp, serverKey).encode()
  const pkScript = hex.encode(script.pkScript)
  if (covenantAddress !== p.lockup_address) {
    fail('the solver address does not match our own derivation — refusing to fund')
  }
  say('covenant matches:', covenantAddress)

  const note = {
    what: 'arkade:BTC -> USDC on Base, client side recovery note',
    created: new Date().toISOString(),
    preimage, paymentHash, rfqId, amountSats: AMOUNT, openRfq,
    refundAddress, covenantAddress, pkScript, solverPubkey: quote.solver_pubkey,
    evmContract: V6, token: USDC, evmClaimAddress: wallet.address, evmRefundAddress: p.evm_refund_address,
    evmAmount: quote.to_amount, evmTimeoutBlock: p.evm_timeout_block,
    refundLocktime: quote.refund_locktime, validUntil: quote.valid_until,
    minConfirmations: p.min_confirmations, minAgeSeconds: p.min_age_seconds,
    keys: { evmClaimKey: `${agent.evmKey} in swaps/keys.json`, arkadeMnemonic: `${agent.role} in swaps/arkade.json` },
  }
  await claimNonce(wallet) // Availability only. The claim always reads a fresh nonce.
  const { key, tip } = await checkSwap(provider, note, 'send', wallet.address, {
    funding: true, minimum: process.env.NURI_MIN_USDC_UNITS,
  })
  if (OPEN && !FUND) {
    say('open RFQ funding checks passed, no funds moved')
    await ctx.wallet.dispose?.()
    return
  }
  note.evmSwapKey = key
  const noteFile = notePath(note)
  saveNote(noteFile, note)
  say('recovery note written before funding:', noteFile)

  checkWindows(note, 'send', tip, Date.now(), true)
  note.fundTxid = await ctx.wallet.send({ address: covenantAddress, amount: AMOUNT })
  saveNote(noteFile, note)
  say('funded', AMOUNT, 'sats:', note.fundTxid)
  await finish(note, ctx, wallet)
  await ctx.wallet.dispose?.()
}

main().then(() => process.exit(0), (error) => {
  console.error('FAILED:', safeMessage(error))
  process.exit(1)
})
