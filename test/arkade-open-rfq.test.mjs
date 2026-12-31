// N5 fixture: a captured rfq_bid -> a directed rfq_request addressed to that
// bid's solver carrying a fresh rfq_id and the bid's terms -> the returned
// rfq_quote is verified against the bid through exactly the shared N3
// verifier, plus the not-worse-than-the-bid binding. Purity is proven by the
// deepFreeze of every input.
import test from "node:test";
import assert from "node:assert/strict";
import { selectAndClose, quoteMatchesBid, relayUrl, pairs, cardCovers, BTC, BASE_USDC } from "../src/arkade-open-rfq.mjs";
import { verifyArkadeRfqQuote } from "../src/arkade-quote.mjs";

const NOW = 1_800_000_000;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const V6 = "0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B";
const SOLVER = "ab".repeat(32);

// A captured open-RFQ bid (§4.6 Phase 2). The pair is in the open flow's
// CAIP-19 spelling; the directed close maps it to the SDK's short form.
const bid = () => ({
  v: 1,
  type: "rfq_bid",
  open_id: "01".repeat(32),
  pair: `arkade:bitcoin/slip44:0->eip155:8453/erc20:${USDC.toLowerCase()}`,
  amount_side: "from",
  from_amount: "500",
  to_amount: "242655",
  valid_until: NOW + 30,
  card: { version: 1, discovery_pubkey: SOLVER },
});

// The inputs the client generates and controls — never taken from the quote.
const close = () => ({
  rfqId: "9f".repeat(32), // fresh, distinct from open_id
  tokenAddress: USDC,
  paymentHash: "cd".repeat(32),
  evmClaimAddress: "0x" + "11".repeat(20),
  refundAddress: "tark1qclientrefund",
  senderPubkey: "ee".repeat(32),
  solverPubkey: SOLVER,
  chainId: 8453,
  evmContract: V6,
  now: NOW,
});

// The quote a solver returns for that directed request; good by construction.
const quote = (c = close()) => ({
  type: "rfq_quote",
  rfq_id: c.rfqId,
  pair: `arkade:BTC->ethereum:${USDC.toLowerCase()}`,
  from_amount: 500,
  to_amount: "242655", // meets the bid exactly
  refund_locktime: NOW + 86400,
  valid_until: NOW + 600,
  solver_pubkey: SOLVER,
  profile: {
    payment_hash: c.paymentHash,
    evm_chain_id: 8453,
    evm_contract_address: V6.slice(2), // the pinned solver omits 0x
    evm_timeout_block: 40_000_000,
    evm_refund_address: "0x" + "22".repeat(20),
    receiver_pk_script: "5120" + "33".repeat(32),
    lockup_address: "tark1qlockup",
  },
});

test("a captured bid produces a directed rfq_request to its solver, with a fresh rfq_id and the bid's terms", () => {
  const r = selectAndClose(bid(), close());
  assert.equal(r.ok, true);
  assert.equal(r.solverPubkey, SOLVER); // addressed to the bid's solver
  const req = r.request;
  assert.equal(req.type, "rfq_request");
  assert.equal(req.v, 1);
  assert.equal(req.rfq_id, close().rfqId);
  assert.notEqual(req.rfq_id, bid().open_id); // fresh id, not the open correlation id
  assert.equal(req.pair, `arkade:BTC->ethereum:${USDC.toLowerCase()}`); // SDK evmSendRequest short pair
  assert.equal(req.amount_side, "from");
  assert.equal(req.amount, Number(bid().from_amount)); // the bid's amount is invoked
  assert.equal(req.profile.payment_hash, close().paymentHash);
  assert.equal(req.profile.evm_claim_address, close().evmClaimAddress);
  assert.equal(req.profile.refund_address, close().refundAddress);
  assert.equal(req.profile.client_refund_pubkey, close().senderPubkey);
});

test("the returned quote passes exactly the shared N3 verifier plus the bid binding", () => {
  const c = close();
  const q = quote(c);
  // Independently, N3 passes for the expected terms derived from bid+close.
  assert.deepEqual(
    verifyArkadeRfqQuote(q, {
      pair: req0(c).pair, rfqId: c.rfqId, amountSats: 500,
      paymentHash: c.paymentHash, chainId: 8453, evmContract: V6,
    }, { now: NOW }),
    { ok: true },
  );
  assert.deepEqual(quoteMatchesBid(q, bid(), c), { ok: true });
});

function req0(c) { const r = selectAndClose(bid(), c); assert.equal(r.ok, true); return r.request; }

test("selectAndClose is pure: no clock, no IO, inputs untouched", () => {
  const b = bid();
  const c = close();
  const bCopy = structuredClone(b);
  const cCopy = structuredClone(c);
  deepFreeze(b);
  deepFreeze(c); // would throw on any mutation in strict mode
  const r1 = selectAndClose(b, c);
  const r2 = selectAndClose(b, c);
  assert.deepEqual(r1, r2); // deterministic: no random id, no wall clock
  assert.deepEqual(b, bCopy);
  assert.deepEqual(c, cCopy);
});

test("a better quote passes, a worse to_amount is refused, as is a wrong rfq_id or from_amount", () => {
  const c = close();
  const better = quote(c);
  better.to_amount = "300000";
  assert.deepEqual(quoteMatchesBid(better, bid(), c), { ok: true });

  const worse = quote(c);
  worse.to_amount = "242654"; // one unit below the bid
  assert.deepEqual(quoteMatchesBid(worse, bid(), c), { ok: false, reason: "worse_than_bid" });

  const wrongId = quote(c);
  wrongId.rfq_id = "ff".repeat(32);
  assert.deepEqual(quoteMatchesBid(wrongId, bid(), c), { ok: false, reason: "rfq_id" });

  const wrongFrom = quote(c);
  wrongFrom.from_amount = "501";
  assert.deepEqual(quoteMatchesBid(wrongFrom, bid(), c), { ok: false, reason: "from_amount" });
});

test("N3 refusals propagate verbatim through quoteMatchesBid (shared verifier, not a re-implementation)", () => {
  const c = close();
  for (const [mutate, reason] of [
    [(q) => { q.profile.payment_hash = "ff".repeat(32); }, "payment_hash"],
    [(q) => { q.profile.evm_chain_id = 1; }, "chain_id"],
    [(q) => { q.profile.evm_contract_address = "00".repeat(20); }, "contract"],
    [(q) => { q.valid_until = NOW - 1; }, "valid_until"],
    [(q) => { q.refund_locktime = NOW; }, "refund_locktime"],
    [(q) => { q.profile.evm_timeout_block = NOW + 86400; }, "evm_timeout_block"],
    [(q) => { q.to_amount = "0"; }, "to_amount"],
  ]) {
    const q = quote(c);
    mutate(q);
    assert.deepEqual(quoteMatchesBid(q, bid(), c), { ok: false, reason });
  }
});

test("refusals: expired bid, rfq_id reuse, missing pubkey, non-from side, wrong token, card mismatch, missing now", () => {
  const expired = bid(); expired.valid_until = NOW;
  assert.equal(selectAndClose(expired, close()).reason, "bid_expired");

  const reuse = close(); reuse.rfqId = bid().open_id;
  assert.equal(selectAndClose(bid(), reuse).reason, "rfq_id_reuse");

  const noCard = bid(); noCard.card = { version: 1 };
  const noPub = close(); noPub.solverPubkey = undefined;
  assert.equal(selectAndClose(noCard, noPub).reason, "solver_pubkey");

  const toSide = bid(); toSide.amount_side = "to";
  assert.equal(selectAndClose(toSide, close()).reason, "amount_side");

  const wrongToken = close(); wrongToken.tokenAddress = "0x" + "aa".repeat(20);
  assert.equal(selectAndClose(bid(), wrongToken).reason, "pair_token_mismatch");

  const cardMismatch = bid(); cardMismatch.card = { version: 1, discovery_pubkey: "ff".repeat(32) };
  assert.equal(selectAndClose(cardMismatch, close()).reason, "card_solver_mismatch");

  const noNow = close(); delete noNow.now;
  assert.equal(selectAndClose(bid(), noNow).reason, "now");
  assert.deepEqual(quoteMatchesBid(quote(close()), bid(), noNow), { ok: false, reason: "now" });
});

function deepFreeze(o) {
  if (o && typeof o === "object") {
    for (const k of Object.keys(o)) deepFreeze(o[k]);
    Object.freeze(o);
  }
  return o;
}


test("the bid binds the exact chain, direction, signer and canonical amounts", () => {
  for (const pair of [pairs.receive, pairs.send.replace("8453", "1"), pairs.send + "00"])
    assert.equal(selectAndClose({ ...bid(), pair }, close()).ok, false);
  assert.equal(quoteMatchesBid({ ...quote(), solver_pubkey: "ff".repeat(32) }, bid(), close()).ok, false);
  for (const from_amount of [500, "0500", "9007199254740993", ["500"]])
    assert.equal(selectAndClose({ ...bid(), from_amount }, close()).ok, false);
  assert.equal(quoteMatchesBid({ ...quote(), from_amount: "500" }, bid(), close()).ok, false);
  assert.equal(selectAndClose({ ...bid(), card: {} }, close()).ok, false);
  assert.equal(cardCovers(bid(), SOLVER, () => false), false);
});

test("receive closes with exact token units in the profile and a numeric minimum sats payout", () => {
  const b = { ...bid(), pair: pairs.receive, from_amount: "160000", to_amount: "330" };
  const c = { ...close(), direction: "receive", payoutAddress: "ark1test", payoutPubkey: "11".repeat(32),
    evmRefundAddress: "0x" + "12".repeat(20), evmTimeoutBlock: 80000000 };
  const { request } = selectAndClose(b, c);
  assert.equal(request.profile.evm_amount, "160000");
  assert.equal(request.amount, undefined);
  const q = { ...quote(), pair: request.pair, from_amount: "160000", to_amount: 330 };
  assert.deepEqual(quoteMatchesBid(q, b, c), { ok: true });
  for (const change of [{ from_amount: 160000 }, { to_amount: "330" }, { to_amount: 329 },
    { solver_pubkey: "fe".repeat(32) }, { pair: pairs.send }, { rfq_id: b.open_id }])
    assert.equal(quoteMatchesBid({ ...q, ...change }, b, c).ok, false);
});

test("a configured public relay is accepted without advertising credentials", () => {
  for (const url of ["wss://relay.example/path", "ws://127.0.0.1:7777"])
    assert.equal(relayUrl(url), url);
  for (const url of ["", "http://example.org", "wss://user:pass@example.org", "ws://example.org/?token=test", "wss://example.org/#x"])
    assert.throws(() => relayUrl(url));
});

test("a card must verify under the bidder and cover this exact payout leg", () => {
  const b = bid();
  const market = {
    base_asset: { id: BTC, decimals: 8 }, quote_asset: { id: BASE_USDC, decimals: 6 },
    min_base_amount: "330", max_base_amount: "500",
    min_quote_amount: "1", max_quote_amount: b.to_amount,
  };
  b.card.markets = [market];
  const verify = () => true;
  assert.equal(cardCovers(b, SOLVER, verify), true);
  assert.equal(cardCovers(b, "ff".repeat(32), verify), false);
  assert.equal(cardCovers(b, SOLVER, () => { throw Error("unavailable"); }), false);
  assert.equal(cardCovers({ ...b, to_amount: "242656" }, SOLVER, verify), false);
  assert.equal(cardCovers({ ...b, pair: pairs.receive, to_amount: "329" }, SOLVER, verify), false);
  assert.equal(cardCovers({ ...b, pair: pairs.receive, to_amount: "330" }, SOLVER, verify), true);
  market.quote_asset.decimals = 18;
  assert.equal(cardCovers(b, SOLVER, verify), false);
});
