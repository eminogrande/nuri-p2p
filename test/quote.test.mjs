// The maker picks a taker. A quote is the taker's signed answer, and the maker
// only locks BTC after checking it. Each check below loses money if removed.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { SCHEMA_VERSION } from "../src/board.mjs";
import { CHAINS } from "../src/settle.mjs";
import {
  QUOTE_KIND, buildQuote, verifyQuote, toQuoteNote, fromQuoteNote,
} from "../src/quote.mjs";
import { OFFER_KIND } from "../src/constants.mjs";

const taker = new ethers.Wallet("0x" + "33".repeat(32));
const stranger = new ethers.Wallet("0x" + "44".repeat(32));
const NOW = 1_800_000_000;
const BTC_TIP = 967000;
const BASE_TIP = 51_000_000;
const HEIGHTS = { [CHAINS.bitcoin]: BTC_TIP, [CHAINS.base]: BASE_TIP };

// maker gives BTC (~8h deadline), wants USDC on Base (~3h deadline).
const intent = () => ({
  v: SCHEMA_VERSION, settle: "htlc-v1", by: "0x" + "11".repeat(20), id: "0x" + "aa".repeat(32),
  give: { chain: CHAINS.bitcoin, asset: "btc", amount: "100000" },
  want: { chain: CHAINS.base, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "100000000" },
  expiry: NOW + 86400,
  terms: { hash: "a".repeat(64), makerRefundAt: BTC_TIP + 48, takerRefundAt: BASE_TIP + 5400 },
  proof: "0x00",
});

const terms = () => ({
  hash: "a".repeat(64),
  btcClaimPubkey: "0x" + "02" + "bb".repeat(32),
  evmRefundAddress: taker.address,
  evmTimeoutBlock: BASE_TIP + 5400,
  takerRefundAt: BASE_TIP + 5400,
  validUntil: NOW + 3600,
});

const opts = { now: NOW + 1, heights: HEIGHTS };
const build = (i = intent(), t = terms(), s = taker) => buildQuote(i, t, s);
const check = (q, i = intent(), o = opts) => verifyQuote(q, i, o);
// Mutate the terms BEFORE signing so the signature stays valid and the guard
// under test is the one that refuses.
const refuseTerms = async (mutate, reason, i = intent(), o = opts) => {
  const t = terms();
  mutate(t);
  const q = await build(i, t);
  const r = check(q, i, o);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.reason, reason);
};
const refuse = async (mutate, reason, i = intent(), o = opts) => {
  const q = await build();
  mutate(q);
  const r = check(q, i, o);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.reason, reason);
};

test("a good quote verifies", async () => {
  const q = await build();
  assert.equal(q.k, "quote");
  assert.equal(q.for, intent().id);
  assert.equal(q.by, taker.address);
  const r = check(q);
  assert.ok(r.ok, r.reason);
  assert.equal(r.quote, q);
});

test("quote kind is derived from the intent kind, not a magic number", () => {
  assert.equal(QUOTE_KIND, OFFER_KIND + 1);
});

test("a quote for another intent is refused", () =>
  refuse((q) => { q.for = "0x" + "ff".repeat(32); }, "wrong_intent"));

test("a quote with a different hash is refused", () =>
  refuse((q) => { q.terms.hash = "b".repeat(64); }, "hash_disagrees_with_intent"));

test("a quote that lies about the deal is refused", async () => {
  await refuse((q) => { q.want.amount = "1"; }, "summary_disagrees_with_intent");
  await refuse((q) => { q.give.amount = "1"; }, "summary_disagrees_with_intent");
});

test("a quote signed by anyone but its claimer is refused", () =>
  refuse((q) => { q.by = stranger.address; }, "bad_proof"));

test("a tampered proof is refused", () =>
  refuse((q) => { q.proof = q.proof.slice(0, -4) + (q.proof.endsWith("1") ? "2" : "1") + "ab"; }, "bad_proof"));

test("a garbage proof is refused, not thrown", () =>
  refuse((q) => { q.proof = "0xdeadbeef"; }, "bad_proof"));

test("an expired quote is refused", () =>
  refuseTerms((t) => { t.validUntil = NOW; }, "expired"));

test("an unknown version is refused", () =>
  refuse((q) => { q.v = "nuri-p2p/1"; }, "unknown_version"));

// Guard-removal check: comment out the evm_timeout_mismatch check in
// src/quote.mjs and this test goes red — the EVM lock's timeout and the
// quote's refund deadline must name the same block.
test("evmTimeoutBlock must name the same height as takerRefundAt", () =>
  refuseTerms((t) => { t.evmTimeoutBlock = t.takerRefundAt + 1; }, "evm_timeout_mismatch"));

test("an unsafe takerRefundAt is refused", () =>
  refuseTerms((t) => {
    t.takerRefundAt = BASE_TIP + 500000; // ~11 days: later than the maker's deadline
    t.evmTimeoutBlock = t.takerRefundAt;
  }, "unsafe_timelocks"));

test("a past deadline is refused", () =>
  refuseTerms((t) => {
    t.takerRefundAt = BASE_TIP - 1;
    t.evmTimeoutBlock = t.takerRefundAt;
  }, "unsafe_timelocks"));

test("without chain heights a quote is refused, not guessed at", async () => {
  const q = await build();
  assert.equal(check(q, intent(), { now: NOW + 1 }).reason, "unsafe_timelocks");
});

test("hostile input is refused, never thrown", async () => {
  const q = await build();
  for (const bad of [null, undefined, {}, { v: SCHEMA_VERSION }, { ...q, terms: null }, { ...q, terms: "x" }]) {
    const r = verifyQuote(bad, intent(), opts);
    assert.equal(r.ok, false);
    assert.ok(r.reason);
  }
  for (const note of [null, {}, { kind: QUOTE_KIND, content: "nope" }, { kind: OFFER_KIND, content: "{}" }]) {
    const r = fromQuoteNote(note, { intent: intent(), ...opts });
    assert.equal(r.ok, false);
    assert.ok(r.reason);
  }
});

test("note round trip keeps a quote verifiable", async () => {
  const q = await build();
  const note = toQuoteNote(q);
  assert.equal(note.kind, QUOTE_KIND);
  assert.deepEqual(note.tags, [["k", "quote"], ["e", intent().id], ["m", "htlc-v1"]]);
  const r = fromQuoteNote(note, { intent: intent(), ...opts });
  assert.ok(r.ok, r.reason);
  assert.equal(r.quote.by, taker.address);
});

test("a note tagged to another intent is refused", async () => {
  const note = toQuoteNote(await build());
  note.tags = note.tags.map((t) => (t[0] === "e" ? ["e", "0x" + "ff".repeat(32)] : t));
  assert.equal(fromQuoteNote(note, { intent: intent(), ...opts }).reason, "wrong_intent");
});

test("a quote cannot disable the gap by carrying its own minGapSeconds", async () => {
  const i = intent();
  i.terms = { ...i.terms, makerRefundAt: BTC_TIP + 7 }; // ~70 min on Bitcoin
  const t = terms();
  t.takerRefundAt = BASE_TIP + 1790; // ~60 min on Base: gap under MIN_GAP_SECONDS
  t.evmTimeoutBlock = t.takerRefundAt;
  t.minGapSeconds = 0;
  assert.equal(check(await build(i, t), i).reason, "unsafe_timelocks");
});
