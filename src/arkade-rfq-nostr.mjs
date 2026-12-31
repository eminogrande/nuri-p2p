// The Arkade solver's directed RFQ transport: the same request body the HTTP
// client POSTS, sealed with NIP-44 into kind 24859 and addressed to the solver's
// wallet-derived Nostr pubkey. The identity is supplied by the caller — the
// client derives it with the pinned solver's deriveNostrIdentity — so this
// module never invents a throwaway posting key.
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { getConversationKey, encrypt, decrypt } from "nostr-tools/nip44";
import { parseArkadeJson } from "./arkade-quote.mjs";

// intent-solver@59e87dc packages/solver-transport/src/relay/nostr.ts:28.
// Ephemeral range: a request sent while the peer is offline is not replayed later.
export const ARKADE_RFQ_KIND = 24859;

const isPubkey = (value) => /^[0-9a-f]{64}$/.test(String(value ?? ""));

// Exported separately from the socket driver so the exact signed bytes can be
// checked without a relay. `identity` is { secretKey, pubkey } from upstream's
// deriveNostrIdentity; a mismatch is refused instead of publishing as the wrong key.
export function sealRfqRequest(request, { identity, solverPubkey, createdAt = Math.floor(Date.now() / 1000) } = {}) {
  if (!identity?.secretKey || !isPubkey(identity.pubkey)) throw new Error("a wallet-derived Nostr identity is required");
  if (getPublicKey(identity.secretKey) !== identity.pubkey) throw new Error("Nostr identity pubkey does not match its secret key");
  if (!isPubkey(solverPubkey)) throw new Error("the solver Nostr pubkey is required");
  return finalizeEvent({
    kind: ARKADE_RFQ_KIND,
    created_at: createdAt,
    tags: [["p", solverPubkey]],
    content: encrypt(JSON.stringify(request), getConversationKey(identity.secretKey, solverPubkey)),
  }, identity.secretKey);
}

// One relay frame -> our quote/refusal, or null for traffic that is not ours.
// The reply is accepted only with the solver's valid signature, addressed to
// our key, decryptable for us, and carrying the request's rfq_id. Anything else
// is ignored rather than thrown: a shared relay can carry arbitrary events.
export function readRfqReply(frame, { identity, solverPubkey, rfqId } = {}) {
  try {
    const message = typeof frame === "string" ? JSON.parse(frame) : frame;
    if (!Array.isArray(message) || message[0] !== "EVENT") return null;
    const event = message[2];
    if (!event || event.kind !== ARKADE_RFQ_KIND || event.pubkey !== solverPubkey) return null;
    if (event.tags.find((tag) => tag[0] === "p")?.[1] !== identity.pubkey) return null;
    if (!verifyEvent(event)) return null;
    const payload = parseArkadeJson(decrypt(event.content, getConversationKey(identity.secretKey, event.pubkey)));
    if (payload?.rfq_id !== rfqId) return null;
    if (payload?.type !== "rfq_quote" && payload?.type !== "rfq_refusal") return null;
    return payload;
  } catch {
    return null;
  }
}

// Subscribe for our reply before publishing, because kind 24859 is ephemeral.
// Relay OK/CLOSED failures are surfaced: otherwise a relay that refuses the
// event looks exactly like a solver that never answered.
export function requestRfqQuote(request, {
  relayUrl,
  identity,
  solverPubkey,
  timeoutMs = 30_000,
  webSocketFactory = (url) => new WebSocket(url),
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const event = sealRfqRequest(request, { identity, solverPubkey, createdAt: now });
  const subscription = `rfq-${event.id.slice(0, 12)}`;
  return new Promise((resolve, reject) => {
    let ws;
    let settled = false;
    const finish = (error, payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* already closed */ }
      if (error) reject(error);
      else resolve(payload);
    };
    const timer = setTimeout(() => finish(new Error(`no rfq reply within ${timeoutMs} ms from ${relayUrl}`)), timeoutMs);
    try {
      ws = webSocketFactory(relayUrl);
      ws.onopen = () => {
        ws.send(JSON.stringify(["REQ", subscription, {
          kinds: [ARKADE_RFQ_KIND], "#p": [identity.pubkey], since: now - 1,
        }]));
        ws.send(JSON.stringify(["EVENT", event]));
      };
      ws.onmessage = (message) => {
        let frame;
        try { frame = JSON.parse(String(message.data)); } catch { return; }
        if (!Array.isArray(frame)) return;
        if (frame[0] === "OK" && frame[1] === event.id && frame[2] === false) {
          return finish(new Error(`relay rejected the RFQ: ${frame[3] ?? "no reason given"}`));
        }
        if (frame[0] === "CLOSED" && frame[1] === subscription) {
          return finish(new Error(`relay closed the RFQ subscription: ${frame[2] ?? "no reason given"}`));
        }
        const payload = readRfqReply(frame, { identity, solverPubkey, rfqId: request.rfq_id });
        if (payload) finish(null, payload);
      };
      ws.onerror = () => finish(new Error(`relay connection failed: ${relayUrl}`));
      ws.onclose = () => finish(new Error(`relay connection closed before the rfq reply: ${relayUrl}`));
    } catch (error) {
      finish(error);
    }
  });
}
