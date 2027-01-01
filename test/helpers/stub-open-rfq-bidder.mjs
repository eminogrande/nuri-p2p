// A throwaway stand-in for the solver's OpenRfqBidder
// (intent-solver@59e87dc packages/solver-transport/src/ingress/openRfq.ts), for
// proving the client half of the open RFQ (docs/rfq-protocol.md § 4.6) without
// the solver process: it subscribes to kind 24860 by the exact directional
// pair, and answers every well-formed rfq_open with a hand-signed kind-24859
// rfq_bid sealed with NIP-44 to the open event's author. The bid event mirrors
// the solver's wire codec (packages/solver-transport/src/relay/nostr.ts:203):
// tags [["p", author], ["e", open event id]], and the payload is the shape of
// rfqBidPayload (packages/solver-core/src/core/rfqProtocol.ts:99). The default
// inline card uses a test key and the same canonical signer as the solver.
import { schnorr } from "@noble/curves/secp256k1.js";
import { BTC, BASE_USDC } from "../../src/arkade-open-rfq.mjs";
import { WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { getConversationKey, decrypt, encrypt } from "nostr-tools/nip44";

export const OPEN_RFQ_KIND = 24860;
export const RFQ_BID_KIND = 24859;

const tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
const isId = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

// Default stub prices, in each leg's atomic units, for amount_side "from":
// the requested leg is echoed exactly and 500 sats quotes 242655 USDC units,
// the first mainnet swap in docs/arkade-swap.md.
export const stubPrice = (open) => ({
  from_amount: open.amount,
  to_amount: String((BigInt(open.amount) * 485_311n + 999n) / 1_000n),
  valid_until: open.bids_until + 30,
});

export const stubBidPayload = (open, price, card) => ({
  v: 1,
  type: "rfq_bid",
  open_id: open.open_id,
  pair: open.pair,
  amount_side: open.amount_side,
  from_amount: price.from_amount,
  to_amount: price.to_amount,
  valid_until: price.valid_until,
  card,
});

export const signBidEvent = (openEvent, open, price, card, { secretKey, now = Math.floor(Date.now() / 1000) }) => finalizeEvent({
  kind: RFQ_BID_KIND,
  created_at: now,
  tags: [["p", openEvent.pubkey], ["e", openEvent.id]],
  content: encrypt(
    JSON.stringify(stubBidPayload(open, price, card)),
    getConversationKey(secretKey, openEvent.pubkey),
  ),
}, secretKey);

export async function startStubOpenRfqBidder({
  relayUrl, pair, price = stubPrice, card, answer, secretKey = generateSecretKey(),
} = {}) {
  if (!relayUrl || !pair) throw new Error("the stub bidder needs a relay URL and the exact directional pair");
  const pubkey = getPublicKey(secretKey);
  if (!card) {
    const solver = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";
    const { signSolverCard } = await import(solver + "/packages/solver-core/dist/core/registryCard.js");
    card = await signSolverCard({
      version: 1, name: "test", discovery_pubkey: pubkey, transports: { nostr: { relays: [relayUrl] } },
      markets: [{ base_asset: { id: BTC, decimals: 8 }, quote_asset: { id: BASE_USDC, decimals: 6 },
        min_base_amount: "1", max_base_amount: "1000000", min_quote_amount: "1", max_quote_amount: "1000000" }],
    }, digest => schnorr.sign(digest, secretKey));
  }
  const directed = [];
  const ws = new WebSocket(relayUrl);
  const received = [];
  const published = [];
  const ready = new Promise((resolve, reject) => {
    ws.once("open", () => ws.send(JSON.stringify(["REQ", "stub-open-rfq", { kinds: [OPEN_RFQ_KIND], "#t": [pair] }, { kinds: [RFQ_BID_KIND], "#p": [pubkey] }])));
    ws.once("error", reject);
    ws.on("message", async (data) => {
      let frame;
      try { frame = JSON.parse(String(data)); } catch { return; }
      if (frame[0] === "EOSE") return resolve();
      if (frame[0] === "CLOSED") return reject(new Error(`relay closed the stub subscription: ${frame[2]}`));
      if (frame[0] !== "EVENT") return;
      const event = frame[2]; // ["EVENT", subscription id, event]
      if (answer && event.kind === RFQ_BID_KIND && tag(event, "p") === pubkey && verifyEvent(event)) {
        const key = getConversationKey(secretKey, event.pubkey);
        const request = JSON.parse(decrypt(event.content, key));
        // A requester using this same identity also receives quotes here.
        if (request.type !== "rfq_request") return;
        directed.push(request);
        const payload = await answer(request, pubkey);
        const reply = finalizeEvent({
          kind: RFQ_BID_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["p", event.pubkey]],
          content: encrypt(JSON.stringify(payload), key),
        }, secretKey);
        ws.send(JSON.stringify(["EVENT", reply]));
        return;
      }
      // The solver's own admission rules (OpenRfqBidder.handle): signed, recent,
      // no recipient, topic equals the payload pair, a well-formed rfq_open.
      const now = Date.now();
      if (event.kind !== OPEN_RFQ_KIND || tag(event, "t") !== pair || tag(event, "p") || !verifyEvent(event)) return;
      if (Math.abs(event.created_at * 1000 - now) > 60_000) return;
      let open;
      try { open = JSON.parse(event.content); } catch { return; }
      if (open?.v !== 1 || open.type !== "rfq_open" || open.pair !== pair || !isId(open.open_id)) return;
      if (!(open.bids_until > Math.floor(now / 1000))) return;
      received.push({ event, open });
      const bid = signBidEvent(event, open, price(open), card, { secretKey });
      published.push(bid);
      ws.send(JSON.stringify(["EVENT", bid]));
    });
  });
  return {
    pubkey,
    card,
    ready,
    received,
    published, directed,
    close: () => new Promise((resolve) => { ws.once("close", resolve); ws.close(); }),
  };
}

// Standalone, to bid on a real relay (the local strfry) for the scripts/ driver:
//   NOSTR_RELAY=ws://127.0.0.1:7777 node test/helpers/stub-open-rfq-bidder.mjs
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const relayUrl = process.env.NOSTR_RELAY ?? "ws://127.0.0.1:7777";
  const pair = process.env.PAIR ?? "arkade:bitcoin/slip44:0->eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const stub = await startStubOpenRfqBidder({ relayUrl, pair });
  await stub.ready;
  console.log(`stub bidder ${stub.pubkey} listening on ${relayUrl} for ${pair}`);
  const stop = async () => { await stub.close(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
