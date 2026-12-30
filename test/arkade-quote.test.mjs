// The solver's quote is the last thing we see before funding its covenant:
// every row of the mutation table is a quote that would move money on terms we
// did not ask for. One refused case per checked field, one distinct reason each.
import test from "node:test";
import assert from "node:assert/strict";
import { verifyArkadeRfqQuote } from "../src/arkade-quote.mjs";

const NOW = 1_800_000_000;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const V6 = "0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B";

const expected = () => ({
  pair: `arkade:BTC->ethereum:${USDC}`,
  rfqId: "ab".repeat(32),
  amountSats: 500,
  paymentHash: "cd".repeat(32),
  chainId: 8453,
  evmContract: V6,
});

// Shape and values of the quote the pinned solver answered on mainnet.
const quote = () => ({
  type: "rfq_quote",
  rfq_id: "ab".repeat(32),
  pair: `arkade:BTC->ethereum:${USDC}`,
  from_amount: "500",
  to_amount: "160000",
  refund_locktime: NOW + 86400,
  valid_until: NOW + 600,
  solver_pubkey: "02" + "ee".repeat(32),
  profile: {
    payment_hash: "cd".repeat(32),
    evm_chain_id: 8453,
    evm_contract_address: V6.slice(2), // the pinned solver omits the 0x prefix
    evm_timeout_block: 40_000_000,
    evm_refund_address: "0x" + "11".repeat(20),
    receiver_pk_script: "5120" + "22".repeat(32),
    lockup_address: "tark1qexample",
  },
});

const check = (q, e = expected(), now = NOW) => verifyArkadeRfqQuote(q, e, { now });

test("a good quote verifies, with or without the 0x prefix on the contract", () => {
  assert.deepEqual(check(quote()), { ok: true });
  const q = quote();
  q.profile.evm_contract_address = V6.toLowerCase();
  assert.deepEqual(check(q), { ok: true });
  const e = expected();
  e.evmContract = V6.toLowerCase();
  assert.deepEqual(check(quote(), e), { ok: true });
});

// field -> [mutate the good quote, expected reason]. Each row mutates exactly
// one field, so the reason names the field that was refused.
const MUTATIONS = [
  ["rfq_id", (q) => { q.rfq_id = "ff".repeat(32); }, "rfq_id"],
  ["pair", (q) => { q.pair = `arkade:BTC->ethereum:${"0x" + "00".repeat(20)}`; }, "pair"],
  ["from_amount", (q) => { q.from_amount = "501"; }, "from_amount"],
  ["to_amount", (q) => { q.to_amount = "0"; }, "to_amount"],
  ["payment_hash", (q) => { q.profile.payment_hash = "ff".repeat(32); }, "payment_hash"],
  ["chainId", (q) => { q.profile.evm_chain_id = 1; }, "chain_id"],
  ["contract", (q) => { q.profile.evm_contract_address = "00".repeat(20); }, "contract"],
  ["evm_timeout_block", (q) => { q.profile.evm_timeout_block = NOW + 86400; }, "evm_timeout_block"], // a timestamp, not a height
  ["refund_locktime", (q) => { q.refund_locktime = NOW; }, "refund_locktime"],
  ["valid_until", (q) => { q.valid_until = NOW - 1; }, "valid_until"],
];

for (const [field, mutate, reason] of MUTATIONS) {
  test(`mutation table: a quote with a wrong ${field} is refused as ${reason}`, () => {
    const q = quote();
    mutate(q);
    assert.deepEqual(check(q), { ok: false, reason });
  });
}

test("the mutation table covers ten fields with ten distinct reasons", () => {
  assert.equal(MUTATIONS.length, 10);
  assert.equal(new Set(MUTATIONS.map(([, , reason]) => reason)).size, 10);
  assert.equal(new Set(MUTATIONS.map(([field]) => field)).size, 10);
});

test("a payload that is not our rfq_quote is refused as rfq_id", () => {
  const q = quote();
  q.type = "rfq_offer";
  assert.deepEqual(check(q), { ok: false, reason: "rfq_id" });
});

test("a to_amount that is not a positive integer is refused, not coerced", () => {
  for (const to_amount of ["-1", "1.5", "1e6", " 160000", "", "abc", null, undefined]) {
    const q = quote();
    q.to_amount = to_amount;
    assert.deepEqual(check(q), { ok: false, reason: "to_amount" }, String(to_amount));
  }
});

test("a timeout outside block-height range is refused", () => {
  for (const evm_timeout_block of [0, -1, 100_000_000, 40_000_000.5, "40000000", null]) {
    const q = quote();
    q.profile.evm_timeout_block = evm_timeout_block;
    assert.deepEqual(check(q), { ok: false, reason: "evm_timeout_block" }, String(evm_timeout_block));
  }
});

test("a numeric to_amount passes, exactly as the inline HTTP check did", () => {
  // The old inline check coerced with /regex/.test, so a JSON number passed;
  // this documents that the shared verifier is not stricter than it was.
  const q = quote();
  q.to_amount = 160000;
  assert.deepEqual(check(q), { ok: true });
});

test("a locktime at or before now is refused; now is injectable", () => {
  const q = quote();
  q.refund_locktime = NOW;
  assert.deepEqual(check(q), { ok: false, reason: "refund_locktime" });
  q.refund_locktime = NOW + 1;
  assert.deepEqual(check(q), { ok: true });
  q.valid_until = NOW + 1;
  assert.deepEqual(check(q, expected(), NOW + 1), { ok: false, reason: "refund_locktime" });
  q.refund_locktime = NOW + 2;
  assert.deepEqual(check(q, expected(), NOW + 1), { ok: false, reason: "valid_until" });
  assert.deepEqual(check(q, expected(), NOW), { ok: true });
});

test("hostile input is refused with a reason, never thrown", () => {
  for (const bad of [null, undefined, {}, "x", 42, { profile: null }, { ...quote(), profile: "x" }]) {
    const r = check(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.reason);
  }
  const throwing = new Proxy(quote(), { get() { throw new Error("hostile getter"); } });
  assert.deepEqual(check(throwing), { ok: false, reason: "malformed_quote" });
  const hostileExpected = new Proxy(expected(), { get() { throw new Error("hostile getter"); } });
  assert.deepEqual(check(quote(), hostileExpected), { ok: false, reason: "malformed_quote" });
  for (const e of [null, undefined, {}, { ...expected(), pair: "arkade:BTC->ethereum:" + "0x" + "00".repeat(20) }]) {
    const r = verifyArkadeRfqQuote(quote(), e, { now: NOW });
    assert.equal(r.ok, false);
    assert.ok(r.reason);
  }
});
