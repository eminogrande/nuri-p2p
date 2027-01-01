// N4 acceptance: the open-RFQ client half (scripts/arkade-open-rfq.mjs) runs
// as a process against the in-process NIP-01 relay, with the throwaway stub
// bidder standing in for the solver. The driver must publish the rfq_open under
// a fresh key, collect the sealed bid, and verify it from the raw relay event.
// No solver process, no funds, no public relay (guard below).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyEvent } from "nostr-tools/pure";
import { startLocalRelay, guardPublicRelays } from "./helpers/local-relay.mjs";
import { startStubOpenRfqBidder, stubPrice } from "./helpers/stub-open-rfq-bidder.mjs";

import { V6 } from "../src/arkade-safety.mjs";
import { pairs } from "../src/arkade-open-rfq.mjs";

const DRIVER = fileURLToPath(new URL("../scripts/arkade-open-rfq.mjs", import.meta.url));
const PAIR = pairs.send;
const SOLVER_CHECKOUT = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";

const pinned = { skip: !existsSync(SOLVER_CHECKOUT + "/packages/solver-core/dist/core/registryCard.js") && "build the pinned solver to run relay tests" };

const guard = guardPublicRelays();
const relay = await startLocalRelay();

after(async () => {
  await relay.close();
  guard.restore();
  assert.deepEqual(guard.publicAttempts(), [], "a public relay was contacted");
});

const runDriver = (env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [DRIVER], { env: { ARKADE_SOLVER_DIR: SOLVER_CHECKOUT, NOSTR_RELAY: relay.url, SATS: "500", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

test("N4: the driver collects and verifies a sealed rfq_bid for its rfq_open", pinned, async () => {
  const stub = await startStubOpenRfqBidder({ relayUrl: relay.url, pair: PAIR });
  await stub.ready;

  const { code, stdout, stderr } = await runDriver();
  await stub.close();

  assert.equal(code, 0, stderr);
  const proof = JSON.parse(stdout);

  // What the relay carried, from the stub's side: exactly one rfq_open,
  // answered by exactly one signed bid addressed to its author and event id.
  assert.equal(stub.received.length, 1, stderr);
  const open = stub.received[0].event;
  assert.equal(open.kind, 24860);
  assert.deepEqual(open.tags, [["t", PAIR]]);
  assert.equal(open.pubkey, proof.client.pubkey);
  assert.notEqual(open.pubkey, stub.pubkey);
  assert.equal(stub.published.length, 1);
  const bidEvent = stub.published[0];
  assert.equal(bidEvent.kind, 24859);
  assert.equal(bidEvent.pubkey, stub.pubkey);
  assert.deepEqual(bidEvent.tags, [["p", open.pubkey], ["e", open.id]]);
  assert.ok(verifyEvent(bidEvent));

  // The driver's open event checks, as reported.
  assert.equal(proof.open.id, open.id);
  assert.deepEqual(proof.open.tags, [["t", PAIR]]);
  assert.deepEqual(proof.open.payload, {
    v: 1, type: "rfq_open", open_id: proof.bids[0].openId, pair: PAIR, amount_side: "from", amount: "500", bids_until: proof.bidsUntil,
  });
  assert.ok(Object.values(proof.open.checks).every(Boolean), JSON.stringify(proof.open.checks));

  // The bid, as the driver verified it from the raw event.
  assert.equal(proof.bids.length, 1);
  const [bid] = proof.bids;
  const stubPriceFor500 = stubPrice(proof.open.payload);
  assert.equal(bid.id, bidEvent.id);
  assert.equal(bid.solverPubkey, stub.pubkey);
  assert.equal(bid.openId, proof.open.payload.open_id);
  assert.equal(bid.pair, PAIR);
  assert.equal(bid.amountSide, "from");
  assert.equal(bid.fromAmount, "500");
  assert.equal(bid.toAmount, stubPriceFor500.to_amount);
  assert.equal(bid.validUntil, stubPriceFor500.valid_until);
  assert.ok(bid.validUntil > proof.verifiedAt, "valid_until > now");
  assert.ok(proof.verifiedAt >= proof.bidsUntil, "now >= bids_until");
  assert.ok(bid.validUntil > proof.bidsUntil, "valid_until > bids_until");
  assert.equal(bid.best, true);
  assert.equal(bid.cardVerified, true);
  assert.ok(Object.values(bid.checks).every((r) => r === "ok"), JSON.stringify(bid.checks));
  assert.ok(Object.keys(bid.checks).includes("signature") && Object.keys(bid.checks).includes("p_tag_is_client_author") && Object.keys(bid.checks).includes("e_tag_is_open_event"));
  assert.equal(proof.ok, true);
  assert.equal(proof.rankedBest, bid.id);
});

test("N4: without a bidder the driver fails instead of passing vacuously", pinned, async () => {
  const { code, stdout, stderr } = await runDriver();
  assert.equal(code, 1, stderr);
  const proof = JSON.parse(stdout);
  assert.equal(proof.ok, false, "the document records the refusal, never a pass");
  assert.deepEqual(proof.bids, []);
  assert.equal(proof.rankedBest, null);
  assert.ok(Object.values(proof.open.checks).every(Boolean), "the rfq_open itself published fine");
  assert.match(stderr, /no bid arrived before bids_until/);
});

// Use the actual SDK request builders, real NIP-44 transport, both real client
// scripts and simulated wallets/RPC. Only the test loader can provide spenders.
function runClient(t, direction, scenario, url, overrides = {}, fund = true, onFunded) {
  const receive = direction === "receive";
  const dir = mkdtempSync(join(tmpdir(), "open-rfq-"));
  const file = join(dir, "identity.json");
  writeFileSync(file, '{"client":{},"solver":{}}');
  const notes = join(dir, "notes");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    TEST_NOTES: notes, TEST_SCENARIO: scenario, TEST_OPEN: "1",
    ...(onFunded && { TEST_PAUSE_FUNDED: "1" }),
    NURI_ARKADE_FILE: file, ARKADE_SOLVER_DIR: SOLVER_CHECKOUT, NOSTR_RELAY: url,
    NURI_MIN_SATS: "345", NURI_MIN_USDC_UNITS: "150000", NURI_ORDER_MARGIN_SECONDS: "7200",
    NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE: "1", ...overrides,
  };
  return new Promise(resolve => {
    const child = spawn(process.execPath, ["--no-warnings", "--experimental-loader", "./test/helpers/arkade-loader.mjs",
      "scripts/arkade-" + (receive ? "receive" : "client") + ".mjs", receive ? "160000" : "500",
      "--open", ...(fund ? ["--fund"] : [])], { env, timeout: 25000 });
    let log = "";
    child.stdout.on("data", data => {
      log += data;
      if (onFunded && log.includes("WALLET fund saved")) {
        onFunded(() => child.stdin.end("resume"));
        onFunded = undefined;
      }
    });
    child.stderr.on("data", data => { log += data; });
    child.on("close", code => {
      const files = existsSync(notes) ? readdirSync(notes) : [];
      const bindings = files.map(file => {
        const { rfqId, paymentHash, openRfq } = JSON.parse(readFileSync(join(notes, file)));
        return { rfqId, paymentHash, solver: openRfq.solverPubkey, bid: openRfq.rankedBest };
      });
      resolve({ code, log, notes: files, bindings });
    });
  });
}

function directedQuote(request, solver, send) {
  const now = Math.floor(Date.now() / 1000);
  return {
    type: "rfq_quote", v: 1, pair: request.pair, rfq_id: request.rfq_id,
    from_amount: send ? 500 : "160000", to_amount: send ? "160000" : 350,
    solver_pubkey: solver, valid_until: now + 900, refund_locktime: now + (send ? 33000 : 12000),
    profile: {
      evm_contract_address: V6, evm_chain_id: 8453, payment_hash: request.profile.payment_hash,
      min_confirmations: 151, min_age_seconds: 30, lockup_address: "covenant",
      receiver_pk_script: "5120" + "22".repeat(32), solver_refund_pk_script: "5120" + "22".repeat(32),
      ...(send ? { evm_refund_address: "0x" + "11".repeat(20), evm_timeout_block: 78100000 }
        : { evm_claim_address: "0x" + "11".repeat(20) }),
    },
  };
}

async function competition(t, direction, mutate = () => {}) {
  const testRelay = await startLocalRelay();
  const send = direction === "send";
  const pair = pairs[direction];
  const answer = (request, solver) => {
    const quote = directedQuote(request, solver, send);
    return mutate(quote) ?? quote;
  };
  const bidder = (value, { card, expired } = {}) => startStubOpenRfqBidder({
    relayUrl: testRelay.url, pair, answer, card,
    price: open => ({
      ...stubPrice(open), to_amount: String(value),
      ...(expired ? { valid_until: open.bids_until - 60 } : {}),
    }),
  });
  const bidders = await Promise.all([
    bidder(send ? 155000 : 348), bidder(send ? 160000 : 350),
    bidder(999999, { card: {} }), bidder(999998, { expired: true }),
  ]);
  t.after(async () => { await Promise.all(bidders.map(b => b.close())); await testRelay.close(); });
  await Promise.all(bidders.map(b => b.ready));
  return { url: testRelay.url, bidders };
}

function auction(log) {
  const match = log.match(/^open RFQ (\{.*\})$/m);
  assert.ok(match, log);
  return JSON.parse(match[1]);
}

for (const direction of ["send", "receive"]) {
  test(direction + " chooses the best signed eligible bid and reaches the guarded simulated claim", pinned, async t => {
    const { url, bidders: [low, high, unsigned, expired] } = await competition(t, direction);
    const { code, log, notes } = await runClient(t, direction, "complete", url);
    assert.equal(code, 0, log);
    const proof = auction(log);
    for (const stub of [low, high, unsigned, expired]) {
      assert.deepEqual(stub.received.map(r => r.event.id), [proof.open.id]);
      assert.equal(stub.published.length, 1);
      assert.ok(verifyEvent(stub.published[0]));
    }
    const eligible = proof.bids.filter(b => Object.values(b.checks).every(check => check === "ok"));
    assert.deepEqual(eligible.map(b => [b.id, b.fromAmount, b.toAmount, b.best]), [
      [high.published[0].id, proof.open.payload.amount, direction === "send" ? "160000" : "350", true],
      [low.published[0].id, proof.open.payload.amount, direction === "send" ? "155000" : "348", false],
    ]);
    assert.equal(proof.rankedBest, high.published[0].id);
    assert.equal(proof.bids.find(b => b.id === unsigned.published[0].id).checks.card, "refused");
    // The pinned SDK drops expired replies before returning ranked candidates.
    assert.ok(!proof.bids.some(b => b.id === expired.published[0].id));
    assert.equal(expired.directed.length, 0);
    assert.equal(low.directed.length, 0);
    assert.equal(unsigned.directed.length, 0);
    assert.equal(high.directed.length, 1);
    assert.notEqual(high.directed[0].rfq_id, high.received[0].open.open_id);
    assert.equal(notes.length, 1);
    assert.deepEqual(log.match(/WALLET .*/g), direction === "send" ?
      ["WALLET fund saved", "WALLET claim-usdc saved"] :
      ["WALLET approve saved", "WALLET lock saved", "WALLET claim-arkade saved"]);
  });
}

test("a below-floor bid and a higher bid from the wrong signer cannot open a directed request", pinned, async t => {
  const { url, bidders: [low, high] } = await competition(t, "send");
  const { code, log, notes } = await runClient(t, "send", "complete", url, {
    NURI_MIN_USDC_UNITS: "155001", SOLVER_NOSTR_PUBKEY: low.pubkey,
  });
  assert.equal(code, 1, log);
  assert.match(log, /no eligible bid/);
  const proof = auction(log);
  assert.equal(proof.rankedBest, null);
  const refused = stub => Object.entries(proof.bids.find(b => b.id === stub.published[0].id).checks)
    .filter(([, result]) => result === "refused").map(([name]) => name);
  assert.deepEqual(refused(low), ["minimum"]);
  assert.deepEqual(refused(high), ["requested_solver"]);
  assert.equal(low.directed.length + high.directed.length, 0);
  assert.doesNotMatch(log, /WALLET/);
  assert.deepEqual(notes, []);
});

test("the good bid still settles alongside an under-floor, wrong-signer and expired bid", pinned, async t => {
  const { url, bidders } = await competition(t, "send");
  const [low, high, , expired] = bidders;
  // A real signature on someone else's valid card must not authorize this bidder.
  const impostor = await startStubOpenRfqBidder({
    relayUrl: url, pair: PAIR, card: low.card,
    price: open => ({ ...stubPrice(open), to_amount: "170000" }),
    answer: request => ({ type: "rfq_refusal", v: 1, rfq_id: request.rfq_id, reason: "rate_limited" }),
  });
  bidders.push(impostor);
  await impostor.ready;
  const { code, log } = await runClient(t, "send", "complete", url, { NURI_MIN_USDC_UNITS: "160000" });
  assert.equal(code, 0, log);
  const proof = auction(log);
  const bid = stub => proof.bids.find(b => b.id === stub.published[0].id);
  assert.equal(bid(low).checks.minimum, "refused");
  assert.equal(bid(impostor).checks.signature, "ok");
  assert.equal(bid(impostor).checks.card, "refused");
  assert.equal(expired.published.length, 1);
  assert.equal(bid(expired), undefined);
  assert.equal(proof.rankedBest, high.published[0].id);
  assert.deepEqual([low, impostor, expired, high].map(b => b.directed.length), [0, 0, 0, 1]);
  assert.deepEqual(log.match(/WALLET .*/g), ["WALLET fund saved", "WALLET claim-usdc saved"]);
});

test("a changed signer, mismatched payment hash or expired directed quote stops before any wallet action", pinned, async t => {
  await Promise.all(["solver_pubkey", "payment_hash", "valid_until"].map(async field => {
    const { url, bidders: [low, high] } = await competition(t, "send", quote => {
      if (field === "payment_hash") quote.profile.payment_hash = "ab".repeat(32);
      else quote[field] = field === "solver_pubkey" ? low.pubkey : Math.floor(Date.now() / 1000) - 1;
    });
    const { code, log, notes } = await runClient(t, "send", "complete", url);
    assert.equal(code, 1, log);
    assert.equal(auction(log).rankedBest, high.published[0].id);
    assert.match(log, new RegExp("directed quote refused: " + field));
    assert.equal(high.directed.length, 1);
    assert.equal(low.directed.length, 0);
    assert.doesNotMatch(log, /WALLET/);
    assert.deepEqual(notes, []);
  }));
});

test("open checks refuse before spending and never disclose against incomplete evidence", pinned, async t => {
  const { url } = await competition(t, "send");
  for (const cases of [
    [["wrong", /wrong Base chain/], ["runtime", /wrong ERC20Swap runtime/], ["version", /wrong ERC20Swap version/],
      ["decimals", /wrong USDC/]],
    [["changed", /cannot verify historical/, {}, true], ["mapping-zero", /lock unproven/, {}, true],
      ["complete", /no eligible bid/, { NURI_MIN_USDC_UNITS: "160001" }],
      ["complete", /margin/, { NURI_ORDER_MARGIN_SECONDS: "9000" }]],
  ]) {
    await Promise.all(cases.map(async ([scenario, message, overrides, funded]) => {
      const { code, log } = await runClient(t, "send", scenario, url, overrides);
      assert.notEqual(code, 0, log);
      assert.match(log, message);
      assert.deepEqual(log.match(/WALLET .*/g) ?? [], funded ? ["WALLET fund saved"] : []);
    }));
  }
});

test("open receive refuses missing opt-in, a worse close and a changed payout", pinned, async t => {
  const { url } = await competition(t, "receive");
  const worse = await competition(t, "receive", q => { q.to_amount = 349; });
  const [policy, changed, price, preview] = await Promise.all([
    runClient(t, "receive", "complete", url, { NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE: "" }),
    runClient(t, "receive", "spent", url),
    runClient(t, "receive", "complete", worse.url),
    runClient(t, "receive", "complete", url, {}, false),
  ]);
  assert.match(policy.log, /requires NURI_ACCEPT/);
  assert.match(price.log, /worse_than_bid/);
  assert.match(changed.log, /unusable Arkade payout/);
  assert.doesNotMatch(changed.log, /WALLET claim/);
  assert.match(preview.log, /funding checks passed/);
  for (const result of [policy, price, preview]) {
    assert.doesNotMatch(result.log, /WALLET/);
    assert.deepEqual(result.notes, []);
  }
});

test("pinning chooses only that solver and reports signed refusals without falling back", pinned, async t => {
  const { url, bidders: [low, high] } = await competition(t, "send", quote => ({
    type: "rfq_refusal", v: 1, rfq_id: quote.rfq_id, reason: "rate_limited",
  }));
  const [selected, absent, missing, age] = await Promise.all([
    runClient(t, "send", "complete", url, { SOLVER_NOSTR_PUBKEY: low.pubkey }),
    runClient(t, "send", "complete", url, { SOLVER_NOSTR_PUBKEY: "00".repeat(32) }),
    runClient(t, "send", "complete", url, { NURI_MIN_USDC_UNITS: undefined }),
    competition(t, "send", q => { q.profile.min_age_seconds = 31; })
      .then(({ url }) => runClient(t, "send", "complete", url)),
  ]);
  assert.equal(low.directed.length, 1);
  assert.equal(high.directed.length, 0);
  assert.match(selected.log, /selected solver refused the request: rate_limited/);
  assert.match(absent.log, /no eligible bid/);
  assert.match(missing.log, /minimum net output/);
  assert.match(age.log, /depth cannot establish the required age/);
  for (const result of [selected, absent, missing, age]) {
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.log, /WALLET/);
    assert.deepEqual(result.notes, []);
  }
});

test("two requesters bid on each other's simultaneous, identical opens and only close with their peer", pinned, async t => {
  const local = await startLocalRelay();
  const actors = [17, 35];
  const bidders = await Promise.all(actors.map(actor => startStubOpenRfqBidder({
    relayUrl: local.url, pair: PAIR, secretKey: new Uint8Array(32).fill(actor),
    price: open => ({ ...stubPrice(open), to_amount: "160000" }),
    answer: (request, solver) => directedQuote(request, solver, true),
  })));
  t.after(async () => { await Promise.all(bidders.map(b => b.close())); await local.close(); });
  await Promise.all(bidders.map(b => b.ready));

  const clients = await Promise.all(actors.map(actor =>
    runClient(t, "send", "complete", local.url, { TEST_ACTOR: String(actor) })));
  const proofs = clients.map(({ code, log }) => {
    assert.equal(code, 0, log);
    assert.deepEqual(log.match(/WALLET .*/g), ["WALLET fund saved", "WALLET claim-usdc saved"]);
    return auction(log);
  });
  assert.ok(Math.max(...proofs.map(p => p.open.created_at)) < Math.min(...proofs.map(p => p.bidsUntil)));
  assert.notEqual(proofs[0].open.payload.open_id, proofs[1].open.payload.open_id);
  for (const i of [0, 1]) {
    const own = bidders[i], peer = bidders[1 - i], proof = proofs[i];
    assert.equal(proof.bids.length, 2);
    for (const bidder of bidders) {
      const bid = proof.bids.find(b => b.solverPubkey === bidder.pubkey);
      const event = bidder.published.find(e => e.id === bid.id);
      assert.deepEqual(event?.tags, [["p", proof.client.pubkey], ["e", proof.open.id]]);
      assert.equal(bid.openId, proof.open.payload.open_id);
      assert.ok(verifyEvent(event));
    }
    assert.equal(proof.bids.find(b => b.solverPubkey === own.pubkey).checks.not_self, "refused");
    assert.equal(proof.rankedBest, proof.bids.find(b => b.solverPubkey === peer.pubkey).id);
    assert.equal(peer.directed.length, 1);
    const [request] = peer.directed;
    assert.equal(request.profile.client_refund_pubkey, own.pubkey);
    assert.deepEqual(clients[i].bindings, [{
      rfqId: request.rfq_id, paymentHash: request.profile.payment_hash, solver: peer.pubkey, bid: proof.rankedBest,
    }]);
  }
  for (const field of ["rfqId", "paymentHash", "bid"])
    assert.notEqual(clients[0].bindings[0][field], clients[1].bindings[0][field]);
});

test("an unanswered funding attempt waits for bids_until without a directed close, note or spend", pinned, async t => {
  const local = await startLocalRelay();
  t.after(() => local.close());
  const { code, log, notes } = await runClient(t, "send", "complete", local.url);
  assert.equal(code, 1, log);
  const proof = auction(log);
  assert.ok(proof.verifiedAt >= proof.bidsUntil);
  assert.deepEqual(proof.bids, []);
  assert.equal(proof.rankedBest, null);
  assert.deepEqual(local.events().map(event => event.id), [proof.open.id]);
  assert.match(log, /no eligible bid/);
  assert.doesNotMatch(log, /WALLET/);
  assert.deepEqual(notes, []);
});

test("at the cap the next auction is refused before spending while the funded client can still claim", pinned, async t => {
  const { AdmissionControl } = await import(SOLVER_CHECKOUT + "/packages/solver-core/dist/core/admission.js");
  const { rfqRefusalPayload } = await import(SOLVER_CHECKOUT + "/packages/solver-core/dist/core/rfqProtocol.js");
  const admission = new AdmissionControl();
  let committed = 0;
  const local = await startLocalRelay();
  const bidder = await startStubOpenRfqBidder({
    relayUrl: local.url, pair: PAIR, price: open => ({ ...stubPrice(open), to_amount: "160000" }),
    async answer(request, solver) {
      const hold = await admission.reserve(request.amount, async () => committed, 500);
      if (!hold) return rfqRefusalPayload(request.rfq_id, "provider_at_capacity");
      committed += request.amount;
      hold.release();
      return directedQuote(request, solver, true);
    },
  });
  t.after(async () => { await bidder.close(); await local.close(); });
  await bidder.ready;
  const funded = Promise.withResolvers();
  const first = runClient(t, "send", "complete", local.url, {}, true, funded.resolve);
  const resume = await Promise.race([funded.promise, first]);
  if (typeof resume !== "function") assert.fail(resume.log);
  try {
    assert.equal(committed, 500);
    const refused = await runClient(t, "send", "complete", local.url);
    assert.equal(refused.code, 1, refused.log);
    assert.match(refused.log, /selected solver refused the request: exposure_cap/);
    assert.doesNotMatch(refused.log, /WALLET/);
    assert.deepEqual(refused.notes, []);
    assert.equal(bidder.directed.length, 2);
    assert.notEqual(bidder.directed[0].rfq_id, bidder.directed[1].rfq_id);
    assert.equal(committed, 500);
  } finally { resume(); }
  const done = await first;
  assert.equal(done.code, 0, done.log);
  assert.deepEqual(done.log.match(/WALLET .*/g), ["WALLET fund saved", "WALLET claim-usdc saved"]);
  assert.equal(done.bindings[0].paymentHash, bidder.directed[0].profile.payment_hash);
});
