// N10: the board's relay I/O is exercised against an in-process NIP-01 relay on
// 127.0.0.1. The whole file runs under a guard that refuses, and records, any
// WebSocket to a non-loopback host, so `npm test` cannot quietly use the public
// relays in DEFAULT_RELAYS. Nothing here spends money or needs a network.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { buildOrder, signOrder } from "../src/offer.mjs";
import { publish, fetchIntents, publishQuote, fetchQuotes, SCHEMA_VERSION } from "../src/board.mjs";
import seaport from "../src/settle-seaport.mjs";
import { CHAINS } from "../src/settle.mjs";
import { buildQuote } from "../src/quote.mjs";
import { DEFAULT_RELAYS } from "../src/constants.mjs";
import { startLocalRelay, guardPublicRelays, isLocalRelayUrl } from "./helpers/local-relay.mjs";

const guard = guardPublicRelays();
const relay = await startLocalRelay();
const RELAYS = [relay.url];
const NOSTR_KEY = new Uint8Array(32).fill(7);
const NOW = () => Math.floor(Date.now() / 1000);

const assertNoPublicRelay = () => {
  assert.deepEqual(guard.publicAttempts(), [], "a public relay was contacted");
};

after(async () => {
  await relay.close();
  guard.restore();
  assertNoPublicRelay();
});

const alice = new ethers.Wallet("0x" + "11".repeat(32));

const seaportIntent = async () => seaport.fromSigned(await signOrder(alice, buildOrder({
  offerer: alice.address,
  give: { token: "USDC", amount: "1.0" },
  want: { token: "EURC", amount: "0.92" },
  startTime: NOW() - 60,
  salt: "0x" + "ab".repeat(32),
})));

test("a signed intent publishes to the local relay and fetches back", async () => {
  assert.match(relay.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const intent = await seaportIntent();

  const pub = await publish(intent, { relays: RELAYS, secretKey: NOSTR_KEY, timeoutMs: 2000 });
  assert.equal(pub.attempted, 1);
  assert.equal(pub.accepted, 1, "the local relay accepted the signed event");
  assert.deepEqual(pub.byRelay, { [relay.url]: true });
  assert.ok(pub.event.id && pub.event.sig && pub.event.pubkey, "the event is signed");

  const found = await fetchIntents({
    relays: RELAYS, settle: "seaport-1.6", timeoutMs: 2000,
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].intent.id, intent.id);
  assert.equal(found[0].event.id, pub.event.id);
  assert.equal(found[0].method.id, "seaport-1.6");

  // The #m filter is a real relay query, not a client-side filter: the same
  // relay answers with nothing for a method nobody published.
  const other = await fetchIntents({ relays: RELAYS, settle: "htlc-v1", timeoutMs: 2000 });
  assert.deepEqual(other.map((r) => r.intent.id), []);
  assertNoPublicRelay();
});

// A quote only exists against an HTLC intent, so this is the fixture from
// test/quote.test.mjs: maker locks BTC for ~8h, taker locks Base USDC for ~3h.
const BTC_TIP = 967000;
const BASE_TIP = 51_000_000;
const HEIGHTS = { [CHAINS.bitcoin]: BTC_TIP, [CHAINS.base]: BASE_TIP };
const taker = new ethers.Wallet("0x" + "33".repeat(32));

const htlcIntent = () => ({
  v: SCHEMA_VERSION, settle: "htlc-v1", by: alice.address, id: "0x" + "aa".repeat(32),
  give: { chain: CHAINS.bitcoin, asset: "btc", amount: "100000" },
  want: { chain: CHAINS.base, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "100000000" },
  expiry: NOW() + 86400,
  terms: { hash: "a".repeat(64), makerRefundAt: BTC_TIP + 48, takerRefundAt: BASE_TIP + 5400 },
  proof: "0x00",
});

const quoteFor = (intent, now) => buildQuote(intent, {
  hash: "a".repeat(64),
  btcClaimPubkey: "0x02" + "bb".repeat(32),
  evmRefundAddress: taker.address,
  evmTimeoutBlock: BASE_TIP + 5400,
  takerRefundAt: BASE_TIP + 5400,
  validUntil: now + 3600,
}, taker);

test("a signed quote publishes to the local relay and fetches back for its intent", async () => {
  const now = NOW();
  const intent = htlcIntent();
  const publishedIntent = await publish(intent, { relays: RELAYS, secretKey: NOSTR_KEY, timeoutMs: 2000 });
  assert.equal(publishedIntent.accepted, 1);

  const quote = await quoteFor(intent, now);
  const pub = await publishQuote(quote, { relays: RELAYS, secretKey: NOSTR_KEY, timeoutMs: 2000 });
  assert.equal(pub.attempted, 1);
  assert.equal(pub.accepted, 1);
  assert.deepEqual(pub.byRelay, { [relay.url]: true });
  assert.equal(pub.event.kind, 38385);

  const found = await fetchQuotes(intent.id, {
    relays: RELAYS, intent, now: now + 1, heights: HEIGHTS, timeoutMs: 2000,
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].quote.by, taker.address);
  assert.equal(found[0].quote.for, intent.id);
  assert.equal(found[0].event.id, pub.event.id);

  // The #e filter is server-side too: a quote for a different intent is absent.
  const other = { ...intent, id: "0x" + "bb".repeat(32) };
  const none = await fetchQuotes(other.id, {
    relays: RELAYS, intent: other, now: now + 1, heights: HEIGHTS, timeoutMs: 2000,
  });
  assert.deepEqual(none, []);
  assertNoPublicRelay();
});

test("the guard covers every configured public relay", () => {
  for (const url of DEFAULT_RELAYS) {
    assert.equal(isLocalRelayUrl(url), false, `${url} is public and must be refused`);
  }
  assert.ok(guard.attempts.length > 0, "the guard actually saw the local traffic");
  assert.ok(guard.attempts.every(isLocalRelayUrl));
  assertNoPublicRelay();
});