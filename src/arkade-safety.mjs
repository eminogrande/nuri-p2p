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
  const decimals = name === "decimals";
  const data = (decimals ? token : swap).encodeFunctionData(name, args);
  // Ethers v6 ignores a positional tag in provider.call(tx, tag), silently reading latest.
  const word = await provider.send("eth_call", [{ to: decimals ? USDC : V6, data }, block]);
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
  if (lock.token.toLowerCase() !== USDC || !isHexString(tokenCode, true) || tokenCode === "0x" || BigInt(decimals) !== 6n)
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

export function checkWindows(note, direction, tip, now, funding, margin = process.env.NURI_ORDER_MARGIN_SECONDS ?? "7200") {
  const { depth, age } = observationPolicy(note);
  const gap = Number(units(margin));
  if (!Number.isSafeInteger(gap)) refuse("invalid order margin");
  const blocks = assertBlockHeight(note.evmTimeoutBlock) - assertBlockHeight(tip.number);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(tip.timestamp) || tip.timestamp > now || now - tip.timestamp > 5)
    refuse("stale or invalid Base tip");
  const ark = note.refundLocktime;
  if (!Number.isSafeInteger(ark) || ark <= now || ark > 0xffffffff || blocks <= 0) refuse("expired or invalid refund deadline");
  // The solver sizes to whole Unix seconds with zero spare margin. Allow
  // only the fractional second lost between quote and observation on receive.
  const fastBlocks = blocks - (now - tip.timestamp) * 5;
  const early = now + Math.ceil(fastBlocks / 5);
  const late = now + Math.ceil(blocks / 4);
  const send = direction === "send";
  if (send ? late + gap > ark : ark + gap > early) refuse("insufficient refund ordering margin");
  // Receive waits for the solver to observe Base, then observes the Arkade
  // payout. Send can start observing Base as soon as the solver locks.
  const period = Math.max(Math.ceil((depth - 1) / 4), age) + 60;
  const observe = (send ? 1 : 2) * period;
  if (funding && observe > (POLLS[direction] - 1) * POLL_SECONDS)
    refuse("observation exceeds the polling window");
  if (funding && (!Number.isSafeInteger(note.validUntil) || note.validUntil <= now + observe))
    refuse("quote expires before funding can be observed");
  const required = 1800 + (funding ? observe : 0);
  if (send ? fastBlocks < required * 5 : ark - now < required) refuse("insufficient claim window");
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
  const tip = await provider.getBlock("latest");
  if (funding) await requireHistory(provider, key, tip, note);
  checkWindows(note, direction, tip, Math.floor(Date.now() / 1000), funding);
  return { key, data, tip };
}

export async function locked(provider, key, block = "latest") {
  const result = await view(provider, "swaps", [key], block);
  if (result === toBeHex(0, 32)) return false;
  if (result !== toBeHex(1, 32)) refuse("invalid lock response");
  return true;
}

async function probeBlock(provider, tip, depth) {
  const height = tip.number - depth + 1;
  if (height < 1) refuse("insufficient Base history");
  const block = await provider.getBlock(height);
  if (block?.number !== height || !Number.isSafeInteger(block.timestamp) ||
      block.timestamp <= 0 || block.timestamp >= tip.timestamp)
    refuse("historical Base block unavailable");
  return block;
}

// An unfunded key reads zero even on a healthy archive. Check a public v6
// mapping transition as a positive and negative control, plus the actual
// depth we'll need. A zero-filled response or a tag ignored as latest fails.
async function requireHistory(provider, key, tip, note) {
  const { depth } = observationPolicy(note);
  try {
    const block = await probeBlock(provider, tip, depth);
    const tag = toQuantity(block.number);
    const [before, after, version, present] = await Promise.all([
      locked(provider, history.evmSwapKey, toQuantity(history.claimBlock - 1)),
      locked(provider, history.evmSwapKey, toQuantity(history.claimBlock)),
      view(provider, "version", [], tag), locked(provider, key, tag),
    ]);
    if (before && !after && BigInt(version) === 6n && !present) return;
  } catch { /* Do not propagate an RPC URL or response body. */ }
  refuse("cannot verify historical Base state for a new lock");
}

export async function provenLock(provider, key, tip, note) {
  const { depth, age } = observationPolicy(note);
  const block = await probeBlock(provider, tip, depth);
  return tip.timestamp - block.timestamp >= age &&
    await locked(provider, key, toQuantity(block.number)) && await locked(provider, key);
}

// findLockups exposes spendable virtual outputs, not Bitcoin confirmation
// heights. Require the exact outpoint throughout a locally observed span of
// Base blocks, as well as its reported age. Restart on a change or absence.
export function observePayout(found, note, tip, previous) {
  if (found.length === 0) return null;
  const [output] = found;
  if (found.length !== 1 || output.value !== sats(note.toAmountSats) || output.assets?.length ||
      !/^[0-9a-f]{64}$/.test(output.txid) || !Number.isSafeInteger(output.vout) || output.vout < 0 ||
      !Number.isSafeInteger(output.expiresAt) || output.expiresAt <= tip.timestamp + 300)
    refuse("ambiguous or unusable Arkade payout");
  const created = output.createdAt?.getTime();
  if (!Number.isSafeInteger(created) || created <= 0) refuse("unproven Arkade payout age");
  const id = [output.txid, output.vout, created].join("-");
  const first = previous?.id === id ? previous.first : tip;
  const { depth, age } = observationPolicy(note);
  const ready = tip.number - first.number + 1 >= depth && tip.timestamp - first.timestamp >= age &&
    tip.timestamp * 1000 - created >= age * 1000;
  return { id, first, ready };
}
