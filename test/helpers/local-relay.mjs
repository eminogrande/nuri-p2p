// A test-only NIP-01 relay on 127.0.0.1, so board tests never touch the public
// relays in DEFAULT_RELAYS. It speaks just enough of NIP-01 for src/board.mjs:
// EVENT in, REQ in, OK/EVENT/EOSE out. Signatures are verified with the same
// nostr-tools the board signs with, so a malformed or unsigned event cannot pass.
// Open subscriptions are live too (NIP-01 REQ stays open until CLOSE): an event
// accepted after a REQ is forwarded to every subscriber whose filter it matches,
// which is how the ephemeral kind-24860/24859 open-RFQ traffic reaches a solver
// that subscribed before the request was published.
import { WebSocketServer } from "ws";
import { verifyEvent } from "nostr-tools/pure";

const tagValues = (event, letter) =>
  event.tags.filter((t) => t[0] === letter).map((t) => t[1]);

// NIP-01 filter matching: ids/authors/kinds/since/until plus #<letter> tag
// filters. board.mjs asks with kinds, #m and #e, so a wrong filter returns
// nothing here exactly as it would on a real relay.
export function matchesFilter(event, f) {
  if (f.ids && !f.ids.includes(event.id)) return false;
  if (f.authors && !f.authors.includes(event.pubkey)) return false;
  if (f.kinds && !f.kinds.includes(event.kind)) return false;
  if (f.since !== undefined && event.created_at < f.since) return false;
  if (f.until !== undefined && event.created_at > f.until) return false;
  for (const [key, wanted] of Object.entries(f)) {
    if (!/^#[a-zA-Z]$/.test(key) || !Array.isArray(wanted)) continue;
    const have = tagValues(event, key[1]);
    if (!wanted.some((v) => have.includes(v))) return false;
  }
  return true;
}

// Filters in one REQ are OR'ed, each with its own limit. NIP-01 wants newest
// first, so that is the order the board sees.
export function query(events, filters) {
  const out = new Map();
  for (const f of filters) {
    const limit = Number.isInteger(f.limit) ? f.limit : Infinity;
    const hits = events
      .filter((e) => matchesFilter(e, f))
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit);
    for (const e of hits) out.set(e.id, e);
  }
  return [...out.values()];
}

export async function startLocalRelay({ host = "127.0.0.1", port = 0 } = {}) {
  const stored = new Map();
  const sockets = new Set();
  const wss = new WebSocketServer({ host, port });
  await new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });

  const send = (ws, frame) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };

  // socket -> subscription id -> filters, for live delivery after EOSE.
  const subscriptions = new Map();

  wss.on("connection", (ws) => {
    sockets.add(ws);
    subscriptions.set(ws, new Map());
    ws.on("close", () => { sockets.delete(ws); subscriptions.delete(ws); });
    ws.on("error", () => { /* a client hanging up is not a relay failure */ });
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch {
        return send(ws, ["NOTICE", "invalid: not JSON"]);
      }
      if (!Array.isArray(msg)) return send(ws, ["NOTICE", "invalid: not a frame"]);
      const [type] = msg;

      if (type === "EVENT") {
        const event = msg[1];
        if (!event || typeof event !== "object" || typeof event.id !== "string") {
          return send(ws, ["OK", "", false, "invalid: malformed event"]);
        }
        let valid = false;
        try { valid = verifyEvent(event); } catch { /* reported below */ }
        if (!valid) return send(ws, ["OK", event.id, false, "invalid: bad signature"]);
        stored.set(event.id, event);
        for (const [socket, subs] of subscriptions) {
          for (const [sub, filters] of subs) {
            if (filters.some((f) => matchesFilter(event, f))) send(socket, ["EVENT", sub, event]);
          }
        }
        return send(ws, ["OK", event.id, true, ""]);
      }

      if (type === "REQ") {
        const sub = msg[1];
        if (typeof sub !== "string") {
          return send(ws, ["NOTICE", "invalid: subscription id must be a string"]);
        }
        const filters = msg.slice(2).filter((f) => f && typeof f === "object");
        subscriptions.get(ws).set(sub, filters);
        for (const event of query([...stored.values()], filters)) {
          send(ws, ["EVENT", sub, event]);
        }
        return send(ws, ["EOSE", sub]);
      }

      if (type === "CLOSE") {
        if (typeof msg[1] === "string") subscriptions.get(ws)?.delete(msg[1]);
        return;
      }
      return send(ws, ["NOTICE", `unsupported: ${type}`]);
    });
  });

  const { port: boundPort } = wss.address();
  return {
    url: `ws://${host}:${boundPort}`,
    port: boundPort,
    events: () => [...stored.values()],
    close: () => new Promise((resolve) => {
      for (const ws of sockets) ws.terminate();
      wss.close(() => resolve());
    }),
  };
}

// --- the guard ---------------------------------------------------------------
// Wraps the global WebSocket and refuses anything that is not loopback. board.mjs
// catches a WebSocket constructor error and reports the relay as down, so the
// refusal alone would look like an ordinary dead relay: every attempt is also
// recorded, and the test asserts on the record. That is what makes "no public
// relay was contacted" a fact instead of an assumption.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLocalRelayUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return false; }
  return (u.protocol === "ws:" || u.protocol === "http:") && LOOPBACK_HOSTS.has(u.hostname);
}

export function guardPublicRelays() {
  const Native = globalThis.WebSocket;
  const attempts = [];
  globalThis.WebSocket = class GuardedWebSocket extends Native {
    constructor(url, protocols) {
      const href = String(url);
      attempts.push(href);
      if (!isLocalRelayUrl(href)) {
        throw new Error(`test guard: refused a non-local WebSocket to ${href}`);
      }
      super(url, protocols);
    }
  };
  return {
    attempts,
    publicAttempts: () => attempts.filter((u) => !isLocalRelayUrl(u)),
    restore: () => { globalThis.WebSocket = Native; },
  };
}