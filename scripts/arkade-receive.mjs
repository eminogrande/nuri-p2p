// nuri-side client agent, reverse leg: locks USDC on Base, receives Arkade sats.
// usage: node --experimental-eventsource nuri-receive.mjs [usdcUnits]
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'
import { ArkAddress, RestEmulatorProvider } from '@arkade-os/sdk'
import { CovenantSwapScript, claimSwapScript, findLockups, scriptHashFromPaymentHash } from './packages/solver-app/dist/index.js'
import { evmReceiveRequest, readEvmReceiveQuote } from '@arkade-os/swap/advanced'
import { openContext } from './nuri-arkade.mjs'

const say = (...a) => console.log(...a)
const fail = (m) => { console.error('FAILED:', m); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const V6 = '0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B'
const SOLVER_URL = process.env.SOLVER_URL ?? 'http://127.0.0.1:8899'
const UNITS = BigInt(process.argv[2] ?? '160000')
const artifact = JSON.parse(readFileSync('/tmp/v6proj/out/ERC20Swap.sol/ERC20Swap.json', 'utf8'))
const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com', 8453, { staticNetwork: true })
const swap = new ethers.Contract(V6, artifact.abi, provider)
const keys = JSON.parse(readFileSync('/root/nuri-p2p/swaps/keys.json', 'utf8'))
const wallet = new ethers.Wallet(keys.MAKER_EVM_KEY, provider)

const ctx = await openContext('client')
const payoutAddress = await ctx.wallet.getAddress()
const payoutPubkey = hex.encode(await ctx.identity.xOnlyPublicKey())
const serverKey = ctx.wallet.arkServerPublicKey
const emulatorPubkey = (await new RestEmulatorProvider('https://emulator.arkade.computer').getInfo()).signerPubkey
const tip = await provider.getBlockNumber()
const evmTimeoutBlock = tip + 100_000 // ~5.5 h at 0.2 s blocks
const preimage = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
const paymentHash = hex.encode(sha256(Buffer.from(preimage, 'hex')))
const rfqId = hex.encode(crypto.getRandomValues(new Uint8Array(32)))
say('client', payoutAddress, 'locking', UNITS.toString(), 'USDC units; timeout block', evmTimeoutBlock)

const request = evmReceiveRequest({
  rfqId, tokenAddress: USDC, paymentHash, evmAmount: UNITS,
  evmTimeoutBlock, evmRefundAddress: wallet.address, payoutAddress, payoutPubkey: hex.decode(payoutPubkey),
})
const res = await fetch(`${SOLVER_URL}/v1/swap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
const payload = await res.json()
if (payload.type === 'rfq_refusal') fail(`solver refused: ${payload.reason} ${JSON.stringify({ field: payload.field, actual: payload.actual, expected: payload.expected })}`)
// The pinned solver emits evm_contract_address without a 0x prefix; normalize before the strict reader.
if (payload?.profile?.evm_contract_address && !payload.profile.evm_contract_address.startsWith('0x')) {
  payload.profile.evm_contract_address = '0x' + payload.profile.evm_contract_address
}
const quote = readEvmReceiveQuote(payload, { rfqId, tokenAddress: USDC, paymentHash, chainId: 8453, evmAmount: UNITS })
const p = quote.profile
say('quote accepted: we lock', quote.from_amount, 'units, we receive', quote.to_amount, 'sats; solver EVM', p.evm_claim_address, 'refund_locktime', quote.refund_locktime)

const must = (c, m) => { if (!c) fail(`quote check failed: ${m}`) }
must(('0x' + p.evm_contract_address.replace(/^0x/, '')).toLowerCase() === V6.toLowerCase(), 'contract is not our v6')
must(Number(p.evm_chain_id) === 8453, 'chain id')
must(Number.isSafeInteger(quote.refund_locktime) && quote.refund_locktime > Math.floor(Date.now() / 1000), 'refund_locktime')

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
    receiverPkScript: ArkAddress.decode(payoutAddress).pkScript,
    senderPkScript: hex.decode(p.solver_refund_pk_script),
  },
})
const pkScript = hex.encode(script.pkScript)
const address = script.address(ctx.hrp, serverKey).encode()
if (address !== p.lockup_address) { console.error('solver', p.lockup_address, 'us', address); fail('the solver address does not match our own derivation — refusing to lock') }
say('covenant matches:', address)

const note = { what: 'USDC -> arkade:BTC, client side recovery note', created: new Date().toISOString(), preimage, paymentHash, rfqId,
  evmAmount: quote.from_amount, evmClaimAddress: p.evm_claim_address, evmRefundAddress: wallet.address,
  evmTimeoutBlock, covenantAddress: address, pkScript, payoutAddress, refundLocktime: quote.refund_locktime, toAmountSats: quote.to_amount }
const noteFile = `/root/nuri-p2p/swaps/arkade-receive-${paymentHash.slice(0, 12)}.json`
mkdirSync('/root/nuri-p2p/swaps', { recursive: true, mode: 0o700 })
writeFileSync(noteFile, JSON.stringify(note, null, 1), { mode: 0o600 })
say('recovery note written before locking:', noteFile)

// Approve exactly, then lock. refundAddress is msg.sender, which is what the key uses.
const { sendWithFreshNonce, waitForReceipt } = await import('/root/nuri-p2p/src/fill.mjs')
const usdc = new ethers.Contract(USDC, ['function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)'], wallet)
const blk = await provider.getBlock('latest')
const fees = { maxFeePerGas: blk.baseFeePerGas * 2n, maxPriorityFeePerGas: blk.baseFeePerGas / 10n }
if ((await usdc.allowance(wallet.address, V6)) < UNITS) {
  const aReq = await usdc.approve.populateTransaction(V6, UNITS)
  const a = await sendWithFreshNonce(wallet, { ...aReq, ...fees, gasLimit: 100000 })
  const ar = a.receipt
  if (ar.status !== 1) fail('approve reverted')
  say('approved', UNITS.toString(), 'units')
}
const lockData = swap.interface.encodeFunctionData('lock(bytes32,uint256,address,address,uint256)', [
  '0x' + paymentHash, UNITS, ethers.getAddress(USDC), ethers.getAddress(p.evm_claim_address), BigInt(evmTimeoutBlock),
])
const lockSent = await sendWithFreshNonce(wallet, { to: V6, data: lockData, gasLimit: 250000, ...fees })
const lockTx = lockSent.tx
const lr = lockSent.receipt
if (lr.status !== 1) fail('lock reverted')
const key = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256'],
  ['0x' + paymentHash, UNITS, ethers.getAddress(USDC), ethers.getAddress(p.evm_claim_address), ethers.getAddress(wallet.address), BigInt(evmTimeoutBlock)],
))
if (!(await swap.swaps(key))) fail('our lock is not on chain under the key we computed')
say('locked on Base:', lockTx.hash, 'key', key)

// Wait for the solver to fund the covenant, for exactly the quoted amount.
let outputs = []
for (let i = 0; i < 180; i++) {
  const found = await findLockups(ctx, pkScript).catch(() => [])
  outputs = found.filter((o) => o.value === Number(quote.to_amount))
  if (outputs.length > 0) break
  if (i % 6 === 0) say('  waiting for the solver to fund the covenant...', i * 5, 's')
  await sleep(5000)
}
if (outputs.length === 0) fail('the solver never funded the quoted amount')
say('covenant funded with', outputs.map((o) => o.value).join(','), 'sats')

const claimTxid = await claimSwapScript(ctx, script, outputs, Buffer.from(preimage, 'hex'), payoutAddress)
say('claimed Arkade:', claimTxid, '— the secret is now public on Arkade')
note.claimArkTxid = claimTxid
writeFileSync(noteFile, JSON.stringify(note, null, 1), { mode: 0o600 })

for (let i = 0; i < 120; i++) {
  if (!(await swap.swaps(key))) { say('solver claimed the USDC'); break }
  if (i % 6 === 0) say('  waiting for the solver to claim the USDC...', i * 5, 's')
  await sleep(5000)
}
const bal = await ctx.wallet.getBalance()
say('client arkade balance', JSON.stringify({ settled: bal.settled, available: bal.available }))
mkdirSync('/root/nuri-p2p/proofs', { recursive: true })
writeFileSync(`/root/nuri-p2p/proofs/arkade-receive-${paymentHash.slice(0, 12)}.json`, JSON.stringify({
  what: 'one real Arkade <-> EVM swap, USDC on Base -> arkade:BTC, both legs driven as one swap',
  rfqId, paymentHash, evmLockTx: lockTx.hash, evmLockBlock: lr.blockNumber, evmSwapKey: key,
  evmAmount: quote.from_amount, sats: quote.to_amount, covenantAddress: address, arkadeClaimTx: claimTxid,
  note: 'no preimage here; the recovery note in swaps/ holds it', at: new Date().toISOString(),
}, null, 1))
say('proof written')
await ctx.wallet.dispose?.()
process.exit(0)
