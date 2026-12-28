// A taker's answer to an intent: "I will take it, lock to this key, refund to
// this address, by this deadline." The maker holds the secret, so the maker
// PICKS one quote and locks BTC to it. That on-chain lock is the commitment;
// every other taker backs off.
import { ethers } from "ethers";
import { OFFER_KIND } from "./constants.mjs";
import { timelocksAreSafe } from "./settle-htlc.mjs";
import { SCHEMA_VERSION } from "./board.mjs";

export const QUOTE_KIND = OFFER_KIND + 1;

export const QUOTE_TYPES = {
  Quote: [
    { name: "intentId", type: "bytes32" },
    { name: "hash", type: "bytes32" },
    { name: "btcClaimPubkey", type: "bytes" },
    { name: "evmRefundAddress", type: "address" },
    { name: "evmTimeoutBlock", type: "uint256" },
    { name: "takerRefundAt", type: "uint256" },
    { name: "validUntil", type: "uint256" },
  ],
};

export const QUOTE_DOMAIN = { name: "nuri-p2p", version: "1", chainId: 1 };

const hex = (s) => (String(s ?? "").startsWith("0x") ? String(s) : "0x" + String(s ?? ""));
const bytes32 = (s) => {
  const h = String(s ?? "").toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(hex(h)) ? hex(h) : null;
};

function quoteValue(quote) {
  const t = quote?.terms ?? {};
  return {
    intentId: quote?.for,
    hash: bytes32(t.hash),
    btcClaimPubkey: hex(t.btcClaimPubkey),
    evmRefundAddress: t.evmRefundAddress,
    evmTimeoutBlock: t.evmTimeoutBlock,
    takerRefundAt: t.takerRefundAt,
    validUntil: t.validUntil,
  };
}

export async function buildQuote(intent, terms, signer) {
  const t = { ...terms };
  const quote = {
    v: SCHEMA_VERSION,
    k: "quote",
    for: intent.id,
    give: intent.give,
    want: intent.want,
    terms: t,
    by: t.evmRefundAddress,
    proof: null,
  };
  const value = quoteValue(quote);
  if (!value.hash) throw new Error("terms.hash must be bytes32");
  quote.proof = await signer.signTypedData(QUOTE_DOMAIN, QUOTE_TYPES, value);
  return quote;
}

const isEvm = (chain) => typeof chain === "string" && chain.startsWith("eip155:");

export function verifyQuote(quote, intent, { now = Math.floor(Date.now() / 1000), heights } = {}) {
  const bad = (reason) => ({ ok: false, reason });
  try {
    if (!quote || typeof quote !== "object") return bad("malformed_quote");
    if (quote.v !== SCHEMA_VERSION) return bad("unknown_version");
    if (!intent || typeof intent !== "object") return bad("malformed_intent");
    if (quote.for !== intent.id) return bad("wrong_intent");
    const qt = quote.terms;
    if (!qt || typeof qt !== "object") return bad("malformed_terms");

    const ih = String(intent.terms?.hash ?? "").toLowerCase();
    const qh = String(qt.hash ?? "").toLowerCase();
    if (!qh || qh !== ih) return bad("hash_disagrees_with_intent");

    if (JSON.stringify(quote.give) !== JSON.stringify(intent.give)
      || JSON.stringify(quote.want) !== JSON.stringify(intent.want)) {
      return bad("summary_disagrees_with_intent");
    }

    const value = quoteValue(quote);
    if (!value.hash || !ethers.isAddress(qt.evmRefundAddress) || !ethers.isAddress(quote.by)) {
      return bad("malformed_quote");
    }
    let signer;
    try {
      signer = ethers.verifyTypedData(QUOTE_DOMAIN, QUOTE_TYPES, value, quote.proof);
    } catch {
      return bad("bad_proof");
    }
    if (signer.toLowerCase() !== String(quote.by).toLowerCase()) return bad("bad_proof");

    if (!(Number(qt.validUntil) > now)) return bad("expired");

    if (isEvm(intent.want?.chain) && Number(qt.evmTimeoutBlock) !== Number(qt.takerRefundAt)) {
      return bad("evm_timeout_mismatch");
    }

    const giveChain = intent.give?.chain;
    const wantChain = intent.want?.chain;
    const safe = timelocksAreSafe(
      { makerRefundAt: intent.terms.makerRefundAt, takerRefundAt: qt.takerRefundAt },
      {
        giveChain, wantChain,
        giveHeight: heights?.[giveChain],
        wantHeight: heights?.[wantChain],
      },
    );
    if (!safe) return bad("unsafe_timelocks");

    return { ok: true, quote };
  } catch {
    return bad("malformed_quote");
  }
}

export function toQuoteNote(quote) {
  return {
    kind: QUOTE_KIND,
    created_at: Math.floor(Date.now() / 1000),
    content: JSON.stringify(quote),
    tags: [
      ["k", "quote"],
      ["e", quote.for],
      ["m", "htlc-v1"],
    ],
  };
}

// Never throws on hostile input.
export function fromQuoteNote(note, opts = {}) {
  const bad = (reason) => ({ ok: false, reason });
  try {
    if (!note || note.kind !== QUOTE_KIND) return bad("wrong_kind");
    let quote;
    try { quote = JSON.parse(note.content); } catch { return bad("unparseable"); }
    if (opts.intent && note.tags) {
      const e = note.tags.find?.((t) => Array.isArray(t) && t[0] === "e");
      if (e && e[1] !== opts.intent.id) return bad("wrong_intent");
    }
    return verifyQuote(quote, opts.intent, opts);
  } catch {
    return bad("malformed_quote");
  }
}
