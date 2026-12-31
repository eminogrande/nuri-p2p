// The EVM half of a cross-chain swap: Boltz's ERC20Swap v2.1.3
// (contracts/ERC20Swap.sol, unchanged). Same secret as the Bitcoin half — the
// preimage hash is SHA256(preimage), revealed when a claim goes on chain.
//
// ERC20Swap checks block.number, so the timelock is a block height, not a unix
// timestamp. Claim pays the claim address (the contract passes msg.sender as
// claimAddress, so only that address finds the swap); refund pays the refund
// address, which the contract sets to whoever sent the lock.

import { AbiCoder, Contract, Interface, MaxUint256, keccak256, solidityPacked, isHexString, getAddress } from "ethers";

export const ERC20SWAP_ABI = [
  "function lock(bytes32 preimageHash, uint256 amount, address tokenAddress, address claimAddress, uint256 timelock)",
  // external 5-arg overload: claimAddress is msg.sender, so this is what a claimer sends.
  "function claim(bytes32 preimage, uint256 amount, address tokenAddress, address refundAddress, uint256 timelock)",
  "function refund(bytes32 preimageHash, uint256 amount, address tokenAddress, address claimAddress, uint256 timelock)",
  "function swaps(bytes32 hash) view returns (bool)",
  "function hashValues(bytes32 preimageHash, uint256 amount, address tokenAddress, address claimAddress, address refundAddress, uint256 timelock) view returns (bytes32)",
];

const iface = new Interface(ERC20SWAP_ABI);

const asBytes32 = (x, name) => {
  if (!isHexString(x, 32)) throw new Error(`${name} must be 32 bytes of hex`);
  return x;
};

// Above 500000000 a locktime means a unix timestamp on Bitcoin. ERC20Swap
// compares its timelock against block.number, where a timestamp-sized number
// would never expire — or a height-sized one would expire immediately. Refuse
// both, same ceiling as btc.mjs.
export function assertBlockHeight(timelock) {
  if (!Number.isSafeInteger(timelock) || timelock <= 0) throw new Error("timelock must be a positive block height");
  if (timelock >= 500000000) throw new Error("timelock must be a block height, not a timestamp");
  return timelock;
}

/** Claim is still possible while the tip is below the timelock. */
export function claimDeadlineOk(timelock, tip) {
  assertBlockHeight(timelock);
  if (!Number.isSafeInteger(tip) || tip < 0) throw new Error("tip must be a block height");
  return tip < timelock;
}

/**
 * Is there enough wall clock left to claim AND be mined before the refund opens?
 * `tip < timelock` is not enough: on a 0.2 s chain, tip == timelock - 1 is one
 * block from a refund. Require `minSeconds` of real time left, converted with the
 * measured seconds-per-block.
 */
export function claimWindowOk(timelock, tip, { secondsPerBlock, minSeconds }) {
  assertBlockHeight(timelock);
  if (!Number.isSafeInteger(tip) || tip < 0) throw new Error("tip must be a block height");
  // Finite and strictly positive, both of them: Infinity and 0 both read as
  // "plenty of time" and let a claim through at the refund boundary.
  if (!Number.isFinite(secondsPerBlock) || !(secondsPerBlock > 0)) throw new Error("secondsPerBlock must be a finite positive number");
  if (!Number.isFinite(minSeconds) || !(minSeconds > 0)) throw new Error("minSeconds must be a finite positive number");
  if (tip >= timelock) return false;
  return (timelock - tip) * secondsPerBlock >= minSeconds;
}

export function swapValues({ preimageHash, amount, token, claimAddress, refundAddress, timelock }) {
  assertBlockHeight(timelock);
  if ((!Number.isSafeInteger(amount) && typeof amount !== "bigint") || amount <= 0 || amount > MaxUint256)
    throw new Error("amount must be a positive uint256");
  return [asBytes32(preimageHash, "preimageHash"), amount, getAddress(token), getAddress(claimAddress), getAddress(refundAddress), timelock];
}

// Only the original one-argument API defaults to the vendored v3 contract.
// Arkade supplies the verified version and compares with hashValues or a saved key.
export function swapKey(lock, version, expectedKey) {
  if (arguments.length === 1) version = 3;
  if (version !== 3 && version !== 6) throw new Error("unknown ERC20Swap version");
  const types = ["bytes32", "uint256", "address", "address", "address", "uint256"];
  const values = swapValues(lock);
  const key = keccak256(version === 3 ? solidityPacked(types, values) : AbiCoder.defaultAbiCoder().encode(types, values));
  if (arguments.length >= 3 && key !== expectedKey) throw new Error("ERC20Swap key mismatch");
  return key;
}

export const tipHeight = (provider) => provider.getBlockNumber();

export async function isLocked(provider, key, swap) {
  const data = iface.encodeFunctionData("swaps", [asBytes32(key, "key")]);
  const [locked] = iface.decodeFunctionResult("swaps", await provider.call({ to: getAddress(swap), data }));
  return locked;
}

// A wallet as runner: populateTransaction needs no provider and sends nothing.
const contract = (swap, wallet) => new Contract(getAddress(swap), ERC20SWAP_ABI, wallet);

/** Lock tokens. Refund address is msg.sender of this tx. */
export async function lockTx({ swap, wallet, preimageHash, amount, token, claimAddress, timelock }) {
  assertBlockHeight(timelock);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("amount must be positive");
  return contract(swap, wallet).lock.populateTransaction(
    asBytes32(preimageHash, "preimageHash"), amount, getAddress(token), getAddress(claimAddress), timelock,
  );
}

/** Claim with the secret. Pays msg.sender, which must equal claimAddress. */
export async function claimTx({ swap, wallet, preimage, amount, token, refundAddress, timelock }) {
  assertBlockHeight(timelock);
  return contract(swap, wallet).claim.populateTransaction(
    asBytes32(preimage, "preimage"), amount, getAddress(token), getAddress(refundAddress), timelock,
  );
}

/** Refund after the timelock. Pays the address that sent the lock (refundAddress). */
export async function refundTx({ swap, wallet, preimageHash, amount, token, claimAddress, timelock }) {
  assertBlockHeight(timelock);
  return contract(swap, wallet).refund.populateTransaction(
    asBytes32(preimageHash, "preimageHash"), amount, getAddress(token), getAddress(claimAddress), timelock,
  );
}

/** The secret, read back out of a claim transaction on chain. Refund → null. */
export async function preimageFromClaimTx(provider, txHash) {
  const tx = await provider.getTransaction(txHash);
  if (!tx) throw new Error(`no transaction ${txHash}`);
  const data = tx.data;
  if (!isHexString(data)) throw new Error("transaction has no calldata");
  // claim and refund both take five words after the selector. Refuse anything else
  // instead of reading a preimage out of calldata that is not a claim.
  if (data.length !== 2 + 2 * (4 + 32 * 5)) throw new Error("not a claim or refund tx: wrong calldata length");
  const parsed = iface.parseTransaction({ data });
  if (!parsed) throw new Error("not a claim or refund tx");
  if (parsed.name === "refund") return null;
  if (parsed.name !== "claim") throw new Error(`not a claim or refund tx: ${parsed.name}`);
  return parsed.args.preimage;
}
