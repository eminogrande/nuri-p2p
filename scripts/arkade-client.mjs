// nuri-side client agent: posts an Arkade -> Base USDC RFQ, funds the covenant it derives
// itself, claims the USDC, and refuses anything that does not match our own derivation.
// A recovery note is written BEFORE any funds move; --resume continues from it.
//
// usage: node --experimental-eventsource nuri-swap.mjs [sats]
//        node --experimental-eventsource nuri-swap.mjs --resume swaps/arkade-swap-<hash>.json
// HTTP is the default. For a directed Nostr RFQ instead, set NOSTR_RELAY and
// SOLVER_NOSTR_PUBKEY; QUOTE_ONLY=1 stops after the verified quote, before funding.
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'
import { ArkAddress, RestEmulatorProvider } from '@arkade-os/sdk'
import { findLockups, deriveNostrIdentity } from './packages/solver-app/dist/index.js'
import { clientFundedLockupScript } from './packages/solver-arkade/dist/arkade/quoteLockup.js'
import { evmSendRequest } from '@arkade-os/swap/advanced'
import { openContext } from './nuri-arkade.mjs'  // from the same checkout
// Absolute repo paths, like ethers above: this file is copied next to nuri-arkade.mjs
// in the pinned solver checkout before it is run.
import { verifyArkadeRfqQuote } from '/root/nuri-p2p/src/arkade-quote.mjs'
import { requestRfqQuote } from '/root/nuri-p2p/src/arkade-rfq-nostr.mjs'

const say = (...a) => console.log(...a)
const fail = (m) => { console.error('FAILED:', m); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const NOTE_DIR = '/root/nuri-p2p/swaps'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const V6 = '0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B'
const CLAW = '0x01735e2D0d52C57434c1119Bb3D3e9b6574F8843'
const SOLVER_URL = process.env.SOLVER_URL ?? 'http://127.0.0.1:8899'
const artifact = JSON.parse(readFileSync('/tmp/v6proj/out/ERC20Swap.sol/ERC20Swap.json', 'utf8'))
const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com', 8453, { staticNetwork: true })
const swap = new ethers.Contract(V6, artifact.abi, provider)
const keys = JSON.parse(readFileSync('/root/nuri-p2p/swaps/keys.json', 'utf8'))

const saveNote = (note) => {
  const file = `${NOTE_DIR}/arkade-swap-${note.paymentHash.slice(0, 12)}.json`
  mkdirSync(NOTE_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.tmp`, JSON.stringify(note, null, 1), { mode: 0o600 })
  writeFileSync(file, readFileSync(`${file}.tmp`), { mode: 0o600 })
  return file
}

const evmKey = (n) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256'],
  ['0x' + n.paymentHash, BigInt(n.evmAmount), ethers.getAddress(USDC), ethers.getAddress(n.evmClaimAddress), ethers.getAddress(n.evmRefundAddress), BigInt(n.evmTimeoutBlock)],
))

const waitLock = async (note, minutes = 20) => {
  const key = evmKey(note)
  for (let i = 0; i < minutes * 12; i++) {
    if (await swap.swaps(key).catch(() => false)) { say('lock on chain, key', key); return key }
    if (i % 12 === 0) say('  waiting for the solver lock...', i * 5, 's')
    await sleep(5000)
  }
  return null
}

const claim = async (note) => {
  const wallet = new ethers.Wallet(keys.MAKER_EVM_KEY, provider)
  const data = swap.interface.encodeFunctionData('claim(bytes32,uint256,address,address,uint256)', [
    '0x' + note.preimage, BigInt(note.evmAmount), ethers.getAddress(USDC), ethers.getAddress(note.evmRefundAddress), BigInt(note.evmTimeoutBlock),
  ])
  const blk = await provider.getBlock('latest')
  const tx = await wallet.sendTransaction({ to: V6, data, gasLimit: 250000, maxFeePerGas: blk.baseFeePerGas * 2n, maxPriorityFeePerGas: blk.baseFeePerGas / 10n })
  say('claim tx', tx.hash)
  // The public endpoints answer receipt polls with 403; poll across all of them instead.
  const { waitForReceipt } = await import('/root/nuri-p2p/src/fill.mjs')
  const receipt = await waitForReceipt(tx.hash, { timeoutMs: 180000 })
  if (receipt.status !== 1) fail('the claim reverted')
  say('claimed in block', receipt.blockNumber)
  return receipt
}

const finish = async (note, ctx, receipt) => {
  let spent = false
  for (let i = 0; i < 240 && !spent; i++) {
    const left = await findLockups(ctx, note.pkScript).catch(() => null)
    if (left && left.length === 0) { spent = true; break }
    if (i % 12 === 0) say('  waiting for the solver to claim the Arkade side...', i * 5, 's')
    await sleep(5000)
  }
  if (!spent) fail('the lockup is still funded: the solver has not claimed')
  const usdc = await new ethers.Contract(USDC, ['function balanceOf(address) view returns (uint256)'], provider).balanceOf(CLAW)
  say('lockup spent — solver claimed Arkade. maker USDC', ethers.formatUnits(usdc, 6))
  mkdirSync('/root/nuri-p2p/proofs', { recursive: true })
  writeFileSync(`/root/nuri-p2p/proofs/arkade-swap-${note.paymentHash.slice(0, 12)}.json`, JSON.stringify({
    what: 'one real Arkade <-> EVM swap: arkade:BTC -> USDC on Base, both legs driven as one swap',
    rfqId: note.rfqId, paymentHash: note.paymentHash,
    client: { arkade: note.refundAddress, covenantAddress: note.covenantAddress, pkScript: note.pkScript, fundTxid: note.fundTxid },
    solver: { pubkey: note.solverPubkey, evmRefundAddress: note.evmRefundAddress },
    contract: { address: V6, version: 6 },
    amountSats: note.amountSats, amountTokenUnits: note.evmAmount,
    evmTimeoutBlock: note.evmTimeoutBlock, evmSwapKey: evmKey(note),
    claimTx: receipt.hash ?? receipt.transactionHash, claimBlock: receipt.blockNumber,
    note: 'no preimage in this file: the recovery note in swaps/ holds it',
    at: new Date().toISOString(),
  }, null, 1))
  say('proof written')
}

const resumeArg = process.argv.indexOf('--resume')
if (resumeArg > -1) {
  const note = JSON.parse(readFileSync(process.argv[resumeArg + 1], 'utf8'))
  const ctx = await openContext('client')
  const key = await waitLock(note)
  if (!key) fail('still no lock; the note stays for a later --resume')
  const receipt = await claim(note)
  note.claimTx = receipt.hash
  saveNote(note)
  await finish(note, ctx, receipt)
  await ctx.wallet.dispose?.()
  process.exit(0)
}

const AMOUNT = Number(process.argv[2] ?? '500')
const ctx = await openContext('client')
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
const request = evmSendRequest({ rfqId, tokenAddress: USDC, paymentHash, evmClaimAddress: CLAW, refundAddress, senderPubkey, amountSats: AMOUNT })
let quote
if (process.env.NOSTR_RELAY) {
  if (!process.env.SOLVER_NOSTR_PUBKEY) fail('NOSTR_RELAY needs SOLVER_NOSTR_PUBKEY (the solver relay-mode log prints it)')
  // The BIP86 wallet key, not generateSecretKey: the solver seals its reply to
  // this pubkey, and openContext's signing identity must be exactly that key.
  const storeFile = process.env.NURI_ARKADE_FILE ?? '/root/nuri-p2p/swaps/arkade.json'
  const store = JSON.parse(readFileSync(storeFile, 'utf8'))
  const nostrIdentity = deriveNostrIdentity(store.client.mnemonic, true)
  if (nostrIdentity.pubkey !== hex.encode(senderPubkey)) fail('the derived Nostr key is not the client wallet identity')
  say('RFQ over Nostr:', process.env.NOSTR_RELAY, 'as', nostrIdentity.pubkey, 'to', process.env.SOLVER_NOSTR_PUBKEY)
  quote = await requestRfqQuote(request, {
    relayUrl: process.env.NOSTR_RELAY,
    identity: nostrIdentity,
    solverPubkey: process.env.SOLVER_NOSTR_PUBKEY,
  }).catch((error) => fail(`Nostr RFQ failed: ${error.message}`))
} else {
  say('RFQ over HTTP:', SOLVER_URL)
  const res = await fetch(`${SOLVER_URL}/v1/swap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
  quote = await res.json()
}
if (quote.type === 'rfq_refusal') fail(`solver refused: ${quote.reason} ${JSON.stringify({ field: quote.field, actual: quote.actual, expected: quote.expected })}`)
const p = quote.profile ?? {}
const verdict = verifyArkadeRfqQuote(quote, {
  pair: `arkade:BTC->ethereum:${USDC}`, rfqId, amountSats: AMOUNT,
  paymentHash, chainId: 8453, evmContract: V6,
}, { now: Math.floor(Date.now() / 1000) })
if (!verdict.ok) fail(`quote check failed: ${verdict.reason}`)
say('quote accepted: to', quote.to_amount, 'units for', quote.from_amount, 'sats; timeout block', p.evm_timeout_block)
if (process.env.QUOTE_ONLY === '1') {
  say('QUOTE_ONLY=1: verified quote received; stopping before covenant funding')
  await ctx.wallet.dispose?.()
  process.exit(0)
}

const script = clientFundedLockupScript(
  { providerPubkey: quote.solver_pubkey, serverPubkey: hex.encode(serverKey), emulatorPubkey, receiverPkScript: p.receiver_pk_script },
  { paymentHash, refundLocktime: quote.refund_locktime, delays: ctx.unilateralDelays, clientRefundPubkey: hex.encode(senderPubkey), refundPkScript: ArkAddress.decode(refundAddress).pkScript },
)
const covenantAddress = script.address(ctx.hrp, serverKey).encode()
const pkScript = hex.encode(script.pkScript)
if (covenantAddress !== p.lockup_address) {
  console.error('solver', p.lockup_address, 'us', covenantAddress)
  fail('the solver address does not match our own derivation — refusing to fund')
}
say('covenant matches:', covenantAddress)

const note = {
  what: 'arkade:BTC -> USDC on Base, client side recovery note',
  created: new Date().toISOString(),
  preimage, paymentHash, rfqId, amountSats: AMOUNT,
  refundAddress, covenantAddress, pkScript, solverPubkey: quote.solver_pubkey,
  evmContract: V6, evmClaimAddress: CLAW, evmRefundAddress: p.evm_refund_address,
  evmAmount: quote.to_amount, evmTimeoutBlock: p.evm_timeout_block,
  refundLocktime: quote.refund_locktime, validUntil: quote.valid_until,
  minConfirmations: p.min_confirmations, minAgeSeconds: p.min_age_seconds,
  keys: { evmClaimKey: 'MAKER_EVM_KEY in swaps/keys.json', arkadeMnemonic: 'client in swaps/arkade.json' },
}
const noteFile = saveNote(note)
say('recovery note written before funding:', noteFile)

const fundTxid = await ctx.wallet.send({ address: covenantAddress, amount: AMOUNT })
note.fundTxid = fundTxid
saveNote(note)
say('funded', AMOUNT, 'sats:', fundTxid)

const key = await waitLock(note)
if (!key) {
  say('no lock yet. Nothing is lost: run  node --experimental-eventsource nuri-swap.mjs --resume ' + noteFile)
  process.exit(4)
}
const receipt = await claim(note)
note.claimTx = receipt.hash
saveNote(note)
await finish(note, ctx, receipt)
await ctx.wallet.dispose?.()
process.exit(0)
