// N4 acceptance: the open-RFQ client half (scripts/arkade-open-rfq.mjs) runs
// as a process against the in-process NIP-01 relay, with the throwaway stub
// bidder standing in for the solver. The driver must publish the rfq_open under
// a fresh key, collect the sealed bid, and verify it from the raw relay event.
// No solver process, no funds, no public relay (guard below).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyEvent } from "nostr-tools/pure";
import { startLocalRelay, guardPublicRelays } from "./helpers/local-relay.mjs";
import { startStubOpenRfqBidder, stubPrice } from "./helpers/stub-open-rfq-bidder.mjs";

const DRIVER = fileURLToPath(new URL("../scripts/arkade-open-rfq.mjs", import.meta.url));
const PAIR = "arkade:bitcoin/slip44:0->eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const SOLVER_CHECKOUT = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";

const guard = guardPublicRelays();
const relay = await startLocalRelay();

after(async () => {
  await relay.close();
  guard.restore();
  assert.deepEqual(guard.publicAttempts(), [], "a public relay was contacted");
});

const runDriver = (env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [DRIVER], { env: { ...process.env, NOSTR_RELAY: relay.url, SATS: "500", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

test("N4: the driver collects and verifies a sealed rfq_bid for its rfq_open", { skip: existsSync(`${SOLVER_CHECKOUT}/package.json`) ? false : `pinned solver checkout ${SOLVER_CHECKOUT} is absent` }, async () => {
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
  assert.ok(proof.verifiedAt > proof.bidsUntil, "now > bids_until");
  assert.ok(bid.validUntil > proof.bidsUntil, "valid_until > bids_until");
  assert.equal(bid.best, true);
  assert.equal(bid.cardVerified, false, "the driver states that it does not verify the card");
  assert.ok(Object.values(bid.checks).every((r) => r === "ok"), JSON.stringify(bid.checks));
  assert.ok(Object.keys(bid.checks).includes("signature") && Object.keys(bid.checks).includes("p_tag_is_client_author") && Object.keys(bid.checks).includes("e_tag_is_open_event"));
  assert.equal(proof.ok, true);
  assert.equal(proof.rankedBest, bid.id);
});

test("N4: without a bidder the driver fails instead of passing vacuously", { skip: existsSync(`${SOLVER_CHECKOUT}/package.json`) ? false : `pinned solver checkout ${SOLVER_CHECKOUT} is absent` }, async () => {
  const { code, stdout, stderr } = await runDriver();
  assert.equal(code, 1, stderr);
  const proof = JSON.parse(stdout);
  assert.equal(proof.ok, false, "the document records the refusal, never a pass");
  assert.deepEqual(proof.bids, []);
  assert.equal(proof.rankedBest, null);
  assert.ok(Object.values(proof.open.checks).every(Boolean), "the rfq_open itself published fine");
  assert.match(stderr, /no bid arrived before bids_until/);
});
