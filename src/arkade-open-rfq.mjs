// §4.6 of the pinned RFQ protocol. An indicative bid binds the solver and
// price. Only the subsequent wallet-authored directed quote can be funded.
// No clock, wallet, file or relay access here.
import { verifyArkadeRfqQuote } from "./arkade-quote.mjs";

const HEX32 = /^[0-9a-f]{64}$/;
const ATOMIC = /^[1-9][0-9]{0,77}$/;
const evmAddress = value => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
const atomic = value => typeof value === "string" && ATOMIC.test(value) && BigInt(value) < 2n ** 256n;
const key = value => typeof value === "string" && HEX32.test(value);
const bad = reason => ({ ok: false, reason });
const norm = value => String(value ?? "").toLowerCase();
export const BTC = "arkade:bitcoin/slip44:0";
export const BASE_USDC = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const pairs = { send: BTC + "->" + BASE_USDC, receive: BASE_USDC + "->" + BTC };

export function relayUrl(raw) {
  if (typeof raw !== "string" || !/^wss?:\/\/[^\s?#]+$/.test(raw)) throw new Error("invalid relay URL");
  let url;
  try { url = new URL(raw); } catch { throw new Error("invalid relay URL"); }
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("expected a ws or wss relay without credentials, query or fragment");
  return raw;
}

// Bounds on a v1 EVM card describe the payout leg, in atomic units.
export function cardCovers(bid, solverPubkey, verifyCardSig) {
  try {
    const { card, to_amount, pair } = bid;
    if (card.version !== 1 || !key(solverPubkey) || card.discovery_pubkey !== solverPubkey || verifyCardSig(card) !== true) return false;
    const leg = pair === pairs.send ? "quote" : pair === pairs.receive ? "base" : null;
    if (!leg || !atomic(to_amount)) return false;
    return card.markets.some(m => {
      const min = m["min_" + leg + "_amount"], max = m["max_" + leg + "_amount"];
      return m.base_asset.id === BTC && m.base_asset.decimals === 8 &&
        m.quote_asset.id === BASE_USDC && m.quote_asset.decimals === 6 &&
        atomic(min) && atomic(max) && BigInt(min) <= BigInt(to_amount) && BigInt(to_amount) <= BigInt(max);
    });
  } catch { return false; }
}

function checkBid(bid, close) {
  if (bid?.type !== "rfq_bid" || bid.v !== 1) return bad("bid_shape");
  if (!key(bid.open_id)) return bad("open_id");
  if (bid.amount_side !== "from") return bad("amount_side");
  if (!atomic(bid.from_amount)) return bad("from_amount");
  if (!atomic(bid.to_amount)) return bad("to_amount");
  if (!key(close.solverPubkey)) return bad("solver_pubkey");
  if (bid.card?.discovery_pubkey !== close.solverPubkey) return bad("card_solver_mismatch");
  if (!Number.isSafeInteger(close.now) || close.now <= 0) return bad("now");
  if (!key(close.rfqId)) return bad("rfq_id");
  if (close.rfqId === bid.open_id) return bad("rfq_id_reuse");
  if (!key(close.paymentHash)) return bad("payment_hash");
  if (!evmAddress(close.tokenAddress)) return bad("token_address");
  const direction = close.direction ?? "send";
  if (!["send", "receive"].includes(direction) || bid.pair !== pairs[direction] ||
      BASE_USDC !== "eip155:8453/erc20:" + norm(close.tokenAddress)) return bad("pair_token_mismatch");
  const sats = direction === "send" ? bid.from_amount : bid.to_amount;
  if (!Number.isSafeInteger(Number(sats))) return bad("sats");
  return { ok: true };
}

// The pinned SDK uses a JSON number for sats and a string for token units.
// Receive carries its exact input inside the profile. All addresses, hashes
// and timeouts come from the client, never from a bid.
export function selectAndClose(bid, close = {}) {
  const shape = checkBid(bid, close);
  if (!shape.ok) return shape;
  if (!Number.isSafeInteger(bid.valid_until) || bid.valid_until <= close.now) return bad("bid_expired");
  const token = "ethereum:" + norm(close.tokenAddress);
  const request = { v: 1, type: "rfq_request", rfq_id: close.rfqId, amount_side: "from" };
  if (close.direction === "receive") {
    if (!evmAddress(close.evmRefundAddress) || !key(close.payoutPubkey) ||
        typeof close.payoutAddress !== "string" || !close.payoutAddress ||
        !Number.isSafeInteger(close.evmTimeoutBlock) || close.evmTimeoutBlock <= 0) return bad("receive_profile");
    request.pair = token + "->arkade:BTC";
    request.profile = {
      payment_hash: close.paymentHash, evm_amount: bid.from_amount,
      evm_timeout_block: close.evmTimeoutBlock, evm_refund_address: close.evmRefundAddress,
      payout_address: close.payoutAddress, payout_pubkey: close.payoutPubkey,
    };
  } else {
    if (!evmAddress(close.evmClaimAddress)) return bad("evm_claim_address");
    if (typeof close.refundAddress !== "string" || !close.refundAddress) return bad("refund_address");
    if (!key(close.senderPubkey)) return bad("sender_pubkey");
    request.pair = "arkade:BTC->" + token;
    request.amount = Number(bid.from_amount);
    request.profile = {
      payment_hash: close.paymentHash, evm_claim_address: close.evmClaimAddress,
      refund_address: close.refundAddress, client_refund_pubkey: close.senderPubkey,
    };
  }
  return { ok: true, solverPubkey: close.solverPubkey, request };
}

// The bid deadline limits selection. Funding uses the directed quote's
// lifetime and both clients still run their full settlement checks.
export function quoteMatchesBid(quote, bid, close = {}) {
  const shape = checkBid(bid, close);
  if (!shape.ok) return shape;
  if (quote?.solver_pubkey !== close.solverPubkey) return bad("solver_pubkey");
  if (close.direction === "receive") {
    // The pinned readEvmReceiveQuote and covenant checks run next.
    if (quote.type !== "rfq_quote" || quote.rfq_id !== close.rfqId) return bad("rfq_id");
    if (quote.pair !== "ethereum:" + norm(close.tokenAddress) + "->arkade:BTC") return bad("pair");
    if (quote.from_amount !== bid.from_amount) return bad("from_amount");
    if (!Number.isSafeInteger(quote.to_amount) || quote.to_amount <= 0) return bad("to_amount");
  } else {
    const verdict = verifyArkadeRfqQuote(quote, {
      pair: "arkade:BTC->ethereum:" + norm(close.tokenAddress),
      rfqId: close.rfqId, amountSats: Number(bid.from_amount), paymentHash: close.paymentHash,
      chainId: close.chainId, evmContract: close.evmContract,
    }, { now: close.now });
    if (!verdict.ok) return verdict;
    if (quote.from_amount !== Number(bid.from_amount)) return bad("from_amount");
    if (!atomic(quote.to_amount)) return bad("to_amount");
  }
  return BigInt(quote.to_amount) < BigInt(bid.to_amount) ? bad("worse_than_bid") : { ok: true };
}
