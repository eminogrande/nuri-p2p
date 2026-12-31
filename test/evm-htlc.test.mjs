// The EVM half of a cross-chain swap, tested offline. No network, no key is
// funded, nothing is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Interface, Wallet } from "ethers";
import {
  ERC20SWAP_ABI, swapKeyV3 as swapKey, tipHeight, isLocked, lockTx, claimTx, refundTx,
  preimageFromClaimTx, assertBlockHeight, claimDeadlineOk, claimWindowOk,
} from "../src/evm-htlc.mjs";

// Same fixed vector as test/contracts/ERC20SwapKey.t.sol (asserted against the
// real contract there).
const VECTOR = {
  preimageHash: "0x" + "11".repeat(32),
  amount: 123,
  token: "0x1000000000000000000000000000000000000001",
  claimAddress: "0x2000000000000000000000000000000000000002",
  refundAddress: "0x3000000000000000000000000000000000000003",
  timelock: 777,
};
const VECTOR_KEY = "0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4";
const SWAP = "0x9000000000000000000000000000000000000009";
const wallet = new Wallet("0x" + "22".repeat(32));
const iface = new Interface(ERC20SWAP_ABI);

test("swapKey matches the contract vector", () => {
  assert.equal(swapKey(VECTOR), VECTOR_KEY);
});

test("changing any term changes the key", () => {
  const base = swapKey(VECTOR);
  for (const over of [
    { preimageHash: "0x" + "12".repeat(32) },
    { amount: 124 },
    { token: "0x1000000000000000000000000000000000000002" },
    { claimAddress: "0x2000000000000000000000000000000000000003" },
    { refundAddress: "0x3000000000000000000000000000000000000004" },
    { timelock: 778 },
  ]) {
    assert.notEqual(swapKey({ ...VECTOR, ...over }), base, `${Object.keys(over)[0]} did not change the key`);
  }
});

test("a timestamp-shaped timelock is refused, not silently used", () => {
  // ERC20Swap compares against block.number, so a unix timestamp would never expire.
  assert.throws(() => assertBlockHeight(500000000), /block height, not a timestamp/);
  assert.throws(() => swapKey({ ...VECTOR, timelock: 1_800_000_000 }), /block height, not a timestamp/);
  assert.throws(() => assertBlockHeight(0), /positive block height/);
  assert.throws(() => assertBlockHeight(1.5), /positive block height/);
  assert.equal(assertBlockHeight(499999999), 499999999);
});

test("a claim needs real seconds left, not one block", () => {
  // 0.2 s blocks: tip = timelock - 1 is 0.2 s of wall clock, one block from a refund.
  assert.equal(claimWindowOk(100000, 99999, { secondsPerBlock: 0.2, minSeconds: 300 }), false);
  // 1500 blocks away is 300 s at 0.2 s/block: exactly enough.
  assert.equal(claimWindowOk(100000, 98500, { secondsPerBlock: 0.2, minSeconds: 300 }), true);
  // The same height is fine on a 12 s chain.
  assert.equal(claimWindowOk(100000, 99975, { secondsPerBlock: 12, minSeconds: 300 }), true);
  // Guard removals: a zero or negative cadence must not read as "plenty of time".
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: 0, minSeconds: 300 }), /secondsPerBlock must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: Infinity, minSeconds: 300 }), /secondsPerBlock must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: 0.2, minSeconds: -1 }), /minSeconds must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: 0.2, minSeconds: 0 }), /minSeconds must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: 0.2, minSeconds: Infinity }), /minSeconds must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: 0.2, minSeconds: NaN }), /minSeconds must be a finite positive number/);
  assert.throws(() => claimWindowOk(100000, 1, { secondsPerBlock: -0.2, minSeconds: 300 }), /secondsPerBlock must be a finite positive number/);
  // At or past the timelock there is no window at all, whatever the cadence says.
  assert.equal(claimWindowOk(100000, 100000, { secondsPerBlock: 0.2, minSeconds: 1 }), false);
  assert.equal(claimWindowOk(100000, 100001, { secondsPerBlock: 12, minSeconds: 1 }), false);
  assert.throws(() => claimWindowOk(500000000, 1, { secondsPerBlock: 0.2, minSeconds: 300 }), /block height, not a timestamp/);
});

test("claim deadline is before the timelock, not at it", () => {
  assert.equal(claimDeadlineOk(777, 776), true);
  assert.equal(claimDeadlineOk(777, 777), false);
  assert.equal(claimDeadlineOk(777, 778), false);
  assert.throws(() => claimDeadlineOk(500000000, 1), /block height, not a timestamp/);
});

test("lock/claim/refund populate transactions without a provider", async () => {
  const lock = await lockTx({ swap: SWAP, wallet, ...VECTOR });
  assert.equal(lock.to, SWAP);
  assert.equal(lock.data.slice(0, 10), iface.getFunction("lock").selector);

  const claim = await claimTx({
    swap: SWAP, wallet, preimage: "0x" + "aa".repeat(32),
    amount: VECTOR.amount, token: VECTOR.token, refundAddress: VECTOR.refundAddress, timelock: VECTOR.timelock,
  });
  assert.equal(claim.to, SWAP);
  assert.equal(claim.data.slice(0, 10), iface.getFunction("claim").selector);
  // 5-arg claim only: preimage, amount, token, refundAddress, timelock
  assert.equal(claim.data.length, 2 + 2 * (4 + 32 * 5));

  const refund = await refundTx({ swap: SWAP, wallet, ...VECTOR });
  assert.equal(refund.to, SWAP);
  assert.equal(refund.data.slice(0, 10), iface.getFunction("refund").selector);

  await assert.rejects(() => lockTx({ swap: SWAP, wallet, ...VECTOR, timelock: 500000000 }), /block height, not a timestamp/);
});

test("tipHeight and isLocked read the provider", async () => {
  assert.equal(await tipHeight({ getBlockNumber: async () => 42 }), 42);
  const provider = {
    call: async () => iface.encodeFunctionResult("swaps", [true]),
  };
  assert.equal(await isLocked(provider, VECTOR_KEY, SWAP), true);
  const unlocked = { call: async () => iface.encodeFunctionResult("swaps", [false]) };
  assert.equal(await isLocked(unlocked, VECTOR_KEY, SWAP), false);
});

test("preimageFromClaimTx recovers the preimage from claim calldata", async () => {
  const preimage = "0x" + "ab".repeat(32);
  const data = iface.encodeFunctionData("claim", [
    preimage, VECTOR.amount, VECTOR.token, VECTOR.refundAddress, VECTOR.timelock,
  ]);
  const provider = { getTransaction: async () => ({ data }) };
  assert.equal(await preimageFromClaimTx(provider, "0x" + "01".repeat(32)), preimage);
});

test("preimageFromClaimTx returns null for a refund tx", async () => {
  const data = iface.encodeFunctionData("refund", [
    VECTOR.preimageHash, VECTOR.amount, VECTOR.token, VECTOR.claimAddress, VECTOR.timelock,
  ]);
  const provider = { getTransaction: async () => ({ data }) };
  assert.equal(await preimageFromClaimTx(provider, "0x" + "02".repeat(32)), null);
});

test("wrong-shaped calldata is refused, not guessed at", async () => {
  const claimData = iface.encodeFunctionData("claim", [
    "0x" + "ab".repeat(32), VECTOR.amount, VECTOR.token, VECTOR.refundAddress, VECTOR.timelock,
  ]);
  // Truncated claim calldata.
  let provider = { getTransaction: async () => ({ data: claimData.slice(0, 2 + 8 + 64) }) };
  await assert.rejects(() => preimageFromClaimTx(provider, "0x" + "03".repeat(32)), /wrong calldata length/);
  // Unknown selector, right length.
  provider = { getTransaction: async () => ({ data: "0xdeadbeef" + claimData.slice(10) }) };
  await assert.rejects(() => preimageFromClaimTx(provider, "0x" + "03".repeat(32)));
  // Missing transaction.
  provider = { getTransaction: async () => null };
  await assert.rejects(() => preimageFromClaimTx(provider, "0x" + "04".repeat(32)), /no transaction/);
});
