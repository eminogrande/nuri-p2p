// Preview on its own. The hardened clients call requestOpenQuote for a
// directed close. Only they hold recovery state and can approve, fund or claim.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { parseArkadeJson } from "../src/arkade-quote.mjs";
import { requestRfqQuote } from "../src/arkade-rfq-nostr.mjs";
import { cardCovers, pairs, quoteMatchesBid, relayUrl, selectAndClose } from "../src/arkade-open-rfq.mjs";
import { USDC, V6, refuse, safeMessage, units, sats } from "../src/arkade-safety.mjs";

const SOLVER = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";
const now = () => Math.floor(Date.now() / 1000);
const tagValues = (event, name) => event.tags.filter(t => t[0] === name).map(t => t[1]);
const signed = event => { try { return verifyEvent(event); } catch { return false; } };

async function collect({ direction, amount, relay, minimum, ownKey, solver }) {
  if (!["send", "receive"].includes(direction)) refuse("expected send or receive");
  if (direction === "send") sats(Number(amount));
  const require = createRequire(SOLVER + "/package.json");
  const path = require.resolve("@arkade-os/swap/nostr").replace(/\.cjs$/, ".js");
  const { collectOpenRfqBids, openRfqPayload, createNostrPool, RFQ_BROADCAST_KIND, RFQ_DIRECTED_KIND } =
    await import(pathToFileURL(path));
  const { verifyCardSig } = await import(SOLVER + "/packages/solver-core/dist/core/registryCard.js");
  if (RFQ_BROADCAST_KIND !== 24860 || RFQ_DIRECTED_KIND !== 24859) refuse("unexpected RFQ kinds");

  const secretKey = generateSecretKey();
  const pubkey = getPublicKey(secretKey);
  const pair = pairs[direction];
  // Five seconds is enough on a loopback relay with a bidder in the same
  // process. Over a public relay with a bidder on another machine the round
  // trip alone can exceed it, so the window is configurable.
  // The pinned SDK rejects a window above 30 s (windowMs <= 30000 and
  // bidsUntil <= now + 31), so that is the hard ceiling for an auction.
  const window = Number(process.env.NURI_OPEN_BIDS_SECONDS ?? '5')
  if (!Number.isSafeInteger(window) || window < 1 || window > 30) refuse("invalid NURI_OPEN_BIDS_SECONDS (1..30)")
  const bidsUntil = now() + window;
  const request = {
    openId: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
    pair, amountSide: "from", amount, bidsUntil,
  };
  const payload = openRfqPayload(request);
  // Capture only the SDK's bounded, ranked candidates. Check the original
  // signed bytes independently, including the integer tokens and signed card.
  const pool = createNostrPool();
  const received = new Map();
  let open, current;
  const subscribe = pool.subscribeMany.bind(pool);
  pool.subscribeMany = (relays, filter, params) => subscribe(relays, filter, {
    ...params, onevent(event) { current = event; params.onevent(event); },
  });
  const publish = pool.publish.bind(pool);
  pool.publish = (relays, event, params) => { open = event; return publish(relays, event, params); };
  let bids;
  try {
    bids = await collectOpenRfqBids(request, {
      secretKey, relays: [relay], windowMs: Math.min(30000, Math.max(10000, window * 1000)), pool,
      onBids(ranked) {
        for (const id of received.keys()) if (!ranked.some(b => b.id === id)) received.delete(id);
        if (ranked.some(b => b.id === current.id)) received.set(current.id, current);
      },
    });
  } catch { refuse("open request unavailable or rejected by relay"); }
  finally { pool.destroy(); }

  // A timer can wake just before the UTC second rolls over.
  const remaining = bidsUntil * 1000 - Date.now();
  if (remaining > 0 && remaining < 1000) await new Promise(resolve => setTimeout(resolve, remaining));
  const verifiedAt = now();
  if (!open || verifiedAt < bidsUntil) refuse("open collection ended early");
  const checks = {
    signed: signed(open), kind: open.kind === 24860, fresh_key_is_author: open.pubkey === pubkey,
    no_recipient: !tagValues(open, "p").length,
    topic_is_pair: isDeepStrictEqual(tagValues(open, "t"), [pair]),
    content_is_rfq_open: isDeepStrictEqual(parseArkadeJson(open.content), payload),
    no_secret_fields: Object.keys(payload).every(k =>
      ["v", "type", "open_id", "pair", "amount_side", "amount", "bids_until"].includes(k)),
  };
  if (!Object.values(checks).every(Boolean)) refuse("open event verification failed");

  let winner;
  const results = bids.map(bid => {
    const event = received.get(bid.id);
    let raw;
    try { raw = parseArkadeJson(decrypt(event.content, getConversationKey(secretKey, event.pubkey))); }
    catch { /* refusal below */ }
    const cardVerified = cardCovers(raw, bid.solverPubkey, verifyCardSig);
    const tests = {
      signature: signed(event), kind_24859: event?.kind === 24859,
      author_is_bid_solver: event?.pubkey === bid.solverPubkey,
      p_tag_is_client_author: event && isDeepStrictEqual(tagValues(event, "p"), [pubkey]),
      e_tag_is_open_event: event && isDeepStrictEqual(tagValues(event, "e"), [open.id]),
      payload_matches_parse: raw?.v === 1 && raw.type === "rfq_bid" && raw.open_id === request.openId &&
        raw.pair === pair && raw.amount_side === "from" && raw.from_amount === amount.toString() &&
        raw.to_amount === bid.toAmount.toString() && raw.valid_until === bid.validUntil && isDeepStrictEqual(raw.card, bid.card),
      valid_until: bid.validUntil > bidsUntil && bid.validUntil > verifiedAt,
      card: cardVerified, not_self: bid.solverPubkey !== ownKey,
      requested_solver: solver === undefined || solver === bid.solverPubkey,
      minimum: minimum === undefined || bid.toAmount >= minimum,
    };
    const accepted = Object.values(tests).every(Boolean);
    const best = accepted && !winner;
    if (best) winner = { raw, id: bid.id, solverPubkey: bid.solverPubkey };
    return {
      id: bid.id, solverPubkey: bid.solverPubkey, openId: bid.openId, pair, amountSide: "from",
      fromAmount: bid.fromAmount.toString(), toAmount: bid.toAmount.toString(),
      validUntil: bid.validUntil, best, cardVerified,
      checks: Object.fromEntries(Object.entries(tests).map(([k, ok]) => [k, ok ? "ok" : "refused"])),
    };
  });
  secretKey.fill(0);
  const proof = {
    relay, pair, bidsUntil, verifiedAt, client: { pubkey },
    open: { id: open.id, created_at: open.created_at, tags: open.tags, payload, checks },
    bids: results, rankedBest: winner?.id ?? null, ok: !!winner,
  };
  return { proof, winner };
}

export async function requestOpenQuote(request, { direction, role, deriveNostrIdentity }) {
  let relay;
  try { relay = relayUrl(process.env.NOSTR_RELAY); }
  catch { refuse("set NOSTR_RELAY to a valid relay URL for open RFQ"); }
  const send = direction === "send";
  const floor = send ? process.env.NURI_MIN_USDC_UNITS : process.env.NURI_MIN_SATS;
  if (floor === undefined) refuse("configure a minimum net output before asking for a directed quote");
  const minimum = units(floor);
  const p = request.profile;
  const amount = send ? BigInt(sats(request.amount)) : units(p.evm_amount);
  const file = process.env.NURI_ARKADE_FILE ?? `${process.env.NURI_REPO ?? "/root/nuri-p2p"}/swaps/arkade.json`;
  const identity = deriveNostrIdentity(JSON.parse(readFileSync(file, "utf8"))[role].mnemonic, true);
  if (identity.pubkey !== (send ? p.client_refund_pubkey : p.payout_pubkey)) refuse("wrong RFQ wallet identity");

  const { proof, winner } = await collect({
    direction, amount, relay, minimum, ownKey: identity.pubkey, solver: process.env.SOLVER_NOSTR_PUBKEY,
  });
  console.log("open RFQ", JSON.stringify(proof));
  if (!winner) refuse("no eligible bid for the requested market, solver and minimum");
  const { raw, solverPubkey } = winner;
  const close = {
    direction, solverPubkey, now: now(), rfqId: request.rfq_id,
    paymentHash: p.payment_hash, tokenAddress: USDC, chainId: 8453, evmContract: V6,
    evmClaimAddress: p.evm_claim_address, refundAddress: p.refund_address, senderPubkey: p.client_refund_pubkey,
    evmRefundAddress: p.evm_refund_address, evmTimeoutBlock: p.evm_timeout_block,
    payoutAddress: p.payout_address, payoutPubkey: p.payout_pubkey,
  };
  const selected = selectAndClose(raw, close);
  if (!selected.ok) refuse("bid refused: " + selected.reason);
  if (!isDeepStrictEqual(selected.request, request)) refuse("bid does not match local SDK request");
  const quote = await requestRfqQuote(request, { relayUrl: relay, solverPubkey, identity });
  if (quote.type === "rfq_refusal") {
    // Refusals are untrusted too. Only report codes from the pin's closed set.
    const { isRfqRefusalReason } = await import(SOLVER + "/packages/solver-core/dist/core/rfqProtocol.js");
    const reason = isRfqRefusalReason(quote.reason) ? quote.reason : "unknown_refusal";
    console.log("open RFQ refusal", JSON.stringify({ reason, rfqId: request.rfq_id }));
    refuse("selected solver refused the request: " + reason);
  }
  const verdict = quoteMatchesBid(quote, raw, { ...close, now: now() });
  if (!verdict.ok) {
    // Report only a local reason and an already validated numeric payout.
    console.log("open RFQ refusal", JSON.stringify({
      reason: verdict.reason, rfqId: request.rfq_id,
      ...(verdict.reason === "worse_than_bid" ? { bid: raw.to_amount, quote: String(quote.to_amount) } : {}),
    }));
    refuse("directed quote refused: " + verdict.reason);
  }
  return { quote, openRfq: { ...proof, solverPubkey, minimum: String(minimum), rfqId: request.rfq_id } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const direction = process.env.DIRECTION ?? "send";
    const { proof } = await collect({
      direction, relay: relayUrl(process.env.NOSTR_RELAY ?? "ws://127.0.0.1:7777"),
      amount: units(direction === "send" ? process.env.SATS ?? "500" : process.env.USDC_UNITS),
    });
    console.log(JSON.stringify(proof, null, 1));
    if (!proof.ok) refuse(proof.bids.length ? "no verified bid" : "no bid arrived before bids_until");
  } catch (error) { console.error("FAILED:", safeMessage(error)); process.exitCode = 1; }
}
