// Gates for the two Arkade clients. Only public lock terms reach the RPC here.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  Interface, MaxUint256, SigningKey, ZeroAddress, getAddress, isHexString,
  keccak256, sha256, toBeHex, toQuantity,
} from "ethers";
import { CHAIN_ID, TOKENS } from "./constants.mjs";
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

// Only fixed local diagnostics may reach the console. Ethers and SDK errors can
// include the endpoint, request body, preimage or signed transaction.
class Refusal extends Error {}
export const refuse = (message) => { throw new Refusal(message); };
export const safeMessage = (error) => error instanceof Refusal ? error.message : "swap failed, external error details withheld";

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
  if (Math.floor((minConfirmations - 1) / 5) < minAgeSeconds) refuse("quoted depth cannot establish the required age");
  const depth = Math.max(151, minConfirmations);
  const age = Math.max(30, minAgeSeconds);
  return { depth, age };
}

function quantity(value) {
  return typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value);
}

// ethers' normalized Block drops Base's timestampMs. Check the full phase
// against BaseTime at this exact height, even for a tip read as "latest".
export async function baseBlock(provider, tag = "latest") {
  const raw = await provider.send("eth_getBlockByNumber", [tag, false]);
  if (!raw || ![raw.number, raw.timestamp, raw.timestampMs].every(quantity)) refuse("incomplete Base header");
  const number = assertBlockHeight(Number(raw.number));
  const timestamp = Number(raw.timestamp), timestampMs = Number(raw.timestampMs);
  if ((tag !== "latest" && tag !== raw.number) || !Number.isSafeInteger(timestampMs) || timestampMs <= 0 ||
      timestampMs % 200 !== 0 || Math.floor(timestampMs / 1000) !== timestamp ||
      BigInt(await view(provider, "timestampMs", [], raw.number)) !== BigInt(timestampMs))
    refuse("unverified Base block time");
  return { number, timestamp, timestampMs, baseFeePerGas: raw.baseFeePerGas };
}

function baseFees(tip) {
  const fee = quantity(tip.baseFeePerGas) ? BigInt(tip.baseFeePerGas) : 0n;
  if (fee < 5_000_000n || fee > MaxUint256 / 2n) refuse("missing or unusable Base fee");
  return { maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee / 10n };
}

export function checkWindows(note, direction, tip, nowMs, funding, margin = process.env.NURI_ORDER_MARGIN_SECONDS ?? "7200") {
  const { depth, age } = observationPolicy(note);
  const gap = Number(units(margin));
  if (!Number.isSafeInteger(gap * 1000)) refuse("invalid order margin");
  const blocks = assertBlockHeight(note.evmTimeoutBlock) - assertBlockHeight(tip.number);
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(tip.timestampMs) || tip.timestampMs % 200 !== 0 ||
      Math.floor(tip.timestampMs / 1000) !== tip.timestamp || tip.timestampMs > nowMs || nowMs - tip.timestampMs > 5000)
    refuse("stale or invalid Base tip");
  const ark = note.refundLocktime;
  if (!Number.isSafeInteger(ark) || ark * 1000 <= nowMs || ark > 0xffffffff || blocks <= 0)
    refuse("expired or invalid refund deadline");
  const earlyMs = tip.timestampMs + blocks * 200;
  const lateMs = nowMs + blocks * 250;
  const send = direction === "send";
  // The solver uses whole seconds. Allow strictly less than 1 s of receive
  // rounding at both gates. Keep the full slow-bound margin on send.
  const separationMs = send ? ark * 1000 - lateMs : earlyMs - ark * 1000;
  if (send ? separationMs < gap * 1000 : separationMs <= gap * 1000 - 1000)
    refuse("insufficient refund ordering margin");
  // Receive waits for the solver to observe Base, then observes the Arkade
  // payout. Send can start observing Base as soon as the solver locks.
  const period = Math.max(Math.ceil((depth - 1) / 4), age) + 60;
  const observe = (send ? 1 : 2) * period;
  if (funding && observe > (POLLS[direction] - 1) * POLL_SECONDS)
    refuse("observation exceeds the polling window");
  if (funding && (!Number.isSafeInteger(note.validUntil) || note.validUntil * 1000 <= nowMs + observe * 1000))
    refuse("quote expires before funding can be observed");
  const required = 1800 + (funding ? observe : 0);
  if ((send ? earlyMs : ark * 1000) - nowMs < required * 1000) refuse("insufficient claim window");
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
    if (before && !after && BigInt(version) === 6n && interval === (depth - 1) * 200 && interval >= age * 1000)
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

// Inspect the SDK's VirtualCoin before the solver reader strips its script
// and spend state. The off-chain opt-in waives confirmation depth only.
export function observePayout(found, note, tip, previous) {
  if (found.length === 0) return null;
  const [output] = found;
  const expiry = output.expiresAt?.getTime();
  if (found.length !== 1 || output.value !== sats(note.toAmountSats) ||
      (output.assets !== undefined && (!Array.isArray(output.assets) || output.assets.length)) ||
      typeof output.script !== "string" || output.script !== note.pkScript ||
      output.isSpent !== false || output.isSwept !== false || output.isUnrolled !== false ||
      output.spentBy !== "" || output.settledBy ||
      typeof output.txid !== "string" || !/^[0-9a-f]{64}$/.test(output.txid) || /^0+$/.test(output.txid) ||
      !Number.isSafeInteger(output.vout) || output.vout < 0 || output.vout > 0xffffffff ||
      !Number.isSafeInteger(expiry) || expiry <= tip.timestampMs + 300_000)
    refuse("ambiguous or unusable Arkade payout");
  const created = output.createdAt?.getTime();
  if (!Number.isSafeInteger(created) || created <= 0) refuse("unproven Arkade payout age");
  const id = [output.txid, output.vout, created].join("-");
  const first = previous?.id === id ? previous.first : tip;
  const ready = observedSince(first, tip, note) && tip.timestampMs - created >= observationPolicy(note).age * 1000;
  return { id, first, ready };
}
