// N4: the client half of the open RFQ (intent-solver docs/rfq-protocol.md § 4.6).
// Publishes one plaintext rfq_open (kind 24860) for arkade:BTC -> USDC on Base,
// keyed by the exact directional pair, under a FRESH throwaway Nostr key, and
// collects the sealed kind-24859 rfq_bid events that solvers address back to
// that key. Every collected bid is then verified again here, from the raw relay
// event, with this repo's own nostr-tools: signature, p tag = our author key,
// e tag = our open event id, NIP-44 decryption, and the payload fields
// open_id, pair, amount, and valid_until > now > bids_until.
//
// Nothing is funded, selected or claimed: a bid is an indicative price preview.
// The inline solver card is carried through unverified (see CARDS below).
//
// usage: NOSTR_RELAY=ws://127.0.0.1:7777 SATS=500 node scripts/arkade-open-rfq.mjs
// Prints one JSON proof document; exit 0 when at least one bid verified, else 1.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { decrypt, getConversationKey } from "nostr-tools/nip44";

const SOLVER_CHECKOUT = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";
const RELAY = process.env.NOSTR_RELAY ?? "ws://127.0.0.1:7777";
const SATS = BigInt(process.env.SATS ?? "500");
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// docs/rfq-protocol.md § 2.2: canonical CAIP-19 legs, client-gives first, lowercase.
const PAIR = `arkade:bitcoin/slip44:0->eip155:8453/erc20:${USDC}`;
const BIDS_WINDOW_SECONDS = 5; // § 4.6: bids_until is after now and at most 60 s ahead
const OPEN_RFQ_KIND = 24860;
const RFQ_BID_KIND = 24859;

// CARDS: § 4.6 requires the inline card to be independently signed with its
// discovery_pubkey equal to the bid's signing key. This driver does not check
// that (it would pull in @arkade-os/solver-discovery), and records the fact.
const CARDS_VERIFIED = false;

const say = (...a) => console.error(...a);
const fail = (m) => { say("FAILED:", m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const tagValues = (event, name) => event.tags.filter((t) => t[0] === name).map((t) => t[1]);
// A relay frame is untrusted input: a malformed event must read as a refusal,
// never crash the driver (the same idiom as test/helpers/local-relay.mjs).
const signed = (event) => { try { return verifyEvent(event); } catch { return false; } };

// The pinned solver checkout's own installed @arkade-os/swap, resolved through
// its lockfile-installed node_modules exactly as scripts/arkade-client.mjs runs
// inside that checkout. No hand-rolled socket: the library's pool, subscription,
// publication, signature checks, decryption and bid filtering are the client.
const loadSwapNostr = async () => {
  const require = createRequire(`${SOLVER_CHECKOUT}/package.json`);
  // The exports map's require target is dist/nostr.cjs; dist/nostr.js is its ESM sibling.
  const resolved = require.resolve("@arkade-os/swap/nostr");
  return import(pathToFileURL(resolved.replace(/\.cjs$/, ".js")).href);
};

const swap = await loadSwapNostr().catch((error) => fail(`cannot load @arkade-os/swap/nostr from ${SOLVER_CHECKOUT}: ${error.message}`));
const { collectOpenRfqBids, openRfqPayload, createNostrPool, RFQ_BROADCAST_KIND, RFQ_DIRECTED_KIND } = swap;
if (RFQ_BROADCAST_KIND !== OPEN_RFQ_KIND || RFQ_DIRECTED_KIND !== RFQ_BID_KIND) fail("@arkade-os/swap kinds differ from the protocol");

const secretKey = generateSecretKey();
const clientPubkey = getPublicKey(secretKey);
const bidsUntil = Math.floor(Date.now() / 1000) + BIDS_WINDOW_SECONDS;
const request = { openId: hex(crypto.getRandomValues(new Uint8Array(32))), pair: PAIR, amountSide: "from", amount: SATS, bidsUntil };
const payload = openRfqPayload(request);

// One pool, lent to the library, with its socket traffic observed: every event
// the library publishes or receives is kept here so the verification below
// works from the relay bytes rather than from the library's parsed result.
const pool = createNostrPool();
const seen = { published: [], received: [] };
const subscribeMany = pool.subscribeMany.bind(pool);
pool.subscribeMany = (relays, filter, params) => subscribeMany(relays, filter, {
  ...params,
  onevent: (event) => { seen.received.push(event); params.onevent?.(event); },
});
const publish = pool.publish.bind(pool);
pool.publish = (relays, event, params) => { seen.published.push(event); return publish(relays, event, params); };

say(`open RFQ on ${RELAY} as ${clientPubkey} (fresh key) for ${SATS} sats -> USDC on Base, bids until ${bidsUntil}`);
let collected;
try {
  collected = await collectOpenRfqBids(request, { secretKey, relays: [RELAY], windowMs: 10_000, pool });
} catch (error) {
  fail(`collectOpenRfqBids: ${error.message}`);
} finally {
  pool.destroy();
}
// collectOpenRfqBids answers with rankOpenRfqBids' order: best price first.
const bids = collected;

// § 4.6: valid_until must be later than both now and bids_until. Collection ends
// at bids_until, so verification waits until that deadline is behind us.
await sleep(Math.max(0, (bidsUntil + 1) * 1000 - Date.now()));
const verifiedAt = Math.floor(Date.now() / 1000);

const open = seen.published.find((event) => event.kind === OPEN_RFQ_KIND && event.pubkey === clientPubkey);
if (!open) fail("the library published no kind-24860 event under our key");
const openChecks = {
  signed: signed(open),
  fresh_key_is_author: open.pubkey === clientPubkey,
  no_recipient: tagValues(open, "p").length === 0,
  topic_is_pair: JSON.stringify(tagValues(open, "t")) === JSON.stringify([PAIR]),
  content_is_rfq_open: JSON.stringify(JSON.parse(open.content)) === JSON.stringify(payload),
  no_secret_fields: Object.keys(payload).every((k) => ["v", "type", "open_id", "pair", "amount_side", "amount", "bids_until"].includes(k)),
};

const verifyBid = (bid) => {
  const event = seen.received.find((candidate) => candidate.id === bid.id);
  const checks = {};
  const check = (name, ok) => { checks[name] = ok ? "ok" : "refused"; return ok; };
  let ok = true;
  ok = check("raw_event_captured", !!event);
  let decrypted = null;
  if (event) {
    ok = check("signature", signed(event)) && ok;
    ok = check("kind_24859", event.kind === RFQ_BID_KIND) && ok;
    ok = check("author_is_bid_solver", event.pubkey === bid.solverPubkey) && ok;
    // "p tag = author": the one p tag names the author of the open event, us.
    ok = check("p_tag_is_client_author", JSON.stringify(tagValues(event, "p")) === JSON.stringify([clientPubkey])) && ok;
    ok = check("e_tag_is_open_event", JSON.stringify(tagValues(event, "e")) === JSON.stringify([open.id])) && ok;
    try { decrypted = JSON.parse(decrypt(event.content, getConversationKey(secretKey, event.pubkey))); } catch { decrypted = null; }
    ok = check("nip44_decrypts_for_client_key", !!decrypted) && ok;
  }
  ok = check("open_id", bid.openId === request.openId) && ok;
  ok = check("pair", bid.pair === PAIR) && ok;
  ok = check("amount_side", bid.amountSide === "from") && ok;
  ok = check("amount_exact", bid.fromAmount === SATS) && ok;
  ok = check("valid_until_gt_bids_until", bid.validUntil > bidsUntil) && ok;
  ok = check("valid_until_gt_now", bid.validUntil > verifiedAt) && ok;
  ok = check("now_gt_bids_until", verifiedAt > bidsUntil) && ok;
  if (decrypted) {
    // The library's parse, cross-checked against this repo's own decryption.
    ok = check("payload_matches_parse", decrypted.v === 1 && decrypted.type === "rfq_bid"
      && decrypted.open_id === bid.openId && decrypted.pair === bid.pair && decrypted.amount_side === bid.amountSide
      && decrypted.from_amount === bid.fromAmount.toString() && decrypted.to_amount === bid.toAmount.toString()
      && decrypted.valid_until === bid.validUntil
      && JSON.stringify(decrypted.card) === JSON.stringify(bid.card)) && ok;
  }
  return { ok, checks };
};

const verified = bids.map((bid) => ({ bid, ...verifyBid(bid) }));
const proof = {
  what: "open RFQ client half: one kind-24860 rfq_open for arkade:BTC -> USDC on Base, sealed kind-24859 rfq_bid events collected and verified; nothing funded or claimed",
  relay: RELAY, pair: PAIR, amountSats: SATS.toString(), amountSide: "from", bidsUntil, verifiedAt,
  client: { pubkey: clientPubkey, key: "fresh throwaway, generated for this request and discarded" },
  open: { id: open.id, created_at: open.created_at, tags: open.tags, payload, checks: openChecks },
  bids: verified.map(({ bid, checks }) => ({
    id: bid.id, solverPubkey: bid.solverPubkey, openId: bid.openId, pair: bid.pair, amountSide: bid.amountSide,
    fromAmount: bid.fromAmount.toString(), toAmount: bid.toAmount.toString(), validUntil: bid.validUntil,
    best: bid === bids[0], card: bid.card, cardVerified: CARDS_VERIFIED, checks,
  })),
  rankedBest: bids[0]?.id ?? null,
  ok: verified.length > 0 && verified.every((v) => v.ok) && Object.values(openChecks).every(Boolean),
};
console.log(JSON.stringify(proof, null, 1));

if (!proof.ok) {
  const bad = verified.filter((v) => !v.ok).map((v) => `${v.bid.id.slice(0, 12)}: ${Object.entries(v.checks).filter(([, r]) => r !== "ok").map(([k]) => k).join(",") || "open event checks"}`);
  fail(bids.length === 0
    ? `no bid arrived before bids_until ${bidsUntil} on ${RELAY}`
    : `bids refused: ${bad.join("; ")}; open checks ${JSON.stringify(openChecks)}`);
}
say(`ok: ${bids.length} bid(s) collected, ${verified.filter((v) => v.ok).length} verified; best ${bids[0].solverPubkey} ${bids[0].toAmount} USDC units for ${SATS} sats`);
process.exit(0);
