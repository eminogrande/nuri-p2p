// No relay and no solver process: a fake socket captures the exact request and
// returns a solver-signed reply, so the Nostr transport is tested independently
// of the board's relay harness.
import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { getConversationKey, encrypt, decrypt } from "nostr-tools/nip44";
import {
  ARKADE_RFQ_KIND, sealRfqRequest, readRfqReply, requestRfqQuote,
} from "../src/arkade-rfq-nostr.mjs";

const identity = (n) => {
  const secretKey = Uint8Array.from({ length: 32 }, () => n);
  return { secretKey, pubkey: getPublicKey(secretKey) };
};
const client = identity(17);
const solver = identity(35);
const stranger = identity(83);
const rfqId = "ab".repeat(32);
const request = {
  v: 1,
  type: "rfq_request",
  rfq_id: rfqId,
  pair: "arkade:BTC->ethereum:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  amount_side: "from",
  amount: 500,
  profile: { payment_hash: "cd".repeat(32) },
};
const quote = { v: 1, type: "rfq_quote", rfq_id: rfqId, to_amount: "241130", profile: {} };

class FakeSocket {
  sent = [];
  closed = false;
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.closed = true; }
  receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
}

const signedReply = (from, payload = quote) => finalizeEvent({
  kind: ARKADE_RFQ_KIND,
  created_at: 1_800_000_001,
  tags: [["p", client.pubkey]],
  content: encrypt(typeof payload === "string" ? payload : JSON.stringify(payload), getConversationKey(from.secretKey, client.pubkey)),
}, from.secretKey);

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the request is kind 24859, NIP-44 sealed to the solver, signed by the supplied wallet key", async () => {
  const ws = new FakeSocket();
  const pending = requestRfqQuote(request, {
    relayUrl: "ws://127.0.0.1:7777", identity: client, solverPubkey: solver.pubkey,
    webSocketFactory: () => ws, now: 1_800_000_000,
  });
  ws.onopen();
  await tick();

  const [subscription, publication] = ws.sent;
  assert.equal(subscription[0], "REQ");
  assert.deepEqual(subscription[2]["#p"], [client.pubkey]);
  assert.deepEqual(subscription[2].kinds, [ARKADE_RFQ_KIND]);
  assert.equal(publication[0], "EVENT");
  const event = publication[1];
  assert.equal(event.kind, 24859);
  assert.equal(event.pubkey, client.pubkey, "no throwaway key: the event author is the supplied wallet identity");
  assert.equal(event.created_at, 1_800_000_000);
  assert.deepEqual(event.tags, [["p", solver.pubkey]]);
  assert.ok(verifyEvent(event));
  assert.equal(event.content, event.content.trim());
  assert.deepEqual(JSON.parse(decrypt(event.content, getConversationKey(solver.secretKey, client.pubkey))), request);

  // A signed lookalike from anyone other than the addressed solver is not a quote.
  ws.receive(["EVENT", subscription[1], signedReply(stranger)]);
  ws.receive(["EVENT", subscription[1], signedReply(solver)]);
  assert.deepEqual(await pending, quote);
  assert.ok(ws.closed);
});

test("a directed reply cannot round a fractional numeric token into a valid integer", () => {
  const wire = JSON.stringify(quote).replace('"v":1', '"v":1.00000000000000001');
  assert.equal(readRfqReply(["EVENT", "rfq-test", signedReply(solver, wire)], {
    identity: client, solverPubkey: solver.pubkey, rfqId,
  }), null);
});

test("a relay refusal is an error, not silence until the timeout", async () => {
  const ws = new FakeSocket();
  const pending = requestRfqQuote(request, {
    relayUrl: "ws://127.0.0.1:7777", identity: client, solverPubkey: solver.pubkey,
    webSocketFactory: () => ws,
  });
  ws.onopen();
  const event = ws.sent[1][1];
  ws.receive(["OK", event.id, false, "blocked: local test"]);
  await assert.rejects(pending, /blocked: local test/);
});

test("a refusal for our request is returned for the client's existing refusal path", () => {
  const refusal = { v: 1, type: "rfq_refusal", rfq_id: rfqId, reason: "unsupported_pair" };
  const event = signedReply(solver, refusal);
  assert.deepEqual(readRfqReply(["EVENT", "rfq-test", event], {
    identity: client, solverPubkey: solver.pubkey, rfqId,
  }), refusal);
  // A relay frame contains no nostr-tools private verification symbol, so
  // round-trip this deliberately tampered object through JSON as well.
  const tampered = JSON.parse(JSON.stringify({ ...event, id: "00".repeat(32), sig: "00".repeat(64) }));
  assert.equal(readRfqReply(["EVENT", "rfq-test", tampered], {
    identity: client, solverPubkey: solver.pubkey, rfqId,
  }), null);
});

test("an identity whose pubkey and secret disagree is refused before publishing", () => {
  assert.throws(() => sealRfqRequest(request, {
    identity: { ...client, pubkey: stranger.pubkey }, solverPubkey: solver.pubkey,
  }), /does not match/);
});
