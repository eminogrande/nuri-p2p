import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MaxUint256, ZeroAddress, ZeroHash, keccak256, sha256, toBeHex, toQuantity } from "ethers";
import { swapKey, swapKeyV3, swapValues } from "../src/evm-htlc.mjs";
import {
  V6, USDC, checkCovenantInputs, checkSwap, checkWindows, locked, lockTerms, observationPolicy,
  observePayout, provenLock, safeMessage, saveNote, swap, units, verifyDeployment,
} from "../src/arkade-safety.mjs";

const proof = JSON.parse(readFileSync("proofs/erc20swap-v6-deploy.json"));
const control = JSON.parse(readFileSync("proofs/arkade-swap-d4352cb6a710.json"));
const { runtime } = JSON.parse(readFileSync("src/abi/erc20swap-v6.json"));
const vector = proof.keyVector.inputs;
const legacy = "0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4";
const key6 = "0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895";
const now = Math.floor(Date.now() / 1000);
const tip = { number: 78_000_000, timestamp: now };
const preimage = "ab".repeat(32);
const note = {
  evmContract: V6, token: USDC, evmAmount: "160000", preimage,
  paymentHash: sha256("0x" + preimage).slice(2), evmClaimAddress: vector.claim, evmRefundAddress: vector.refund,
  evmTimeoutBlock: tip.number + 100_000, refundLocktime: now + 32_200, validUntil: now + 900,
  minConfirmations: 151, minAgeSeconds: 30,
};
const receive = { ...note, refundLocktime: now + 12000, toAmountSats: 350 };
const { lock } = lockTerms(note, "send", vector.claim);
const key = swapKey(lock, 6);
const word = (n) => toBeHex(n, 32);

function rpc(o = {}) {
  const calls = [];
  return {
    calls,
    getCode: async (account) => account === V6 ? (o.code ?? runtime) : (o.tokenCode ?? "0x01"),
    getBlock: async (tag) => tag === "latest" ? tip : (o.noBlock ? null : { number: tag, timestamp: now - (o.age ?? 30) }),
    async send(method, params) {
      if (method === "eth_chainId") return o.chain ?? "0x2105";
      assert.equal(method, "eth_call");
      const [{ to, data }, tag] = params;
      assert.ok(!data.includes(preimage));
      if (to === USDC && data === "0x313ce567") return o.decimals ?? word(6);
      assert.equal(to, V6);
      const { name, args } = swap.parseTransaction({ data });
      calls.push({ name, args, tag });
      if (name === "version") return tag === "latest" ? o.version ?? word(6) : o.probeVersion ?? word(6);
      if (name === "hashValues") return o.key ?? key;
      assert.equal(name, "swaps");
      if (o.pruned) throw new Error("no historical state");
      if (args[0] === control.evmSwapKey) {
        if (tag === toQuantity(77311468)) return o.before ?? word(1);
        if (tag === "latest") return word(0);
        assert.equal(tag, toQuantity(77311469));
        return o.after ?? word(0);
      }
      assert.equal(args[0], key);
      if (tag === "latest") return o.latest ?? word(1);
      return o.history ?? word(1);
    },
  };
}

test("raw eth_call carries the historical tag through locked, including the public claim transition", async () => {
  const p = rpc();
  assert.equal(await locked(p, control.evmSwapKey, "0x49badec"), true);
  assert.equal(await locked(p, control.evmSwapKey, "0x49baded"), false);
  assert.equal(await locked(p, control.evmSwapKey), false);
  assert.deepEqual(p.calls.map(c => c.tag), ["0x49badec", "0x49baded", "latest"]);
});

test("v3 and v6 each accept only their own exact deployment vector", () => {
  const terms = { ...vector, claimAddress: vector.claim, refundAddress: vector.refund };
  assert.equal(proof.keyVector.hashValues, key6);
  assert.throws(() => swapKey(terms), /version/);
  assert.equal(swapKeyV3(terms), legacy);
  for (const [version, expected, other] of [[3, legacy, key6], [6, key6, legacy]]) {
    assert.equal(swapKey(terms, version, expected), expected);
    assert.throws(() => swapKey(terms, version, other), /key mismatch/);
    assert.throws(() => swapKey(terms, version, undefined), /key mismatch/);
  }
  for (const version of [null, undefined, "6", 4]) assert.throws(() => swapKey(terms, version), /version/);
});

test("v6 verifies live chain, runtime, version, USDC and the exact six public fields", async () => {
  assert.equal(keccak256(runtime), proof.runtimeCodehash);
  assert.equal((runtime.length - 2) / 2, 8535);
  const p = rpc();
  assert.equal(await verifyDeployment(p, lock), key);
  assert.deepEqual([...p.calls.find(c => c.name === "hashValues").args], swapValues({ ...lock }).map(
    v => typeof v === "number" ? BigInt(v) : v));
  for (const change of [
    { chain: "0x1" }, { chain: "" }, { code: "0xaabb" }, { code: "0x" }, { version: word(3) },
    { version: word(262) }, { version: "0x" }, { tokenCode: "0x" }, { decimals: word(18) },
    { decimals: "0x06" }, { key: swapKey(lock, 3) }, { key: ZeroHash }, { key: "0x" },
  ]) await assert.rejects(verifyDeployment(rpc(change), lock));
  // An internally consistent v3 answer must still fail the v6 identity check.
  await assert.rejects(verifyDeployment(rpc({ version: word(3), key: swapKey(lock, 3) }), lock), /wrong ERC20Swap version/);
  await assert.rejects(verifyDeployment(rpc(), { ...lock, token: vector.token }), /USDC/);
  await assert.rejects(verifyDeployment({ ...rpc(), getCode: async () => { throw Error("offline"); } }, lock));
});

test("only canonical uint256 units and valid parties, signer, deployment and preimage can be encoded", () => {
  for (const bad of [0, 1, 1.5, "0", "01", " 1", "1.5", "1e2", "-1", [1], undefined, String(MaxUint256 + 1n)])
    assert.throws(() => units(bad));
  assert.equal(units(String(MaxUint256)), MaxUint256);
  for (const change of [
    { evmContract: vector.token }, { token: vector.token }, { evmAmount: "1.5" }, { evmTimeoutBlock: 1.5 },
    { evmTimeoutBlock: now }, { evmClaimAddress: ZeroAddress }, { evmRefundAddress: ZeroAddress },
    { evmRefundAddress: "0x1234" }, { paymentHash: "ff".repeat(32) }, { preimage: undefined },
    ...["evmRefundAddress", "evmClaimAddress", "evmTimeoutBlock", "evmAmount", "token"].map(k => ({ [k]: undefined })),
  ]) assert.throws(() => lockTerms({ ...note, ...change }, "send", vector.claim));
  for (const [direction, signer, other, name] of [
    ["send", vector.claim, vector.refund, "claim"], ["receive", vector.refund, vector.claim, "lock"],
  ]) {
    assert.throws(() => lockTerms(note, direction, other), /signing account/);
    const { data } = lockTerms(note, direction, signer);
    const decoded = swap.parseTransaction({ data });
    assert.equal(decoded.name, name);
    assert.deepEqual([...decoded.args], ["0x" + (name === "lock" ? note.paymentHash : preimage),
      160000n, lock.token, other, BigInt(note.evmTimeoutBlock)]);
  }
});

test("both Taproot scripts and the settlement key must be usable and match the directed signer", () => {
  const pk = "22".repeat(32), script = "5120" + pk;
  const quote = { v: 1, solver_pubkey: pk, profile: { evm_chain_id: 8453, evm_contract_address: V6.slice(2) } };
  checkCovenantInputs(quote, script, script, pk);
  for (const bad of [undefined, "", "zz", "00".repeat(32), pk + "aa"]) {
    assert.throws(() => checkCovenantInputs({ ...quote, solver_pubkey: bad }, script, script));
    assert.throws(() => checkCovenantInputs(quote, "5120" + bad, script));
    assert.throws(() => checkCovenantInputs(quote, script, "5120" + bad));
  }
  assert.throws(() => checkCovenantInputs(quote, script, script, "ff".repeat(32)));
  assert.throws(() => checkCovenantInputs({ ...quote, v: 2 }, script, script));
  assert.throws(() => checkCovenantInputs(quote, script, "0020" + pk));
});

test("a local floor is mandatory independently in each direction and historical reads must work", async t => {
  t.mock.method(Date, "now", () => now * 1000);
  for (const [n, direction, who, output] of [
    [note, "send", vector.claim, 160000], [receive, "receive", vector.refund, 350],
  ]) {
    for (const minimum of [undefined, "0", "1.2", String(output + 1)])
      await assert.rejects(checkSwap(rpc(), n, direction, who, { funding: true, minimum }), /minimum|integer units/);
    const min = { funding: true, minimum: String(output) };
    const healthy = rpc({ history: word(0) });
    assert.equal((await checkSwap(healthy, n, direction, who, min)).key, key);
    assert.ok(healthy.calls.some(c => c.name === "version" && c.tag === toQuantity(tip.number - 150)));
    for (const bad of [{ pruned: true }, { before: word(0) }, { after: word(1) }, { noBlock: true },
      { probeVersion: word(0) }, { history: "0x" }, { history: word(1) }, { age: 0 }, { age: -3 }]) {
      await assert.rejects(checkSwap(rpc({ history: word(0), ...bad }), n, direction, who, min), /historical/);
    }
  }
  await assert.rejects(checkSwap(rpc(), { ...receive, toAmountSats: 0 }, "receive", vector.refund, { minimum: "1" }));
  await assert.rejects(checkSwap(rpc(), { ...note, evmSwapKey: swapKey(lock, 3) }, "send", vector.claim, { funding: false }), /saved/);
});

test("order margin includes equality, conservative fractions, both clocks and remaining claim time", () => {
  const check = (n, d, override, margin = "7200") => checkWindows({ ...n, ...override }, d, tip, now, true, margin);
  check(note, "send", {});
  check(receive, "receive", { refundLocktime: now + 12800 });
  assert.throws(() => check(note, "send", { evmTimeoutBlock: note.evmTimeoutBlock + 1 }), /margin/);
  check(receive, "receive", { refundLocktime: now + 12800, evmTimeoutBlock: note.evmTimeoutBlock - 4 });
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 12800, evmTimeoutBlock: note.evmTimeoutBlock - 5 }), /margin/);
  assert.throws(() => check(note, "send", { refundLocktime: now + 24999 }), /margin/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 20001 }), /margin/);
  assert.throws(() => check(note, "send", {}, "7201"), /margin/);
  for (const bad of ["0", "-1", "", "7.5"]) assert.throws(() => check(note, "send", {}, bad));
  assert.throws(() => check(note, "send", { evmTimeoutBlock: tip.number + 8999 }), /claim window/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 1799 }), /claim window/);
  assert.throws(() => check(note, "send", { evmTimeoutBlock: tip.number }), /expired/);
  for (const timestamp of [undefined, now - 6, now + 1])
    assert.throws(() => checkWindows(note, "send", { ...tip, timestamp }, now, true), /tip/);
});

test("recorded Base lock headers pass at exactly the solver margin, never a full second over", () => {
  for (const [direction, number, timestamp, evmTimeoutBlock, refundLocktime] of [
    ["send", 77234677, 1798637311, 79655386, 1799249689],
    ["send", 77311447, 1798652665, 79732165, 1799265045], // last block before lock
    ["send", 77311448, 1798652665, 79732165, 1799265045],
    ["receive", 77349235, 1798660222, 77449227, 1798673021],
  ]) {
    const terms = { ...note, evmTimeoutBlock, refundLocktime, validUntil: timestamp + 900 };
    const check = (change, margin = "7200", funding = true) =>
      checkWindows({ ...terms, ...change }, direction, { number, timestamp }, timestamp, funding, margin);
    check({});
    check({}, "7200", false);
    assert.throws(() => check({}, "7201"), /margin/);
    assert.throws(() => check({ refundLocktime: refundLocktime + (direction === "send" ? -1 : 1) }), /margin/);
    assert.throws(() => check({ refundLocktime: direction === "send" ? timestamp + 1 : timestamp + 30000 }), /margin/);
    assert.throws(() => check({ refundLocktime: timestamp }), /expired/);
    assert.throws(() => check({ evmTimeoutBlock: number }), /expired/);
  }
});

test("five seconds of accepted tip lag cannot create a margin or a claim window", () => {
  const stale = { ...tip, timestamp: now - 5 };
  const advanced = { ...tip, number: tip.number + 25 };
  const tightReceive = { ...receive, refundLocktime: now + 12800 };
  const tightSend = { ...note, evmTimeoutBlock: tip.number + 9000 };
  checkWindows(tightReceive, "receive", tip, now, true);
  checkWindows(tightSend, "send", tip, now, false);
  for (const header of [stale, advanced]) {
    assert.throws(() => checkWindows(tightReceive, "receive", header, now, true), /margin/);
    assert.throws(() => checkWindows(tightSend, "send", header, now, false), /claim window/);
  }
  checkWindows({ ...tightSend, evmTimeoutBlock: tip.number + 9025 }, "send", stale, now, false);
  assert.throws(() => checkWindows({ ...note, refundLocktime: now + 32199 }, "send", stale, now, true), /margin/);
});

test("budget both sequential receive observations against polling, validity and claim time", () => {
  const check = changes => checkWindows({ ...receive, ...changes }, "receive", tip, now, true);
  const slow = { minConfirmations: 2501, minAgeSeconds: 500 };
  assert.throws(() => check(slow), /polling/);
  assert.throws(() => check({ ...slow, validUntil: now + 5000 }), /polling/);
  const medium = { minConfirmations: 901, minAgeSeconds: 180 };
  assert.throws(() => check({ ...medium, refundLocktime: now + 2085 }), /claim window/);
  assert.throws(() => check({ ...medium, validUntil: now + 570 }), /quote/);
  check({ ...medium, validUntil: now + 571, refundLocktime: now + 2370 });
  checkWindows({ ...note, ...slow }, "send", tip, now, true);
  assert.throws(() => checkWindows({ ...note, minConfirmations: 4801, validUntil: now + 5000 },
    "send", tip, now, true), /polling/);
});

test("observation and inclusion must still fit after approval, expired quotes do not block safe disclosure", () => {
  const n = { ...receive, validUntil: now + 197 };
  checkWindows(n, "receive", tip, now, true);
  assert.throws(() => checkWindows(n, "receive", tip, now + 1, true), /quote expires/);
  checkWindows(n, "receive", { ...tip, timestamp: now + 100 }, now + 100, false);
  assert.throws(() => checkWindows({ ...n, refundLocktime: now + 1799 }, "receive", tip, now, false), /claim window/);
  assert.throws(() => checkWindows({ ...note, validUntil: now + 1 }, "send", tip, now, true));
  for (const bad of [{ minConfirmations: 3 }, { minAgeSeconds: -1 }, { minConfirmations: undefined }, { minAgeSeconds: 0.1 }])
    assert.throws(() => observationPolicy({ ...note, ...bad }));
  assert.deepEqual(observationPolicy({ minConfirmations: 3, minAgeSeconds: 0 }), { depth: 151, age: 30 });
});

test("depth and age require both historical and current state, including on resume", async () => {
  const p = rpc();
  assert.equal(await provenLock(p, key, tip, note), true);
  assert.deepEqual(p.calls.map(c => c.tag), [toQuantity(tip.number - 150), "latest"]);
  for (const change of [{ history: word(0) }, { age: 29 }, { latest: word(0) }])
    assert.equal(await provenLock(rpc(change), key, tip, note), false);
  for (const change of [{ pruned: true }, { noBlock: true }, { history: "0x" }, { latest: word(2) }])
    await assert.rejects(provenLock(rpc(change), key, tip, note));
  const stronger = { ...note, minConfirmations: 201, minAgeSeconds: 40 };
  assert.equal(await provenLock(rpc({ age: 39 }), key, tip, stronger), false);
  const q = rpc({ age: 40 });
  assert.equal(await provenLock(q, key, tip, stronger), true);
  assert.equal(q.calls[0].tag, toQuantity(tip.number - 200));
});

test("receive requires the same exact spendable outpoint across the whole observation window", () => {
  const out = { txid: "cc".repeat(32), vout: 0, value: 350, createdAt: new Date(now * 1000), expiresAt: now + 999 };
  const first = observePayout([out], receive, tip);
  assert.equal(first.ready, false);
  const next = { number: tip.number + 150, timestamp: now + 30 };
  assert.ok(observePayout([out], receive, next, first).ready);
  assert.ok(!observePayout([out], receive, { ...next, number: tip.number + 149 }, first).ready);
  assert.ok(!observePayout([out], receive, { ...next, timestamp: now + 29 }, first).ready);
  const old = { ...out, createdAt: new Date((now - 100) * 1000) };
  const oldFirst = observePayout([old], receive, tip);
  assert.ok(!observePayout([old], receive, { ...next, timestamp: now + 29 }, oldFirst).ready);
  const recent = { ...out, createdAt: new Date((now + 1) * 1000) };
  assert.ok(!observePayout([recent], receive, next, observePayout([recent], receive, tip)).ready);
  assert.ok(!observePayout([{ ...out, vout: 1 }], receive, next, first).ready);
  assert.equal(observePayout([], receive, next, first), null);
  for (const bad of [[out, out], [{ ...out, value: 349 }], [{ ...out, createdAt: undefined }],
    [{ ...out, expiresAt: now + 60 }], [{ ...out, assets: [{}] }]])
    assert.throws(() => observePayout(bad, receive, next, first));
});

test("notes replace atomically at 0600 without stale temp files, provider errors stay private", t => {
  const dir = mkdtempSync(join(tmpdir(), "arkade-note-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "note.json");
  saveNote(file, { n: 1 });
  const old = statSync(file);
  chmodSync(file, 0o644);
  saveNote(file, { n: 2 });
  assert.notEqual(statSync(file).ino, old.ino);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file)).n, 2);
  mkdirSync(join(dir, "blocked"));
  assert.throws(() => saveNote(join(dir, "blocked"), {}));
  assert.deepEqual(readdirSync(dir).sort(), ["blocked", "note.json"]);
  const err = Object.assign(new Error("https://dummy.invalid/provider-marker signed-marker"), { transaction: "signed-marker" });
  assert.doesNotMatch(safeMessage(err), /marker|https/);
});
