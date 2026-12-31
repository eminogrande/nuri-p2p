// Gates for the two Arkade clients. Only public lock terms reach the RPC here.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  Interface, MaxUint256, SigningKey, ZeroAddress, getAddress, isHexString,
  keccak256, sha256, toBeHex, toQuantity,
} from "ethers";
import { CHAIN_ID, TOKENS } from "./constants.mjs";
import { parseArkadeJson } from "./arkade-quote.mjs";
import { assertBlockHeight, swapKey, swapValues } from "./evm-htlc.mjs";

const proof = JSON.parse(readFileSync(new URL("../proofs/erc20swap-v6-deploy.json", import.meta.url)));
const history = JSON.parse(readFileSync(new URL("../proofs/arkade-swap-d4352cb6a710.json", import.meta.url)));
const artifact = readFileSync(new URL("./abi/erc20swap-v6.json", import.meta.url));
const checksum = readFileSync(new URL("./abi/erc20swap-v6.sha256", import.meta.url), "utf8").match(/^([a-f0-9]{64}) /m);
if (sha256(artifact) !== "0x" + checksum?.[1]) throw new Error("ERC20Swap ABI checksum mismatch");
export const swap = new Interface(JSON.parse(artifact).abi);
export const V6 = proof.address;
export const USDC = TOKENS.USDC.address.toLowerCase();
export const POLLS = { send: 240, receive: 180 };
export const POLL_SECONDS = 5;
const token = new Interface(["function decimals() view returns (uint8)"]);
const BASE_TIME = "0x4200000000000000000000000000000000000030";
const clock = new Interface(["function timestampMs() view returns (uint256)"]);
const FAST_BLOCK_MS = 200;
const SLOW_BLOCK_MS = 250;
const MAX_TIP_AGE_MS = 5_000;

// Only fixed local diagnostics may reach the console. Ethers and SDK errors can
// include the endpoint, request body, preimage or signed transaction.
class Refusal extends Error {}
export const refuse = (message) => { throw new Refusal(message); };
export const safeMessage = (error) => error instanceof Refusal ? error.message : "swap failed, external error details withheld";

export async function fetchQuote(solver, request) {
  const response = await fetch(solver + "/v1/swap", {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  });
  // The pinned solver returns 201. Never authorize from a pending or partial response.
  if (![200, 201].includes(response.status) || response.headers.has("content-range")) refuse("invalid quote response");
  return parseArkadeJson(await response.text());
}

export function saveNote(file, note) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(note, null, 1), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
}

export function units(value) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,77}$/.test(value) || BigInt(value) > MaxUint256)
    refuse("expected positive integer units within uint256");
  return BigInt(value);
}

export function sats(value) {
  if (!Number.isSafeInteger(value) || value <= 0) refuse("expected a positive safe integer in sats");
  return value;
}

function address(value) {
  if (typeof value !== "string" || !/^(?:0x)?[a-fA-F0-9]{40}$/.test(value)) refuse("missing or malformed EVM address");
  const parsed = getAddress(value);
  if (parsed === ZeroAddress) refuse("zero EVM address");
  return parsed;
}

function xOnly(key) {
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) refuse("invalid x-only public key");
  SigningKey.computePublicKey("0x02" + key, true); // also require a point on secp256k1
}

export function checkCovenantInputs(quote, receiver, refund, expectedSolver) {
  if (quote.v !== 1 || quote.profile.evm_chain_id !== 8453 || address(quote.profile.evm_contract_address) !== V6)
    refuse("unexpected quote version, chain or contract");
  xOnly(quote.solver_pubkey);
  if (expectedSolver !== undefined && quote.solver_pubkey !== expectedSolver) refuse("unexpected solver settlement key");
  for (const script of [receiver, refund]) {
    if (typeof script !== "string" || !script.startsWith("5120")) refuse("expected a Taproot pkScript");
    xOnly(script.slice(4));
  }
}

// The exact five-argument calls bind the omitted role to msg.sender. Encode
// locally before funding. Only the six public hashValues arguments leave here.
export function lockTerms(note, direction, signer) {
  if (direction !== "send" && direction !== "receive") refuse("unknown swap direction");
  const send = direction === "send";
  const lock = {
    preimageHash: "0x" + note.paymentHash, amount: units(note.evmAmount), token: address(note.token),
    claimAddress: address(note.evmClaimAddress), refundAddress: address(note.evmRefundAddress),
    timelock: assertBlockHeight(note.evmTimeoutBlock),
  };
  if (address(note.evmContract) !== V6 || lock.token.toLowerCase() !== USDC) refuse("wrong contract or token");
  if (address(signer) !== (send ? lock.claimAddress : lock.refundAddress)) refuse("wrong signing account");
  const secret = "0x" + note.preimage;
  if (typeof note.preimage !== "string" || typeof note.paymentHash !== "string" ||
      !isHexString(secret, 32) || sha256(secret) !== lock.preimageHash) refuse("invalid recovery preimage");
  const data = swap.encodeFunctionData((send ? "claim" : "lock") + "(bytes32,uint256,address,address,uint256)", [
    send ? secret : lock.preimageHash, lock.amount, lock.token, send ? lock.refundAddress : lock.claimAddress, lock.timelock,
  ]);
  return { lock, data };
}

async function view(provider, name, args, block = "latest") {
  const [to, abi] = name === "decimals" ? [USDC, token] : name === "timestampMs" ? [BASE_TIME, clock] : [V6, swap];
  const data = abi.encodeFunctionData(name, args);
  // Ethers v6 ignores a positional tag in provider.call(tx, tag), silently reading latest.
  const word = await provider.send("eth_call", [{ to, data }, block]);
  if (!isHexString(word, 32)) refuse("unreadable contract response");
  return word.toLowerCase();
}

export async function verifyDeployment(provider, lock) {
  const [chain, code, version, tokenCode, decimals] = await Promise.all([
    provider.send("eth_chainId", []), provider.getCode(V6), view(provider, "version", []),
    provider.getCode(USDC), view(provider, "decimals", []),
  ]);
  if (proof.chainId !== 8453 || CHAIN_ID !== proof.chainId || chain !== toQuantity(proof.chainId)) refuse("wrong Base chain");
  if (keccak256(code) !== proof.runtimeCodehash) refuse("wrong ERC20Swap runtime");
  if (proof.version !== 6 || BigInt(version) !== BigInt(proof.version)) refuse("wrong ERC20Swap version");
  if (lock.token.toLowerCase() !== USDC || !isHexString(tokenCode, true) || /^0x0*$/.test(tokenCode) || BigInt(decimals) !== 6n)
    refuse("wrong USDC deployment or decimals");
  const key = await view(provider, "hashValues", swapValues(lock));
  return swapKey(lock, proof.version, key);
}

export function observationPolicy(note) {
  const { minConfirmations, minAgeSeconds } = note;
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1 ||
      !Number.isSafeInteger(minAgeSeconds) || minAgeSeconds < 0) refuse("missing or invalid observation policy");
  // The solver measures age at a moving depth probe. 3/30 cannot pass at 200 ms.
  if (Math.floor((minConfirmations - 1) * FAST_BLOCK_MS / 1000) < minAgeSeconds)
    refuse("quoted depth cannot establish the required age");
  const depth = Math.max(151, minConfirmations);
  const age = Math.max(30, minAgeSeconds);
  return { depth, age };
}

function quantity(value) {
  return typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value);
}

// ethers' normalized nonce getters coerce whitespace and padded words to numbers.
export async function readNonce(provider, address, tag) {
  const raw = await provider.send("eth_getTransactionCount", [address.toLowerCase(), tag]);
  if (!quantity(raw) || !Number.isSafeInteger(Number(raw))) refuse("invalid RPC nonce");
  return Number(raw);
}

// ethers' normalized Block drops Base's timestampMs. Check the full phase
// against BaseTime at this exact height, even for a tip read as "latest".
export async function baseBlock(provider, tag = "latest") {
  const raw = await provider.send("eth_getBlockByNumber", [tag, false]);
  if (!raw || ![raw.number, raw.timestamp, raw.timestampMs].every(quantity)) refuse("incomplete Base header");
  const number = assertBlockHeight(Number(raw.number));
  const timestamp = Number(raw.timestamp), timestampMs = Number(raw.timestampMs);
  if ((tag !== "latest" && tag !== raw.number) || !Number.isSafeInteger(timestampMs) || timestampMs <= 0 ||
      timestampMs % FAST_BLOCK_MS !== 0 || Math.floor(timestampMs / 1000) !== timestamp ||
      BigInt(await view(provider, "timestampMs", [], raw.number)) !== BigInt(timestampMs))
    refuse("unverified Base block time");
  return { number, timestamp, timestampMs, baseFeePerGas: raw.baseFeePerGas };
}

function baseFees(tip) {
  const fee = quantity(tip.baseFeePerGas) ? BigInt(tip.baseFeePerGas) : 0n;
  if (fee < 5_000_000n || fee > MaxUint256 / 2n) refuse("missing or unusable Base fee");
  return { maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee / 10n };
}

// The solver expresses the Arkade deadline in whole seconds. Budget one
// second for that granularity and quote-to-check drift, never for a shortfall
// against the operator's chosen minimum. Retain only the scalar per run.
const QUOTE_DRIFT_SECONDS = 1;
// At 200 ms per block a 5 s old tip can add 25 remaining blocks. The send
// bound prices those at 250 ms each. Round the default allowance up to seconds.
const SEND_ALLOWANCE_SECONDS = QUOTE_DRIFT_SECONDS + Math.ceil(MAX_TIP_AGE_MS / FAST_BLOCK_MS * SLOW_BLOCK_MS / 1000);
const SOLVER_MIN_MARGIN_SECONDS = 2 * 60 * 60; // Pinned solver-rails-evm config.ts, EVM_ORDER_MARGIN_SECONDS
let solverMargin;
function defaultMargin(direction) {
  if (solverMargin === undefined) {
    if (process.env.SOLVER_CONFIG_JSON) refuse("inline solver config unsupported, set an explicit order margin");
    let base;
    try {
      const path = process.env.SOLVER_CONFIG?.trim() ?? "/root/arkade-solver/base.config.json";
      base = JSON.parse(readFileSync(path, "utf8")).rails.evm.base;
    } catch { refuse("cannot read Base order margin, set SOLVER_CONFIG or NURI_ORDER_MARGIN_SECONDS"); }
    if (base?.chainId !== CHAIN_ID || !Number.isSafeInteger(base.orderMarginSeconds) ||
        base.orderMarginSeconds < SOLVER_MIN_MARGIN_SECONDS) refuse("invalid Base solver margin");
    solverMargin = base.orderMarginSeconds;
  }
  return String(solverMargin - (direction === "send" ? SEND_ALLOWANCE_SECONDS : QUOTE_DRIFT_SECONDS));
}

export function checkWindows(note, direction, tip, nowMs, funding, margin = process.env.NURI_ORDER_MARGIN_SECONDS ?? defaultMargin(direction)) {
  const { depth, age } = observationPolicy(note);
  const gap = Number(units(margin));
  if (!Number.isSafeInteger(gap * 1000)) refuse("invalid order margin");
  const blocks = assertBlockHeight(note.evmTimeoutBlock) - assertBlockHeight(tip.number);
  // The node's block timestamp is normally a few milliseconds AHEAD of our own
  // clock, so a tip ahead of nowMs is not a fault and must not refuse. Allow
  // one second of skew in that direction, keep the staleness bound, and
  // measure the remaining time from the later of the two clocks so every
  // window check stays on the conservative side.
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(tip.timestampMs) || tip.timestampMs % FAST_BLOCK_MS !== 0 ||
      Math.floor(tip.timestampMs / 1000) !== tip.timestamp || tip.timestampMs > nowMs + 1000 || nowMs - tip.timestampMs > MAX_TIP_AGE_MS)
    refuse("stale or invalid Base tip");
  const now = Math.max(nowMs, tip.timestampMs);
  const ark = note.refundLocktime;
  if (!Number.isSafeInteger(ark) || ark * 1000 <= now || ark > 0xffffffff || blocks <= 0)
    refuse("expired or invalid refund deadline");
  const earlyMs = tip.timestampMs + blocks * FAST_BLOCK_MS;
  const lateMs = now + blocks * SLOW_BLOCK_MS;
  const send = direction === "send";
  const separationMs = send ? ark * 1000 - lateMs : earlyMs - ark * 1000;
  if (separationMs < gap * 1000) refuse("insufficient refund ordering margin");
  // Receive waits for the solver to observe Base, then observes the Arkade
  // payout. Send can start observing Base as soon as the solver locks.
  // Keep the whole-second ceiling per observation before adding drift.
  const periodMs = Math.max(Math.ceil((depth - 1) * SLOW_BLOCK_MS / 1000), age) * 1000 + 60_000;
  const reserveMs = (send ? 1 : 2) * periodMs + QUOTE_DRIFT_SECONDS * 1000;
  if (funding && reserveMs > (POLLS[direction] - 1) * POLL_SECONDS * 1000)
    refuse("observation exceeds the polling window");
  if (funding && (!Number.isSafeInteger(note.validUntil) || note.validUntil * 1000 <= now + reserveMs))
    refuse("quote expires before funding can be observed");
  const requiredMs = 1_800_000 + (funding ? reserveMs : 0);
  if ((send ? earlyMs : ark * 1000) - now < requiredMs) refuse("insufficient claim window");
}

export async function checkSwap(provider, note, direction, signer, { funding = true, minimum } = {}) {
  const { lock, data } = lockTerms(note, direction, signer);
  if (funding) {
    if (minimum === undefined) refuse("configure a minimum net output before funding");
    const output = direction === "send" ? lock.amount : BigInt(sats(note.toAmountSats));
    if (output < units(minimum)) refuse("net output is below the local minimum");
  }
  const key = await verifyDeployment(provider, lock);
  if ((!funding || note.evmSwapKey !== undefined) && note.evmSwapKey !== key) refuse("saved swap key mismatch");
  const tip = await baseBlock(provider);
  const fees = baseFees(tip);
  if (funding && await historicalLock(provider, key, tip, note)) refuse("unexpected historical lock");
  if (funding && await locked(provider, key)) refuse("unexpected current lock");
  checkWindows(note, direction, tip, Date.now(), funding);
  return { key, data, tip, fees };
}

export async function locked(provider, key, block = "latest") {
  const result = await view(provider, "swaps", [key], block);
  if (result === toBeHex(0, 32)) return false;
  if (result !== toBeHex(1, 32)) refuse("invalid lock response");
  return true;
}

// The public transition checks archive service in general. Independently
// check the actual probe's phase, elapsed time, version and mapping at both gates.
async function historicalLock(provider, key, tip, note) {
  const { depth, age } = observationPolicy(note);
  try {
    const tag = toQuantity(assertBlockHeight(tip.number - depth + 1));
    const [before, after, block, version, present] = await Promise.all([
      locked(provider, history.evmSwapKey, toQuantity(history.claimBlock - 1)),
      locked(provider, history.evmSwapKey, toQuantity(history.claimBlock)),
      baseBlock(provider, tag), view(provider, "version", [], tag), locked(provider, key, tag),
    ]);
    const interval = tip.timestampMs - block.timestampMs;
    if (before && !after && BigInt(version) === 6n && interval === (depth - 1) * FAST_BLOCK_MS && interval >= age * 1000)
      return present;
  } catch { /* Do not propagate an RPC URL or response body. */ }
  refuse("cannot verify historical Base state");
}

export async function provenLock(provider, key, tip, note) {
  return await historicalLock(provider, key, tip, note) && await locked(provider, key);
}

export function observedSince(first, tip, note) {
  const { depth, age } = observationPolicy(note);
  return tip.number - first.number + 1 >= depth && tip.timestampMs - first.timestampMs >= age * 1000;
}

const txidValid = id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id) && !/^0+$/.test(id);
const unixSeconds = value => typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value);

// The pinned solver sends offchain. Never start a Base lock by silently
// choosing either a waiver or a Bitcoin target that solver cannot meet.
export function arkadeFinalityPolicy(env) {
  const minimum = env.NURI_MIN_ARKADE_BTC_CONFIRMATIONS;
  const waiver = env.NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE;
  if (minimum !== undefined) {
    if (waiver !== undefined) refuse("choose either a Bitcoin confirmation minimum or the Arkade waiver");
    if (typeof minimum !== "string" || !/^[1-9][0-9]*$/.test(minimum) || !Number.isSafeInteger(Number(minimum)))
      refuse("invalid NURI_MIN_ARKADE_BTC_CONFIRMATIONS");
    return { minBitcoinConfirmations: Number(minimum), allowPreconfirmed: false };
  }
  if (waiver !== "1")
    refuse("configure NURI_MIN_ARKADE_BTC_CONFIRMATIONS or choose the waiver. A preconfirmed payout requires NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 to waive Bitcoin settlement and confirmations");
  return { minBitcoinConfirmations: 1, allowPreconfirmed: true };
}

// Inspect the wire JSON before SDK pagination and Number(amount) can lose
// evidence. We request two rows and accept at most one. On its last page
// arkd's pageRespFor sets next = total (0 for empty, 1 for a single page).
export function payoutFromPage(reply, note) {
  const { page, vtxos } = reply ?? {};
  if (!Array.isArray(vtxos) || !page || page.next !== page.total ||
      !(vtxos.length ? page.current === 1 && page.total === 1 :
        page.total === 0 && (page.current === 0 || page.current === 1)))
    refuse("incomplete Arkade payout page");
  if (!vtxos.length) return null;
  const [coin] = vtxos;
  const { txid, vout } = coin?.outpoint ?? {};
  const value = sats(note.toAmountSats);
  if (vtxos.length !== 1 || !txidValid(txid) || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff ||
      coin.amount !== String(value) || typeof coin.script !== "string" || coin.script !== note.pkScript ||
      coin.isSpent !== false || coin.isSwept !== false || coin.isUnrolled !== false ||
      typeof coin.isPreconfirmed !== "boolean" || (coin.spentBy !== "" && coin.spentBy !== null) ||
      [coin.settledBy, coin.arkTxid, coin.arkTxId].some(id => id !== undefined && id !== "") ||
      !Array.isArray(coin.commitmentTxids) || !coin.commitmentTxids.length || !coin.commitmentTxids.every(txidValid) ||
      !Number.isSafeInteger(coin.depth) || coin.depth < 0 || coin.depth > 0xffffffff ||
      coin.isPreconfirmed !== (coin.depth > 0) || (!coin.isPreconfirmed && coin.commitmentTxids.length !== 1) ||
      (coin.assets !== undefined && (!Array.isArray(coin.assets) || coin.assets.length)) ||
      !unixSeconds(coin.createdAt) || !unixSeconds(coin.expiresAt))
    refuse("ambiguous or unusable Arkade payout");
  return { txid, vout, value, createdAt: new Date(Number(coin.createdAt) * 1000), expiresAt: Number(coin.expiresAt),
    isPreconfirmed: coin.isPreconfirmed, arkadeChainDepth: coin.depth, commitmentTxids: coin.commitmentTxids };
}

export function observePayout(reply, note, tip, previous) {
  const output = payoutFromPage(reply, note);
  if (!output) return null;
  if (output.expiresAt * 1000 <= tip.timestampMs + 300_000) refuse("unusable Arkade payout expiry");
  const created = output.createdAt.getTime();
  const id = [output.txid, output.vout, created, output.expiresAt, output.isPreconfirmed,
    output.arkadeChainDepth, ...output.commitmentTxids].join("-");
  const first = previous?.id === id ? previous.first : tip;
  const ready = observedSince(first, tip, note) && tip.timestampMs - created >= observationPolicy(note).age * 1000;
  return { id, first, ready, output };
}

async function finalityRead(base, path) {
  const url = new URL(base);
  if (url.protocol !== "https:") refuse("expected HTTPS for Arkade finality");
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  const reply = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000) });
  if (reply.status !== 200 || reply.headers.has("content-range")) refuse("incomplete Arkade finality response");
  return reply.text();
}

// arkd v0.9.29 /chain for a batch leaf is a single branch, leaf first.
// An ARK or CHECKPOINT hop would attribute an ancestor's blocks to a later send.
function checkBatchBranch(reply, output, commitment) {
  const { chain, page, nextPageToken } = reply ?? {};
  if (page !== null || nextPageToken !== "" || !Array.isArray(chain) || chain.length < 2 ||
      chain[0]?.txid !== output.txid || chain.at(-1)?.txid !== commitment)
    refuse("missing or incomplete Arkade batch branch");
  const seen = new Set();
  for (const [i, node] of chain.entries()) {
    const root = i === chain.length - 1;
    if (!txidValid(node?.txid) || seen.has(node.txid) || node.expiresAt !== String(output.expiresAt) ||
        node.type !== (root ? "INDEXER_CHAINED_TX_TYPE_COMMITMENT" : "INDEXER_CHAINED_TX_TYPE_TREE") ||
        !Array.isArray(node.spends) || node.spends.length !== (root ? 0 : 1) ||
        (!root && node.spends[0] !== chain[i + 1]?.txid))
      refuse("invalid Arkade batch branch");
    seen.add(node.txid);
  }
}

// Only call with the single validated payout. Null means the batch still
// needs blocks. Missing data, contradictions and HTTP failures stop the run.
export async function readArkadeFinality(output, policy, wallet) {
  const { txid, vout, isPreconfirmed, arkadeChainDepth, commitmentTxids } = output;
  const { minBitcoinConfirmations, allowPreconfirmed } = policy;
  const evidence = { txid, vout, isPreconfirmed, arkadeChainDepth };
  if (isPreconfirmed === true) {
    if (allowPreconfirmed !== true) refuse("preconfirmed Arkade payout has no Bitcoin settlement, retain the note");
    return { ...evidence, waived: true, bitcoinConfirmations: null };
  }
  if (isPreconfirmed !== false || arkadeChainDepth !== 0 || commitmentTxids.length !== 1 ||
      !Number.isSafeInteger(minBitcoinConfirmations) || minBitcoinConfirmations < 1)
    refuse("unproven Arkade settlement");
  const [commitmentTxid] = commitmentTxids;
  const branch = await finalityRead(wallet.indexerProvider.serverUrl, `/v1/indexer/vtxo/${txid}/${vout}/chain`);
  checkBatchBranch(parseArkadeJson(branch), output, commitmentTxid);

  const esplora = wallet.onchainProvider.baseUrl;
  const status = parseArkadeJson(await finalityRead(esplora, `/tx/${commitmentTxid}/status`));
  if (status?.confirmed === false && status.block_height === undefined && status.block_hash === undefined) return null;
  const { block_height: blockHeight, block_hash: blockHash } = status ?? {};
  if (status?.confirmed !== true || !Number.isSafeInteger(blockHeight) || blockHeight < 1 ||
      blockHeight > 0xffffffff || !txidValid(blockHash))
    refuse("invalid Bitcoin commitment status");
  const [tip, canonical] = await Promise.all([
    finalityRead(esplora, "/blocks/tip/height"), finalityRead(esplora, `/block-height/${blockHeight}`),
  ]);
  const tipHeight = parseArkadeJson(tip);
  if (!Number.isSafeInteger(tipHeight) || tipHeight < blockHeight || tipHeight > 0xffffffff || canonical !== blockHash)
    refuse("inconsistent Bitcoin commitment block");
  const bitcoinConfirmations = tipHeight - blockHeight + 1;
  if (bitcoinConfirmations < minBitcoinConfirmations) return null;
  return { ...evidence, waived: false, commitmentTxid, blockHeight, blockHash, tipHeight,
    bitcoinConfirmations, minBitcoinConfirmations };
}
