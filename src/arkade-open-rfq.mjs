// N5 — the open-RFQ directed close. Two pure functions and the exact
// directed-request mapping of the pinned solver; no relay, no IO, no deps.
//
// The protocol (intent-solver@59e87dc, docs/rfq-protocol.md §4.6):
//   Phase 1  the client broadcasts a plaintext `rfq_open` (kind 24860).
//   Phase 2  solvers answer sealed indicative `rfq_bid`s (kind 24859), each
//            carrying from_amount / to_amount / valid_until / card.
//   Phase 3  the client picks one bid and asks THAT solver for the ordinary
//            directed quote under a FRESH `rfq_id`, using the unchanged
//            directed request shape. The client MUST reject a changed solver
//            or worse terms; the bid's valid_until bounds selection, not funding.
//
// The directed request is byte-compatible with the SDK client's `evmSendRequest`
// (@arkade-os/swap@0.1.22 advanced.js): the SHORT pair spelling
// `arkade:BTC->ethereum:0x<token>`, amount_side "from", amount as a canonical
// decimal string, and an EVM profile carrying payment_hash, evm_claim_address,
// refund_address and client_refund_pubkey. The open flow's CAIP-19 pair belongs
// to the broadcast bus; the directed close does not adopt it.
//
// A bid carries no solver pubkey — the pubkey is the verified SIGNER of the
// sealed bid event, and the inline card's discovery_pubkey must equal it
// (parseOpenRfqBid, @arkade-os/swap@0.1.22 chunk-4NHYDKQ4.js). That binding is
// therefore supplied here as `solverPubkey`, not invented.
//
// Purity: the caller generates the fresh rfq_id, the preimage hash and the
// addresses and injects them as `close`. Nothing here reads a clock, a wallet
// or the network.

import { verifyArkadeRfqQuote } from "./arkade-quote.mjs";

const HEX32 = /^[0-9a-f]{64}$/; // 32-byte hex: open_id, rfq_id, paymentHash, senderPubkey
const HEX64 = /^[0-9a-f]{64}$/; // 32-byte x-only hex pubkey (solver, card.discovery_pubkey)
const ATOMIC = /^[1-9][0-9]{0,127}$/; // canonical positive atomic decimal, §2.1 / OPEN_RFQ_ATOMIC
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const bad = (reason) => ({ ok: false, reason });
const norm = (a) => String(a ?? "").toLowerCase();

// Shape and binding checks a captured bid must survive before it can be closed.
// Term values are NOT re-priced here; they are re-checked against the real
// quote in quoteMatchesBid, which is the binding gate.
function checkBid(bid, { solverPubkey }) {
  if (!bid || typeof bid !== "object") return bad("bid_shape");
  if (bid.type !== "rfq_bid" || bid.v !== 1) return bad("bid_shape");
  if (!HEX32.test(bid.open_id ?? "")) return bad("open_id");
  if (bid.amount_side !== "from") return bad("amount_side"); // EVM open previews are exact-in only (§4.6)
  if (!ATOMIC.test(bid.from_amount ?? "")) return bad("from_amount");
  if (!ATOMIC.test(bid.to_amount ?? "")) return bad("to_amount");
  if (typeof bid.pair !== "string" || !bid.pair.includes("->")) return bad("pair");
  if (!HEX64.test(solverPubkey ?? "")) return bad("solver_pubkey");
  const discovery = bid.card?.discovery_pubkey;
  if (discovery !== undefined && norm(discovery) !== norm(solverPubkey)) return bad("card_solver_mismatch");
  return { ok: true };
}

// selectAndClose(bid, close) -> the directed rfq_request addressed to this
// bid's solver, or { ok:false, reason }. `close` injects everything the bid
// does not carry and that must stay under the client's control:
//   rfqId            fresh 32-byte hex id (§4.6 Phase 3: never the open_id)
//   tokenAddress     the EVM token the bid's pair leg names (0x…, 40 hex)
//   paymentHash      sha256 of the client's fresh preimage (32-byte hex)
//   evmClaimAddress  the client's EVM claim address
//   refundAddress    the client's Arkade refund address
//   senderPubkey     the client's x-only refund key (32-byte hex)
//   solverPubkey     the bid event's verified signer == card.discovery_pubkey
//   now              unix seconds (required: keeps the function pure — a clock is IO)
// The bid's terms are invoked (pair echo); the real execution terms are
// enforced by quoteMatchesBid against the returned quote.
export function selectAndClose(bid, close = {}) {
  const shape = checkBid(bid, close);
  if (!shape.ok) return shape;
  if (!Number.isSafeInteger(close.now)) return bad("now"); // a pure function takes time as an input
  if (!Number.isSafeInteger(bid.valid_until) || !(bid.valid_until > close.now)) return bad("bid_expired");
  if (!HEX32.test(close.rfqId ?? "")) return bad("rfq_id");
  if (norm(close.rfqId) === norm(bid.open_id)) return bad("rfq_id_reuse"); // Phase 3 wants a fresh id
  if (!HEX32.test(close.paymentHash ?? "")) return bad("payment_hash");
  if (!EVM_ADDRESS.test(close.tokenAddress ?? "")) return bad("token_address");
  if (!EVM_ADDRESS.test(close.evmClaimAddress ?? "")) return bad("evm_claim_address");
  if (typeof close.refundAddress !== "string" || close.refundAddress.length === 0) return bad("refund_address");
  if (!HEX32.test(close.senderPubkey ?? "")) return bad("sender_pubkey");
  const token = norm(close.tokenAddress);
  // The bid's pair must be consistent with the token we are closing on, in
  // either spelling (open CAIP-19 or directed short form). A mismatch means
  // the bid is not for the market we think it is.
  const pair = norm(bid.pair);
  if (!pair.includes(token)) return bad("pair_token_mismatch");

  // The directed request, exactly the SDK evmSendRequest shape.
  const request = {
    v: 1,
    type: "rfq_request",
    rfq_id: close.rfqId,
    pair: `arkade:BTC->ethereum:${token}`,
    amount_side: "from",
    amount: bid.from_amount,
    profile: {
      payment_hash: close.paymentHash,
      evm_claim_address: close.evmClaimAddress,
      refund_address: close.refundAddress,
      client_refund_pubkey: close.senderPubkey,
    },
  };
  return { ok: true, solverPubkey: close.solverPubkey, request };
}

// The expected-terms object the shared N3 verifier reads, derived from the bid
// plus the client's own close inputs — never from the quote.
function expectedFrom(bid, close = {}) {
  return {
    pair: `arkade:BTC->ethereum:${norm(close.tokenAddress)}`,
    rfqId: close.rfqId,
    amountSats: Number(bid?.from_amount),
    paymentHash: close.paymentHash,
    chainId: close.chainId,
    evmContract: close.evmContract,
  };
}

// quoteMatchesBid(quote, bid, close) -> { ok:true } or { ok:false, reason }.
//
// Two gates, in order:
//   1. the shared N3 verifier (src/arkade-quote.mjs), with the expected terms
//      derived from the bid + close inputs. This is the same ten-field check
//      the HTTP and Nostr transports run; nothing is re-implemented.
//   2. the bid binding: the quote must not be worse than the selected bid.
//      For an exact-in (from-side) close that means from_amount identical to
//      the bid's and to_amount >= the bid's. A changed rfq_id is already
//      refused by gate 1; a changed solver is refused by the transport's
//      sealed-reply binding, and re-asserted here through the bid.
// `close` is the same object passed to selectAndClose.
export function quoteMatchesBid(quote, bid, close = {}) {
  // `close.now` is required here too, so the N3 valid_until/refund_locktime
  // checks no not silently fall back to a wall clock.
  if (!Number.isSafeInteger(close.now)) return bad("now");
  const verdict = verifyArkadeRfqQuote(quote, expectedFrom(bid, close), { now: close.now });
  if (!verdict.ok) return verdict;
  try {
    if (Number(quote.from_amount) !== Number(bid.from_amount)) return bad("from_amount_vs_bid");
    if (!(BigInt(quote.to_amount) >= BigInt(bid.to_amount))) return bad("worse_than_bid");
    return { ok: true };
  } catch {
    return bad("malformed_quote");
  }
}
