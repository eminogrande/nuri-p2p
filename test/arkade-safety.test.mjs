import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JsonRpcProvider, MaxUint256, ZeroAddress, ZeroHash, keccak256, sha256, toBeHex, toQuantity } from "ethers";
import { swapKey, swapKeyV3, swapValues } from "../src/evm-htlc.mjs";
import {
  V6, USDC, baseBlock, checkCovenantInputs, checkSwap, checkWindows, locked, lockTerms, observationPolicy,
  arkadeFinalityPolicy, observePayout, payoutFromPage, provenLock, readArkadeFinality, readNonce,
  safeMessage, saveNote, swap, units, verifyDeployment,
} from "../src/arkade-safety.mjs";

// Unit tests use an explicit minimum. The CLI suite uses synthetic solver configs.
process.env.NURI_ORDER_MARGIN_SECONDS = "7200";
const proof = JSON.parse(readFileSync("proofs/erc20swap-v6-deploy.json"));
const control = JSON.parse(readFileSync("proofs/arkade-swap-d4352cb6a710.json"));
const { runtime } = JSON.parse(readFileSync("src/abi/erc20swap-v6.json"));
const vector = proof.keyVector.inputs;
const legacy = "0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4";
const key6 = "0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895";
const now = Math.floor(Date.now() / 1000);
const nowMs = now * 1000;
const tip = { number: 78_000_000, timestamp: now, timestampMs: nowMs };
const preimage = "ab".repeat(32);
const note = {
  evmContract: V6, token: USDC, evmAmount: "160000", preimage,
  paymentHash: sha256("0x" + preimage).slice(2), evmClaimAddress: vector.claim, evmRefundAddress: vector.refund,
  evmTimeoutBlock: tip.number + 100_000, refundLocktime: now + 32_200, validUntil: now + 900,
  minConfirmations: 151, minAgeSeconds: 30,
};
const receive = { ...note, pkScript: "5120" + "22".repeat(32), refundLocktime: now + 12000, toAmountSats: 350 };
const { lock } = lockTerms(note, "send", vector.claim);
const key = swapKey(lock, 6);
const word = (n) => toBeHex(n, 32);

function rpc(o = {}) {
  const calls = [];
  return {
    calls,
    getCode: async (account) => account === V6 ? (o.code ?? runtime) : (o.tokenCode ?? "0x01"),
    async send(method, params) {
      if (method === "eth_chainId") return o.chain ?? "0x2105";
      const past = nowMs - (o.age ?? 30) * 1000;
      if (method === "eth_getBlockByNumber") {
        const [tag, full] = params;
        assert.equal(full, false);
        if (tag !== "latest" && o.noBlock) return null;
        const ms = tag === "latest" ? nowMs : past;
        return { number: tag === "latest" ? toQuantity(tip.number) : tag,
          timestamp: toQuantity(Math.floor(ms / 1000)), timestampMs: toQuantity(ms),
          baseFeePerGas: toQuantity(5_000_000), ...o.header };
      }
      assert.equal(method, "eth_call");
      const [{ to, data }, tag] = params;
      assert.ok(!data.includes(preimage));
      if (to === USDC && data === "0x313ce567") return o.decimals ?? word(6);
      if (to === "0x4200000000000000000000000000000000000030") {
        assert.equal(data, "0x5745a677");
        return Number(tag) === tip.number ? o.clock ?? word(nowMs) : o.probeClock ?? word(past);
      }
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

test("nonce checks read raw RPC quantities before ethers can normalize them", async t => {
  const provider = new JsonRpcProvider("https://dummy.invalid", 8453, { staticNetwork: true, cacheTimeout: -1 });
  t.after(() => provider.destroy());
  for (const tag of ["pending", "latest"]) {
    let reply;
    provider.send = async (method, params) => {
      assert.equal(method, "eth_getTransactionCount");
      assert.deepEqual(params, [vector.claim.toLowerCase(), tag]);
      return reply;
    };
    for (const value of [0, 7, 255, Number.MAX_SAFE_INTEGER]) {
      reply = toQuantity(value);
      assert.equal(await readNonce(provider, vector.claim, tag), value);
    }
    for (reply of ["   ", word(0)]) {
      assert.equal(await provider.getTransactionCount(vector.claim, tag), 0);
      await assert.rejects(readNonce(provider, vector.claim, tag), /invalid RPC nonce/);
    }
    for (reply of ["", "0x", "0x00", "0x07", "0x7 ", " 0x7", "0x-1", "0xg", "7", 7, null, {}, ["0x7"],
      "0x20000000000000", word(7)]) {
      await assert.rejects(readNonce(provider, vector.claim, tag), /invalid RPC nonce/);
    }
  }
});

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
    { version: word(262) }, { version: "0x" }, { tokenCode: "0x" }, { tokenCode: "0x0000" }, { decimals: word(18) },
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
    const healthy = rpc({ history: word(0), latest: word(0) });
    assert.equal((await checkSwap(healthy, n, direction, who, min)).key, key);
    assert.ok(healthy.calls.some(c => c.name === "version" && c.tag === toQuantity(tip.number - 150)));
    assert.ok(healthy.calls.some(c => c.name === "swaps" && c.args[0] === key && c.tag === "latest"));
    for (const latest of ["0x", word(1), word(2)]) {
      await assert.rejects(checkSwap(rpc({ history: word(0), latest }), n, direction, who, min), /contract response|lock/);
    }
    for (const bad of [{ pruned: true }, { before: word(0) }, { after: word(1) }, { noBlock: true },
      { probeVersion: word(0) }, { history: "0x" }, { history: word(1) }, { age: 0 }, { age: -3 },
      { age: 29 }, { probeClock: word(nowMs) }, { probeClock: word(0) }]) {
      await assert.rejects(checkSwap(rpc({ history: word(0), ...bad }), n, direction, who, min), /historical/);
    }
  }
  await assert.rejects(checkSwap(rpc(), { ...receive, toAmountSats: 0 }, "receive", vector.refund, { minimum: "1" }));
  await assert.rejects(checkSwap(rpc(), { ...note, evmSwapKey: swapKey(lock, 3) }, "send", vector.claim, { funding: false }), /saved/);
});

test("Base block phase must agree with the seconds header and a tagged BaseTime read", async () => {
  assert.equal((await baseBlock(rpc())).timestampMs, nowMs);
  for (const header of [{ timestampMs: undefined }, { timestampMs: "0x" }, { timestampMs: toQuantity(nowMs + 1) },
    { timestamp: toQuantity(now - 1) }, { number: undefined }]) {
    await assert.rejects(baseBlock(rpc({ header })), /Base/);
  }
  for (const clock of [word(nowMs + 200), "0x", word(0)])
    await assert.rejects(baseBlock(rpc({ clock })));
});

test("Base fee must cover the network floor without overflowing the explicit cap", async t => {
  t.mock.method(Date, "now", () => nowMs);
  const check = baseFeePerGas => checkSwap(rpc({ history: word(0), latest: word(0), header: { baseFeePerGas } }),
    note, "send", vector.claim, { minimum: "1" });
  assert.deepEqual((await check("0x4c4b40")).fees, { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 500_000n });
  for (const bad of [null, undefined, "0x0", "0x1", "0x4c4b3f", "0xz", 5_000_000, toQuantity(MaxUint256)])
    await assert.rejects(check(bad), /Base fee/);
});

test("order margin includes equality, conservative fractions, both clocks and remaining claim time", () => {
  const check = (n, d, override, margin = "7200") => checkWindows({ ...n, ...override }, d, tip, nowMs, true, margin);
  check(note, "send", {});
  check(receive, "receive", { refundLocktime: now + 12800 });
  assert.throws(() => check(note, "send", { evmTimeoutBlock: note.evmTimeoutBlock + 1 }), /margin/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 12800,
    evmTimeoutBlock: note.evmTimeoutBlock - 1 }), /margin/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 12800, evmTimeoutBlock: note.evmTimeoutBlock - 5 }), /margin/);
  assert.throws(() => check(note, "send", { refundLocktime: now + 24999 }), /margin/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 20001 }), /margin/);
  assert.throws(() => check(note, "send", {}, "7201"), /margin/);
  for (const bad of ["0", "-1", "", "7.5"]) assert.throws(() => check(note, "send", {}, bad));
  assert.throws(() => check(note, "send", { evmTimeoutBlock: tip.number + 8999 }), /claim window/);
  assert.throws(() => check(receive, "receive", { refundLocktime: now + 1799 }), /claim window/);
  assert.throws(() => check(note, "send", { evmTimeoutBlock: tip.number }), /expired/);
  for (const timestamp of [undefined, now - 6, now + 1])
    assert.throws(() => checkWindows(note, "send", { ...tip, timestamp }, nowMs, true), /tip/);
});

test("recorded Base lock headers pass at exactly the solver margin, never a full second over", () => {
  for (const [direction, number, timestampMs, evmTimeoutBlock, refundLocktime, gapMs] of [
    ["send", 77234677, 1798637311000, 79655386, 1799249689, 7200750],
    ["send", 77311447, 1798652665000, 79732165, 1799265045, 7200500], // last block before lock
    ["send", 77311448, 1798652665200, 79732165, 1799265045, 7200550],
    ["receive", 77349235, 1798660222600, 77449227, 1798673021, 7200000],
  ]) {
    const baseMs = timestampMs + (evmTimeoutBlock - number) * (direction === "send" ? 250 : 200);
    assert.equal(Math.abs(refundLocktime * 1000 - baseMs), gapMs);
    const timestamp = Math.floor(timestampMs / 1000);
    const terms = { ...note, evmTimeoutBlock, refundLocktime, validUntil: timestamp + 900 };
    const check = (change, margin = "7200", funding = true) =>
      checkWindows({ ...terms, ...change }, direction, { number, timestamp, timestampMs }, timestampMs, funding, margin);
    check({});
    check({}, "7200", false);
    assert.throws(() => check({}, "7201"), /margin/);
    assert.throws(() => check({ refundLocktime: refundLocktime + (direction === "send" ? -1 : 1) }), /margin/);
    assert.throws(() => check({ refundLocktime: direction === "send" ? timestamp + 1 : timestamp + 30000 }), /margin/);
    assert.throws(() => check({ refundLocktime: timestamp }), /expired/);
    assert.throws(() => check({ evmTimeoutBlock: number }), /expired/);
  }
});

test("send defaults cover lag and rounding at funding and disclosure without discounting an explicit floor", t => {
  const original = process.env;
  process.env = { SOLVER_CONFIG: "solver/base.example.json" };
  t.after(() => { process.env = original; });
  for (const [number, ms, evmTimeoutBlock, refundLocktime, gap] of [
    [77234677, 1798637311000, 79655386, 1799249689, 7200750],
    [77311437, 1798652663000, 79732165, 1799265045, 7200000], // second send, before lock
  ]) {
    const terms = { ...note, evmTimeoutBlock, refundLocktime, validUntil: ms / 1000 + 900 };
    for (const elapsed of [0, 30_000]) {
      for (const lag of [0, 400, 1200, 3000, 5000]) {
        const time = ms + elapsed;
        const timestampMs = time - lag;
        const header = { number: number + (elapsed - lag) / 200, timestampMs, timestamp: Math.floor(timestampMs / 1000) };
        const separation = refundLocktime * 1000 - time - (evmTimeoutBlock - header.number) * 250;
        assert.equal(separation, gap + elapsed / 4 - lag * 1.25);
        checkWindows(terms, "send", header, time, !elapsed);
        checkWindows({ ...terms, refundLocktime: refundLocktime - 1 }, "send", header, time, !elapsed);
        if (separation < 7200000)
          assert.throws(() => checkWindows(terms, "send", header, time, !elapsed, "7200"), /margin/);
        if (lag === 5000)
          assert.throws(() => checkWindows(terms, "send", header, time + 1, !elapsed), /tip/);
      }
    }
  }
  const edge = { ...note, refundLocktime: now + 32192 };
  for (const funding of [true, false]) {
    checkWindows(edge, "send", tip, nowMs, funding);
    assert.throws(() => checkWindows(edge, "send", tip, nowMs + 1, funding), /margin/);
  }
});

test("adjacent real Base phases give the same 7199.2 s margin before and after the receive lock", () => {
  const terms = { ...receive, evmTimeoutBlock: 77449228, refundLocktime: 1798673022, validUntil: 1798661122 };
  for (const [number, timestampMs] of [[77349232, 1798660222000], [77349233, 1798660222200],
    [77349234, 1798660222400], [77349235, 1798660222600], [77349257, 1798660227000], [77349258, 1798660227200]]) {
    const header = { number, timestampMs, timestamp: Math.floor(timestampMs / 1000) };
    const time = (header.timestamp + 1) * 1000;
    for (const funding of [true, false]) {
      checkWindows(terms, "receive", header, time, funding, "7199");
      assert.throws(() => checkWindows(terms, "receive", header, time, funding, "7200"), /margin/);
      assert.throws(() => checkWindows({ ...terms, refundLocktime: 1798673023 },
        "receive", header, time, funding), /margin/);
    }
    assert.throws(() => checkWindows(terms, "receive", { ...header, timestampMs: undefined }, time, true), /tip/);
  }
});

test("five seconds of accepted tip lag cannot create a margin or a claim window", () => {
  const stale = { ...tip, timestamp: now - 5, timestampMs: nowMs - 5000 };
  const advanced = { ...tip, number: tip.number + 25 };
  const tightReceive = { ...receive, refundLocktime: now + 12800 };
  const tightSend = { ...note, evmTimeoutBlock: tip.number + 9000 };
  checkWindows(tightReceive, "receive", tip, nowMs, true);
  checkWindows(tightSend, "send", tip, nowMs, false);
  for (const header of [stale, advanced]) {
    assert.throws(() => checkWindows(tightReceive, "receive", header, nowMs, true), /margin/);
    assert.throws(() => checkWindows(tightSend, "send", header, nowMs, false), /claim window/);
  }
  checkWindows({ ...tightSend, evmTimeoutBlock: tip.number + 9025 }, "send", stale, nowMs, false);
  assert.throws(() => checkWindows({ ...note, refundLocktime: now + 32199 }, "send", stale, nowMs, true), /margin/);
});

test("budget both sequential receive observations against polling, validity and claim time", () => {
  const check = changes => checkWindows({ ...receive, ...changes }, "receive", tip, nowMs, true);
  const slow = { minConfirmations: 2501, minAgeSeconds: 500 };
  assert.throws(() => check(slow), /polling/);
  assert.throws(() => check({ ...slow, validUntil: now + 5000 }), /polling/);
  const medium = { minConfirmations: 901, minAgeSeconds: 180 };
  assert.throws(() => check({ ...medium, refundLocktime: now + 2085 }), /claim window/);
  assert.throws(() => check({ ...medium, validUntil: now + 570 }), /quote/);
  check({ ...medium, validUntil: now + 572, refundLocktime: now + 2371 });
  checkWindows({ ...note, ...slow }, "send", tip, nowMs, true);
  assert.throws(() => checkWindows({ ...note, minConfirmations: 4801, validUntil: now + 5000 },
    "send", tip, nowMs, true), /polling/);
});

test("receive reserves 196 s plus drift before funding, price expiry does not block safe disclosure", () => {
  const n = { ...receive, validUntil: now + 197 };
  assert.throws(() => checkWindows(n, "receive", tip, nowMs, true), /quote expires/);
  assert.throws(() => checkWindows(n, "receive", tip, nowMs + 1000, true), /quote expires/);
  checkWindows({ ...n, validUntil: now + 198 }, "receive", tip, nowMs, true);
  const tight = { ...receive, refundLocktime: now + 1996 };
  assert.throws(() => checkWindows(tight, "receive", tip, nowMs, true, "18003"), /claim window/);
  const stable = { ...tight, refundLocktime: now + 1997 };
  checkWindows(stable, "receive", tip, nowMs, true, "18003");
  for (const delta of [196000, 196200, 197000]) {
    const header = { number: tip.number + delta / 200, timestamp: now + Math.floor(delta / 1000), timestampMs: nowMs + delta };
    checkWindows(stable, "receive", header, nowMs + delta, false, "18003");
    checkWindows(n, "receive", header, nowMs + delta, false);
  }
  assert.throws(() => checkWindows({ ...n, refundLocktime: now + 1799 }, "receive", tip, nowMs, false), /claim window/);
  assert.throws(() => checkWindows({ ...note, validUntil: now + 1 }, "send", tip, nowMs, true));
  for (const bad of [{ minConfirmations: 3 }, { minAgeSeconds: -1 }, { minConfirmations: undefined }, { minAgeSeconds: 0.1 }])
    assert.throws(() => observationPolicy({ ...note, ...bad }));
  assert.deepEqual(observationPolicy({ minConfirmations: 3, minAgeSeconds: 0 }), { depth: 151, age: 30 });
});

test("depth and age require both historical and current state, including on resume", async () => {
  const p = rpc();
  assert.equal(await provenLock(p, key, tip, note), true);
  assert.deepEqual(p.calls.filter(c => c.name === "swaps" && c.args[0] === key).map(c => c.tag), [toQuantity(tip.number - 150), "latest"]);
  for (const change of [{ history: word(0) }, { latest: word(0) }])
    assert.equal(await provenLock(rpc(change), key, tip, note), false);
  for (const change of [{ pruned: true }, { noBlock: true }, { history: "0x" }, { latest: word(2) },
    { age: 29 }, { before: word(0) }, { probeClock: word(nowMs) }])
    await assert.rejects(provenLock(rpc(change), key, tip, note));
  const stronger = { ...note, minConfirmations: 201, minAgeSeconds: 40 };
  await assert.rejects(provenLock(rpc({ age: 39 }), key, tip, stronger), /historical/);
  const q = rpc({ age: 40 });
  assert.equal(await provenLock(q, key, tip, stronger), true);
  assert.equal(q.calls.find(c => c.name === "swaps" && c.args[0] === key).tag, toQuantity(tip.number - 200));
});

const payout = {
  outpoint: { txid: "cc".repeat(32), vout: 7 }, amount: "350", createdAt: String(now),
  expiresAt: String(now + 999), script: receive.pkScript, isSpent: false, isSwept: false,
  isUnrolled: false, spentBy: "", isPreconfirmed: true, depth: 7, commitmentTxids: ["aa".repeat(32)],
};
const page = { current: 1, total: 1, next: 1 };
const empty = { current: 1, total: 0, next: 0 };
const response = (...vtxos) => ({ page: vtxos.length ? page : empty, vtxos });

test("raw indexer pages must prove a complete empty result or one canonical unspent output", () => {
  const checked = reply => payoutFromPage(reply, receive);
  assert.equal(checked(response()), null);
  assert.equal(checked({ page: { ...empty, current: 0 }, vtxos: [] }), null);
  assert.deepEqual(checked(response(payout)), { ...payout.outpoint, value: 350,
    createdAt: new Date(nowMs), expiresAt: now + 999, isPreconfirmed: true,
    arkadeChainDepth: 7, commitmentTxids: payout.commitmentTxids });
  for (const meta of [undefined, {}, { ...page, next: 0 }, { ...page, next: 2 }, { ...page, current: 2 },
    { ...page, total: 2 }, { ...page, total: 2, next: 0 }, { ...page, total: 2, next: 2 }, { ...page, total: "1" }]) {
    for (const vtxos of [[], [payout]]) assert.throws(() => checked({ page: meta, vtxos }), /page/);
  }
  assert.throws(() => checked({ page }), /page/);
  assert.throws(() => checked({ page, vtxos: [] }), /page/);
  assert.throws(() => checked({ page: empty, vtxos: [payout] }), /page/);
  assert.throws(() => checked(response(payout, payout)), /unusable/);
  const ref = "aa".repeat(32);
  for (const change of [
    ...["349.99999999999999", "350.0", "0350", "0", "-1", "3.5e2", "349", "350 ", 350, undefined]
      .map(amount => ({ amount })),
    ...[{ txid: "0".repeat(64) }, { txid: [ref] }, { txid: "zz".repeat(32) }, { vout: 2 ** 32 },
      { vout: -1 }, { vout: 1.5 }, { vout: "7" }].map(o => ({ outpoint: { ...payout.outpoint, ...o } })),
    { outpoint: undefined }, { script: undefined }, { script: "5120" + ref }, { isSpent: true }, { isSpent: undefined },
    { isSwept: true }, { isSwept: undefined }, { isUnrolled: true }, { isUnrolled: undefined }, { spentBy: ref },
    { settledBy: ref }, { arkTxid: ref }, { arkTxId: ref }, { assets: {} }, { assets: [{}] },
    { createdAt: undefined }, { createdAt: "" }, { expiresAt: null }, { commitmentTxids: undefined },
    { commitmentTxids: [] }, { isPreconfirmed: undefined }, { isPreconfirmed: "false" }, { isPreconfirmed: false },
    { depth: undefined }, { depth: "7" }, { depth: 0 }, { depth: -1 }, { depth: 2 ** 32 },
    { depth: 0, isPreconfirmed: false, commitmentTxids: [ref, ref] },
  ]) assert.throws(() => checked(response({ ...payout, ...change })), /unusable/);
});

test("receive requires the same exact spendable outpoint across the whole observation window", () => {
  const first = observePayout(response(payout), receive, tip);
  assert.equal(first.ready, false);
  const next = { number: tip.number + 150, timestamp: now + 30, timestampMs: nowMs + 30000 };
  const again = (change = {}, header = next) => observePayout(response({ ...payout, ...change }), receive, header, first);
  assert.ok(again().ready);
  assert.ok(!again({}, { ...next, number: tip.number + 149 }).ready);
  assert.ok(!again({}, { ...next, timestamp: now + 29, timestampMs: nowMs + 29000 }).ready);
  assert.ok(!again({ outpoint: { ...payout.outpoint, vout: 8 } }).ready);
  assert.ok(!again({ outpoint: { ...payout.outpoint, txid: "dd".repeat(32) } }).ready);
  assert.ok(!again({ commitmentTxids: ["bb".repeat(32)] }).ready);
  assert.ok(!again({ depth: 0, isPreconfirmed: false }).ready);
  const recent = response({ ...payout, createdAt: String(now + 1) });
  assert.ok(!observePayout(recent, receive, next, observePayout(recent, receive, tip)).ready);
  const old = response({ ...payout, createdAt: String(now - 100) });
  assert.ok(!observePayout(old, receive, { ...next, timestampMs: nowMs + 29000 }, observePayout(old, receive, tip)).ready);
  assert.equal(observePayout(response(), receive, next, first), null);
  assert.throws(() => again({ expiresAt: String(now + 60) }), /expiry/);
  assert.throws(() => again({ arkTxid: "ff".repeat(32) }), /unusable/);
});

test("the Arkade Bitcoin minimum must be explicit, positive and cannot be overridden by a waiver", () => {
  const waiver = { NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE: "1" };
  const minimum = n => ({ NURI_MIN_ARKADE_BTC_CONFIRMATIONS: n });
  assert.throws(() => arkadeFinalityPolicy({}), /waive Bitcoin settlement/);
  for (const n of ["", "0", "01", " 1", "1.0", "1e2", "-1", "9007199254740992"])
    assert.throws(() => arkadeFinalityPolicy(minimum(n)), /invalid NURI_MIN/);
  assert.throws(() => arkadeFinalityPolicy({ ...waiver, ...minimum("2") }), /either/);
  assert.deepEqual(arkadeFinalityPolicy(minimum("3")), { minBitcoinConfirmations: 3, allowPreconfirmed: false });
  assert.equal(arkadeFinalityPolicy(waiver).allowPreconfirmed, true);
});

test("replay the hosted batch leaf and reject partial, unrelated, offchain or noncanonical evidence", async t => {
  const { responses, batchLeafControl: control } = JSON.parse(readFileSync("proofs/arkade-finality-de675ba3f6c8.json"));
  const leaf = responses.find(r => r.body.vtxos?.[0]?.outpoint.txid === control.txid).body.vtxos[0];
  // Both historical rows are spent. Replay only the settlement lookup here.
  const output = { ...leaf.outpoint, expiresAt: Number(leaf.expiresAt), commitmentTxids: leaf.commitmentTxids,
    isPreconfirmed: leaf.isPreconfirmed, arkadeChainDepth: leaf.depth };
  const wallet = { indexerProvider: { serverUrl: "https://arkade.computer" },
    onchainProvider: { baseUrl: "https://mempool.arkade.sh/api" } };
  const policy = arkadeFinalityPolicy({ NURI_MIN_ARKADE_BTC_CONFIRMATIONS: "1" });
  const read = () => readArkadeFinality(output, policy, wallet);
  const recorded = new Map(responses.map(r => [r.url, r.body]));
  const branch = responses.find(r => r.url.endsWith("/chain"));
  const status = responses.find(r => r.url.endsWith(control.commitmentTxid + "/status"));
  let override;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.redirect, "error");
    assert.equal(opts.cache, "no-store");
    if (override?.url === url.href) return override.response;
    const body = recorded.get(url.href);
    assert.ok(body);
    return typeof body === "string" ? new Response(body) : Response.json(body);
  });
  assert.deepEqual(await read(), control);
  for (const mutate of [
    b => { b.nextPageToken = "more"; }, b => { b.chain[0].txid = "bb".repeat(32); },
    b => { b.chain[1].txid = "bb".repeat(32); }, b => { b.chain[0].spends = []; },
    b => { b.chain[0].type = "INDEXER_CHAINED_TX_TYPE_ARK"; }, b => { b.chain.pop(); },
  ]) {
    const copy = structuredClone(branch.body);
    mutate(copy);
    override = { url: branch.url, response: Response.json(copy) };
    await assert.rejects(read, /batch branch/);
  }
  for (const response of [
    Response.json(status.body, { status: 206 }), Response.json(status.body, { headers: { "content-range": "bytes 0-5/10" } }),
    Response.json({ confirmed: true }), Response.json({ ...status.body, confirmed: "true" }),
    Response.json({ ...status.body, block_hash: "aa".repeat(32) }),
    new Response(JSON.stringify(status.body).replace(String(control.blockHeight), "982310.99999999999")),
  ]) {
    override = { url: status.url, response };
    await assert.rejects(read, /incomplete|commitment|integer/);
  }
  for (const tip of ["0", "982310", "982532.0", '"982532"', "4294967296", "9007199254740992"]) {
    override = { url: "https://mempool.arkade.sh/api/blocks/tip/height", response: new Response(tip) };
    await assert.rejects(read, /inconsistent|integer/);
  }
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
