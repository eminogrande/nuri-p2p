// N1b: publish our solver's version-1 card (the Base USDC market) as a signed
// kind-38859 event to a LOCAL Nostr relay, then read it back on a FRESH
// connection and validate it. The card is built and BIP340-signed by the pinned
// solver's own card code (intent-solver@59e87dc registryCard.ts, imported from
// its built output, unmodified), so the bytes are exactly what `cli card` and
// the kind-38859 publisher would emit — only the transport driver is ours.
//
// The discovery key is the SOLVER wallet's Nostr identity: BIP86
// m/86'/0'/0'/0/0 from the solver mnemonic in swaps/arkade.json, the same
// derivation upstream's deriveNostrIdentity performs (asserted below), and the
// same key the wallet uses for directed RFQ traffic. No throwaway key.
//
// usage:
//   node scripts/publish-solver-card.mjs
// env (all optional):
//   NOSTR_RELAY    default the solver config's relay.url; MUST be loopback —
//                  this script refuses to publish to any public relay.
//   SOLVER_REPO    default /root/arkade-solver (pinned intent-solver checkout)
//   SOLVER_CONFIG  default $SOLVER_REPO/base.config.json (read, never written)
//   WALLETS        default /root/nuri-p2p/swaps/arkade.json (role "solver")
//
// Writes proofs/card-<sha256 of the canonical card>.json. No funds move; the
// only network contact is the loopback relay.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { schnorr } from "@noble/curves/secp256k1.js";

// intent-solver@59e87dc packages/solver-transport/src/relay/adPublisher.ts:20
// and docs/rfq-protocol.md §3.1: addressable kind, `d` tag = the card's network.
export const SOLVER_CARD_KIND = 38859;

const SOLVER_REPO = process.env.SOLVER_REPO ?? "/root/arkade-solver";
const CONFIG_PATH = process.env.SOLVER_CONFIG ?? `${SOLVER_REPO}/base.config.json`;
const WALLETS_PATH = process.env.WALLETS ?? "/root/nuri-p2p/swaps/arkade.json";
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const fail = (message) => { console.error("FAILED:", message); process.exit(1); };
const say = (...args) => console.log(...args);

const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
const RELAY = process.env.NOSTR_RELAY ?? config.relay?.url ?? "ws://127.0.0.1:7777";

// The constraint is absolute: a local relay only. Refuse anything else before
// a socket is opened, including a typo that resolves to a public host.
{
  let url;
  try { url = new URL(RELAY); } catch { fail(`unparseable relay URL ${RELAY}`); }
  const loopback = url.protocol === "ws:"
    && new Set(["127.0.0.1", "localhost", "[::1]"]).has(url.hostname);
  if (!loopback) fail(`refusing to publish to a non-local relay: ${RELAY}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One WebSocket, NIP-01 frames, a hard deadline. Errors reject: a refused card
// must not read as a published one.
function withRelay(frames, { onFrame, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    let ws;
    const timer = setTimeout(() => { try { ws?.close(); } catch {} reject(new Error(`relay timed out: ${RELAY}`)); }, timeoutMs);
    const done = (error, value) => {
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (error) reject(error); else resolve(value);
    };
    try { ws = new WebSocket(RELAY); } catch (error) { return done(error); }
    ws.onerror = () => done(new Error(`relay connection failed: ${RELAY}`));
    ws.onclose = () => done(new Error(`relay closed the connection early: ${RELAY}`));
    ws.onopen = () => { for (const frame of frames) ws.send(JSON.stringify(frame)); };
    ws.onmessage = (message) => {
      let frame;
      try { frame = JSON.parse(String(message.data)); } catch { return; }
      try { onFrame(frame, done); } catch (error) { done(error); }
    };
  });
}

const publishEvent = (event) => withRelay([["EVENT", event]], {
  onFrame: (frame, done) => {
    if (frame[0] === "OK" && frame[1] === event.id) {
      if (frame[2] === true) done(null, { accepted: true, message: frame[3] ?? "" });
      else done(new Error(`relay rejected the card: ${frame[3] ?? "no reason given"}`));
    }
    if (frame[0] === "NOTICE") done(new Error(`relay NOTICE: ${frame[1]}`));
  },
});

// A fresh connection and a fresh subscription: the read-back is the relay's
// stored copy, not the event we still hold in memory.
const fetchCard = (pubkey, network) => withRelay(
  [["REQ", "card-readback", { kinds: [SOLVER_CARD_KIND], authors: [pubkey], "#d": [network] }]],
  {
    onFrame: ((events) => (frame, done) => {
      if (frame[0] === "EVENT") events.push(frame[2]);
      if (frame[0] === "EOSE") done(null, events);
      if (frame[0] === "CLOSED") done(new Error(`relay closed the subscription: ${frame[2]}`));
    })([]),
  },
);

async function main() {
  const mnemonic = JSON.parse(readFileSync(WALLETS_PATH, "utf8")).solver?.mnemonic;
  if (!mnemonic) fail(`no solver mnemonic in ${WALLETS_PATH} (role "solver")`);
  const isMainnet = config.network === "bitcoin";
  const wallet = ethers.HDNodeWallet.fromPhrase(mnemonic, "", `m/86'/${isMainnet ? 0 : 1}'/0'/0/0`);
  const secretKey = Uint8Array.from(Buffer.from(wallet.privateKey.slice(2), "hex"));

  // Cross-check against the pinned solver's own derivation, so "wallet-derived"
  // is a checked fact rather than our reading of the BIP86 path.
  const { deriveNostrIdentity } = await import(`${SOLVER_REPO}/packages/solver-transport/dist/relay/nostr.js`);
  const upstreamIdentity = deriveNostrIdentity(mnemonic, isMainnet);
  if (Buffer.from(upstreamIdentity.secretKey).toString("hex") !== wallet.privateKey.slice(2)) {
    fail("our BIP86 derivation disagrees with upstream deriveNostrIdentity");
  }
  const discoveryPubkey = upstreamIdentity.pubkey;
  say("discovery_pubkey", discoveryPubkey, "(matches upstream deriveNostrIdentity)");

  const { buildSolverCard, signSolverCard, verifyCardSig, canonicalCardJson, cardDigest } =
    await import(`${SOLVER_REPO}/packages/solver-core/dist/core/registryCard.js`);

  // The Base USDC market from the config the solver actually runs with.
  // arkade:BTC->USDC@base is the SEND direction (the solver pays out ERC20, so
  // its bounds are the QUOTE bounds); USDC@base->arkade:BTC is RECEIVE (its BTC
  // payout bounds are the BASE bounds). Both come from the live config — the
  // receive corridor is enabled there even though the reverse swap is unproven
  // (D1); the card states what the deployment enforces, not what we have run.
  const assetEntry = config.assets?.["USDC@base"];
  if (!assetEntry || assetEntry.kind !== "erc20") fail("config has no USDC@base erc20 asset");
  const evm = config.rails?.evm?.[assetEntry.chain];
  if (!evm?.chainId) fail("config has no EVM chain id for the USDC asset");
  const corridor = (name) => {
    const c = config.corridors?.[name];
    return c?.enabled ? c : null;
  };
  const limits = (c) => ({ minSats: c.minSats, maxSats: c.maxSats });
  const fee = (c) => ({ bps: c.feeBps ?? 0, flatSats: c.feeFlatSats ?? 0 });
  const send = corridor(`arkade:BTC->USDC@${assetEntry.chain}`);
  const receive = corridor(`USDC@${assetEntry.chain}->arkade:BTC`);
  if (!send && !receive) fail("neither USDC corridor is enabled; there is no honest card to publish");

  const unsigned = buildSolverCard({
    name: config.name,
    network: config.network,
    discoveryPubkey,
    relays: [RELAY],
    corridors: {}, // no lightning/onchain corridors in this deployment
    evmMarkets: [{
      chainId: evm.chainId,
      token: {
        address: assetEntry.address,
        symbol: "USDC",
        decimals: assetEntry.decimals,
      },
      priceFeed: assetEntry.priceFeed,
      pricePath: assetEntry.pricePath,
      ...(send ? { send: { limits: limits(send), fee: fee(send), tokenLimits: {
        minUnits: BigInt(send.minUnits), maxUnits: BigInt(send.maxUnits),
      } } } : {}),
      ...(receive ? { receive: { limits: limits(receive), fee: fee(receive) } } : {}),
    }],
  });
  if (unsigned.version !== 1) fail(`expected a version-1 card, got version ${unsigned.version}`);

  const card = await signSolverCard(unsigned, async (digest) => schnorr.sign(digest, secretKey));
  if (!verifyCardSig(card)) fail("the card signature does not verify before publishing");
  const digest = Buffer.from(cardDigest(card)).toString("hex");
  say("canonical card sha256", digest);

  const event = finalizeEvent({
    kind: SOLVER_CARD_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["d", config.network]],
    content: JSON.stringify(card),
  }, secretKey);
  if (!verifyEvent(event)) fail("the NIP-01 event does not verify before publishing");

  const accepted = await publishEvent(event);
  say("relay accepted the card:", event.id, accepted);

  // --- fresh read-back ------------------------------------------------------
  await sleep(100);
  const stored = await fetchCard(discoveryPubkey, config.network);
  const readBack = stored.find((candidate) => candidate.id === event.id);
  if (!readBack) fail(`the relay returned ${stored.length} card(s), none with our event id`);
  const checks = {
    nip01EventSignatureValid: verifyEvent(readBack),
    eventAuthorIsDiscoveryPubkey: readBack.pubkey === discoveryPubkey,
    readBackEventIdMatchesPublished: readBack.id === event.id,
    kindIs38859: readBack.kind === SOLVER_CARD_KIND,
    dTagIsNetwork: readBack.tags.find((t) => t[0] === "d")?.[1] === config.network,
  };
  const parsed = JSON.parse(readBack.content);
  checks.cardVersionIs1 = parsed.version === 1;
  checks.cardDiscoveryPubkeyMatchesAuthor = parsed.discovery_pubkey === readBack.pubkey;
  checks.cardBip340SignatureValid = verifyCardSig(parsed);
  checks.cardDigestMatches = Buffer.from(cardDigest(parsed)).toString("hex") === digest;
  checks.canonicalContentMatches = canonicalCardJson(parsed) === canonicalCardJson(card);
  const markets = parsed.markets.map((m) => ({
    base_asset: m.base_asset.id,
    quote_asset: m.quote_asset.id,
    min_base_amount: m.min_base_amount,
    max_base_amount: m.max_base_amount,
    min_quote_amount: m.min_quote_amount,
    max_quote_amount: m.max_quote_amount,
    fee_bps: m.fee_bps,
    price_feed: m.price_feed,
  }));
  checks.marketIsArkadeBtcToBaseUsdc = markets.length === 1
    && markets[0].base_asset === "arkade:bitcoin/slip44:0"
    && markets[0].quote_asset === "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  for (const [name, ok] of Object.entries(checks)) {
    if (!ok) fail(`read-back validation failed: ${name}`);
  }

  const proof = {
    what: "N1b: a signed version-1 kind-38859 solver card carrying the Base USDC market, published to a local relay and validated on a fresh read-back",
    at: new Date().toISOString(),
    relay: RELAY,
    event: {
      id: event.id,
      kind: event.kind,
      pubkey: event.pubkey,
      created_at: event.created_at,
      tags: event.tags,
      sig: event.sig,
    },
    relayAccepted: accepted.accepted,
    relayOkMessage: accepted.message,
    signatureStatus: {
      nip01Event: checks.nip01EventSignatureValid ? "valid" : "invalid",
      cardBip340: checks.cardBip340SignatureValid ? "valid" : "invalid",
      discoveryKeyMatchesUpstreamDeriveNostrIdentity: true,
    },
    cardName: card.name,
    cardVersion: card.version,
    cardSha256: digest,
    network: config.network,
    markets,
    checks,
    card,
    source: {
      script: "scripts/publish-solver-card.mjs",
      builder: "intent-solver@59e87dc packages/solver-core/src/core/registryCard.ts (built output imported, unmodified)",
      config: CONFIG_PATH,
    },
    note: "local relay only; no public relay was contacted. The receive bounds come from the enabled config corridor; the reverse swap itself is still unproven (D1).",
  };
  mkdirSync(`${REPO_ROOT}/proofs`, { recursive: true });
  const path = `${REPO_ROOT}/proofs/card-${digest}.json`;
  writeFileSync(path, JSON.stringify(proof, null, 2) + "\n");
  say("proof written:", path);
  say(JSON.stringify({ eventId: event.id, signatureStatus: proof.signatureStatus, markets }, null, 2));
}

main().catch((error) => fail(error?.stack ?? String(error)));
