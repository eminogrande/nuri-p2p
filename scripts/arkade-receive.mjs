// nuri-side client agent, reverse leg: locks USDC on Base, receives Arkade sats.
// usage: node --experimental-eventsource nuri-receive.mjs [usdcUnits] [--agent alice|bob]
// --agent (env NURI_AGENT, default alice) picks which agent this run is: the
// Arkade identity it receives into and the EVM key it locks with. alice = the
// "client" identity with MAKER_EVM_KEY, bob = the "solver" identity with
// TAKER_EVM_KEY. Only the identity and the key change; every check below is
// the same for both.
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'
import { ArkAddress, RestEmulatorProvider } from '@arkade-os/sdk'
import { CovenantSwapScript, claimSwapScript, scriptHashFromPaymentHash, deriveNostrIdentity } from './packages/solver-app/dist/index.js'
import { evmReceiveRequest, readEvmReceiveQuote } from '@arkade-os/swap/advanced'
import { openContext } from './nuri-arkade.mjs'
import { parseArkadeJson } from '/root/nuri-p2p/src/arkade-quote.mjs'

import {
  V6, USDC, POLLS, POLL_SECONDS, baseBlock, checkCovenantInputs, checkSwap, checkWindows, locked, observePayout,
  arkadeFinalityPolicy, fetchQuote, payoutFromPage, provenLock, readArkadeFinality, readNonce,
  refuse as fail, safeMessage, saveNote, units,
} from '/root/nuri-p2p/src/arkade-safety.mjs'

// --open stops after the funding checks. Only --open --fund can spend a selected bid.
const OPEN = process.argv.includes('--open')
const FUND = process.argv.includes('--fund')
const say = (...a) => console.log(...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SOLVER_URL = process.env.SOLVER_URL ?? 'http://127.0.0.1:8899'

// Which agent this run is: the Arkade identity it receives into and the EVM
// key it locks with. Nothing else about the run changes with the agent.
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

async function main() {
  if (FUND && (!OPEN || process.env.QUOTE_ONLY === '1')) fail('--fund requires --open without QUOTE_ONLY')
  if (OPEN && process.argv.includes('--resume')) fail('resume uses the original note, not a new auction')
  const policy = arkadeFinalityPolicy(process.env)
  if (policy.allowPreconfirmed)
    say('WARNING: NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 waives Bitcoin settlement and confirmations for a preconfirmed Arkade payout. Spendability and age checks still apply.')
  else
    say('Requiring', policy.minBitcoinConfirmations, 'Bitcoin confirmations of the Arkade batch. The pinned offchain solver cannot satisfy this requirement.')
  const UNITS = units(process.argv[2] ?? '160000')
  const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com', 8453,
    { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 })
  const keys = JSON.parse(readFileSync('/root/nuri-p2p/swaps/keys.json', 'utf8'))
  const wallet = new ethers.Wallet(keys[agent.evmKey], provider)

  const ctx = await openContext(agent.role)
  const payoutAddress = await ctx.wallet.getAddress()
  const payoutPubkey = hex.encode(await ctx.identity.xOnlyPublicKey())
  const serverKey = ctx.wallet.arkServerPublicKey
  const emulatorPubkey = (await new RestEmulatorProvider('https://emulator.arkade.computer').getInfo()).signerPubkey
  const tip = (await baseBlock(provider)).number
  const evmTimeoutBlock = tip + 100_000 // ~5.5 h at 0.2 s blocks
  const preimage = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
  const paymentHash = hex.encode(sha256(Buffer.from(preimage, 'hex')))
  const rfqId = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
  say('client', payoutAddress, 'locking', UNITS.toString(), 'USDC units; timeout block', evmTimeoutBlock)

  const request = evmReceiveRequest({
    rfqId, tokenAddress: USDC, paymentHash, evmAmount: UNITS,
    evmTimeoutBlock, evmRefundAddress: wallet.address, payoutAddress, payoutPubkey: hex.decode(payoutPubkey),
  })
  let payload, openRfq
  if (OPEN) {
    const { requestOpenQuote } = await import('./nuri-open-rfq.mjs')
    const result = await requestOpenQuote(request, { direction: 'receive', role: agent.role, deriveNostrIdentity })
    payload = result.quote
    openRfq = result.openRfq
  } else {
    payload = await fetchQuote(SOLVER_URL, request)
  }
  if (payload.type === 'rfq_refusal') fail('solver refused the request')
  // The pinned solver emits evm_contract_address without a 0x prefix; normalize before the strict reader.
  if (payload?.profile?.evm_contract_address && !payload.profile.evm_contract_address.startsWith('0x')) {
    payload.profile.evm_contract_address = '0x' + payload.profile.evm_contract_address
  }
  const quote = readEvmReceiveQuote(payload, { rfqId, tokenAddress: USDC, paymentHash, chainId: 8453, evmAmount: UNITS })
  const p = quote.profile
  // Receive v1 omits the refund account and timeout in its response. The
  // request and the actual locker bind them. Refuse a conflicting echo.
  const refund = request.profile.evm_refund_address
  if (p.evm_refund_address !== undefined && ethers.getAddress(p.evm_refund_address) !== refund) fail('conflicting refund address')
  if (p.evm_timeout_block !== undefined && p.evm_timeout_block !== evmTimeoutBlock) fail('conflicting timeout')
  const receiverPkScript = ArkAddress.decode(payoutAddress).pkScript
  checkCovenantInputs(quote, hex.encode(receiverPkScript), p.solver_refund_pk_script, openRfq?.solverPubkey)
  say('quote received for', quote.to_amount, 'sats')

  // Derive the covenant we will claim from, from the binding fields and our own data.
  const script = new CovenantSwapScript({
    receiver: hex.decode(payoutPubkey),
    server: serverKey,
    preimageHash: scriptHashFromPaymentHash(paymentHash),
    refundLocktime: quote.refund_locktime,
    claimDelay: ctx.unilateralDelays.unilateralClaimDelay,
    client: hex.decode(quote.solver_pubkey),
    clientRefundDelay: ctx.unilateralDelays.unilateralRefundWithoutReceiverDelay,
    refundWithoutServerDelay: ctx.unilateralDelays.unilateralRefundDelay,
    nonInteractiveParameters: {
      emulatorPubkey: hex.decode(emulatorPubkey),
      receiverPkScript,
      senderPkScript: hex.decode(p.solver_refund_pk_script),
    },
  })
  const pkScript = hex.encode(script.pkScript)
  // Use the wallet's indexer endpoint, before getVtxos can coerce amounts
  // or aggregate a partial response. A second page is never a single payout.
  const query = new URL(ctx.wallet.indexerProvider.serverUrl)
  query.pathname = query.pathname.replace(/\/+$/, '') + '/v1/indexer/vtxos'
  query.searchParams.set('scripts', pkScript)
  query.searchParams.set('spendableOnly', 'true')
  query.searchParams.set('page.index', '1')
  query.searchParams.set('page.size', '2')
  const readPayout = async () => {
    const response = await fetch(query, { cache: 'no-store', redirect: 'error' })
    if (response.status !== 200 || response.headers.has('content-range')) fail('Arkade payout query unavailable')
    return parseArkadeJson(await response.text())
  }
  const address = script.address(ctx.hrp, serverKey).encode()
  if (address !== p.lockup_address) fail('the solver address does not match our own derivation — refusing to lock')
  say('covenant matches:', address)

  const note = { what: 'USDC -> arkade:BTC, client side recovery note', created: new Date().toISOString(), preimage, paymentHash, rfqId,
    agent: AGENT, openRfq,
    evmContract: V6, token: USDC, evmAmount: quote.from_amount, evmClaimAddress: p.evm_claim_address, evmRefundAddress: refund,
    validUntil: quote.valid_until, minConfirmations: p.min_confirmations, minAgeSeconds: p.min_age_seconds,
    evmTimeoutBlock, covenantAddress: address, pkScript, payoutAddress, refundLocktime: quote.refund_locktime, toAmountSats: quote.to_amount }
  const noteFile = `/root/nuri-p2p/swaps/arkade-receive-${paymentHash.slice(0, 12)}.json`
  const { sendWithFreshNonce } = await import('/root/nuri-p2p/src/fill.mjs')
  const usdc = new ethers.Contract(USDC, ['function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)'], wallet)
  const allowance = () => usdc.allowance(wallet.address, V6)
  const approve = (await allowance()) < UNITS
  const authorize = async () => {
    if (payoutFromPage(await readPayout(), note)) fail('unexpected payout before Base funding')
    return checkSwap(provider, note, 'receive', wallet.address, {
      funding: true, minimum: process.env.NURI_MIN_SATS,
    })
  }
  const { key, data } = await authorize()
  if (OPEN && !FUND) {
    say('open RFQ funding checks passed, no funds moved')
    await ctx.wallet.dispose?.()
    return
  }
  note.evmSwapKey = key
  saveNote(noteFile, note)
  say('recovery note written before locking:', noteFile)

  // sendWithFreshNonce calls this after collecting nonces on EVERY attempt,
  // including a retry or the lock after approval. Leave no nonce or fee lookup to ethers.
  const checkedWallet = {
    getAddress: () => wallet.getAddress(),
    async sendTransaction(tx) {
      if (!Number.isSafeInteger(tx.nonce) || tx.nonce < 0) fail('invalid funding nonce')
      const { fees } = await authorize()
      return wallet.sendTransaction({ ...tx, chainId: 8453, ...fees })
    },
  }
  if (approve) {
    const aReq = await usdc.approve.populateTransaction(V6, UNITS)
    const a = await sendWithFreshNonce(checkedWallet, { ...aReq, gasLimit: 100000 }, readNonce)
    if (a.receipt.status !== 1 || (await allowance()) < UNITS) fail('approval unconfirmed')
    say('approved', UNITS.toString(), 'units')
  }
  const lockSent = await sendWithFreshNonce(checkedWallet, { to: V6, data, gasLimit: 250000 }, readNonce)
  const lockTx = lockSent.tx
  const lr = lockSent.receipt
  if (lr.status !== 1 || !await locked(provider, key)) fail('lock unconfirmed')
  say('locked on Base:', lockTx.hash, 'key', key)

  let observed, outputs, arkadeFinality
  for (let i = 0; i < POLLS.receive; i++) {
    const found = await readPayout()
    const tip = await baseBlock(provider)
    checkWindows(note, 'receive', tip, Date.now(), false)
    observed = observePayout(found, note, tip, observed)
    if (observed?.ready) {
      const fresh = await checkSwap(provider, note, 'receive', wallet.address, { funding: false })
      // Keep the Bitcoin reads inside the existing Base tip freshness bound.
      const evidence = await provenLock(provider, key, fresh.tip, note) &&
        await readArkadeFinality(observed.output, policy, ctx.wallet)
      if (evidence) {
        const current = await readPayout()
        checkWindows(note, 'receive', fresh.tip, Date.now(), false)
        const final = observePayout(current, note, fresh.tip, observed)
        if (!final?.ready) fail('Arkade payout changed')
        arkadeFinality = { ...evidence, observedAt: new Date().toISOString() }
        outputs = [final.output]
        break
      }
    }
    if (i % 6 === 0) say('waiting for the funded covenant, observation window and finality policy...', i * POLL_SECONDS, 's')
    await sleep(POLL_SECONDS * 1000)
  }
  if (!outputs) fail('payout unproven, retain the note')

  const claimTxid = await claimSwapScript(ctx, script, outputs, Buffer.from(preimage, 'hex'), payoutAddress)
  say('claimed Arkade:', claimTxid, '— the secret is now public on Arkade')
  note.claimArkTxid = claimTxid
  saveNote(noteFile, note)

  for (let i = 0; i < 120; i++) {
    if (!await locked(provider, key)) { say('solver claimed the USDC'); break }
    if (i % 6 === 0) say('  waiting for the solver to claim the USDC...', i * 5, 's')
    await sleep(5000)
  }
  if (OPEN && await locked(provider, key)) fail('the Base lock is still live, retain the note')
  const bal = await ctx.wallet.getBalance()
  say('client arkade balance', JSON.stringify({ settled: bal.settled, available: bal.available }))
  mkdirSync('/root/nuri-p2p/proofs', { recursive: true })
  writeFileSync(`/root/nuri-p2p/proofs/arkade-receive-${paymentHash.slice(0, 12)}.json`, JSON.stringify({
    what: 'one real Arkade <-> EVM swap, USDC on Base -> arkade:BTC, both legs driven as one swap',
    agent: AGENT, openRfq, rfqId, paymentHash, evmLockTx: lockTx.hash, evmLockBlock: lr.blockNumber, evmSwapKey: key,
    evmAmount: quote.from_amount, sats: quote.to_amount, covenantAddress: address, arkadeFinality, arkadeClaimTx: claimTxid,
    note: 'no preimage here; the recovery note in swaps/ holds it', at: new Date().toISOString(),
  }, null, 1))
  say('proof written')
  await ctx.wallet.dispose?.()
}

main().then(() => process.exit(0), (error) => {
  console.error('FAILED:', safeMessage(error))
  process.exit(1)
})
