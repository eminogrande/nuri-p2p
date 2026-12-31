// The Arkade solver's rfq_quote is the only statement of the deal we get before
// funding its covenant, so the ten checks below are the ones the HTTP client
// (scripts/arkade-client.mjs) ran inline; both the HTTP and the Nostr transport
// must refuse the same quote. Pure: no network, no file IO, time comes from `now`.
//
// quote:   the decoded rfq_quote payload (profile fields live on quote.profile).
// expected: what we asked for —
//   { pair, rfqId, amountSats, paymentHash, chainId, evmContract }
// opts:    { now } in unix seconds (default: the current wall clock).
// Returns { ok: true } or { ok: false, reason }, one reason per refused field.
export function verifyArkadeRfqQuote(quote, expected, { now = Math.floor(Date.now() / 1000) } = {}) {
  const bad = (reason) => ({ ok: false, reason });
  try {
    const p = quote?.profile ?? {};
    if (quote?.type !== "rfq_quote" || quote?.rfq_id !== expected?.rfqId) return bad("rfq_id");
    if (quote.pair !== expected?.pair) return bad("pair");
    if (Number(quote.from_amount) !== Number(expected?.amountSats)) return bad("from_amount");
    if (!/^\d+$/.test(quote.to_amount ?? "") || !(BigInt(quote.to_amount) > 0n)) return bad("to_amount");
    if (p.payment_hash !== expected?.paymentHash) return bad("payment_hash");
    if (Number(p.evm_chain_id) !== Number(expected?.chainId)) return bad("chain_id");
    if (("0x" + String(p.evm_contract_address ?? "").replace(/^0x/, "")).toLowerCase()
      !== String(expected?.evmContract ?? "").toLowerCase()) return bad("contract");
    // A Base height, not a timestamp: the lock call takes it as a block number.
    if (!Number.isInteger(p.evm_timeout_block) || !(p.evm_timeout_block > 0)
      || !(p.evm_timeout_block < 100_000_000)) return bad("evm_timeout_block");
    if (!Number.isSafeInteger(quote.refund_locktime) || !(quote.refund_locktime > now)) {
      return bad("refund_locktime");
    }
    if (!Number.isSafeInteger(quote.valid_until) || !(quote.valid_until > now)) return bad("valid_until");
    return { ok: true };
  } catch {
    // Hostile input (getters, proxies) is refused, never thrown.
    return bad("malformed_quote");
  }
}

// The pinned RFQ and indexer protocols use JSON numbers for integer fields.
// Node 22 supplies the original token even when parsing rounded it to an integer.
export function parseArkadeJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === "number" &&
        (!Number.isSafeInteger(value) || value < 0 || context?.source !== String(value)))
      throw new Error("invalid Arkade integer token");
    return value;
  });
}
