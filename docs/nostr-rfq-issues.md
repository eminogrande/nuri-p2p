# Nostr RFQ: issues after the review round

Reviewed by 11 workers (one per issue) against the pinned upstream and this repo,
2026-12-30. The list below is the adjusted version. One goal per issue.

## Batch 1 — the two buses meet over Nostr

| # | issue | goal | verify |
|---|---|---|---|
| N2+N9 | Directed RFQ over Nostr with a persistent key | Our solver boots in relay mode (config only) and the nuri client publishes `evmSendRequest` as NIP-44 kind 24859 to the solver pubkey and reads the `rfq_quote` back | A probe request over a local relay succeeds; the client publishes with the wallet-derived key (`deriveNostrIdentity`), not a throwaway key |
| N3 | Shared quote verifier | One exported `verifyArkadeRfqQuote(quote, expected, { now })` returning `{ ok, reason }`, holding exactly the ten checks the HTTP client does today; called by the HTTP client and the Nostr client | Mutation table: one case per field, each refused with a distinct reason, both transports call it |
| N10 | Local relay harness for the board | An in-process NIP-01 relay on 127.0.0.1 for `publish`/`fetchIntents`/`publishQuote`/`fetchQuotes` so tests never touch public relays | A test publishes a signed intent and quote and fetches them back over the local relay; no `wss://` host is contacted |
| D1 | Reverse-direction observation lag | Find why the pinned receive corridor observes the Base lock ~15 min after the quote expires, on our Base config | A report with the cause and the exact fix, on paper, before any code |

## Batch 2 — discovery

| # | issue | goal | verify |
|---|---|---|---|
| N1b | Publish the version-1 EVM card | A signed, relay-accepted kind-38859 event, version 1, carrying the Base USDC market, with the EVM market actually included | A client reads the card from the relay and validates it |
| N4 | Open RFQ client-side | One `scripts/` driver that publishes an `rfq_open` and collects ≥1 decrypted bid; no `src/` change | A live test against our own solver in relay mode |
| N5 | Select a bid by directed close | Pure `selectAndClose(bid) -> directedRequest` plus `quoteMatchesBid(quote, bid)` | Fixture tests, no relay |

## Batch 3 — the nuri board speaks Arkade

| # | issue | goal | verify |
|---|---|---|---|
| N8 | Arkade method on the board | New `src/settle-arkade.mjs` registering `arkade-rfq-1`; parse does static refusals only; imported by the board | Unit test: registration, round trip, per-reason refusals |
| N6 | Intent to open RFQ | Pure `intentToOpenRfq(intent, now)` mapping a validated intent to a kind-24860 payload | Fixture test against the `RfqOpen` schema |
| N7 | Arkade bids on the board | No separate issue: merge into N3/N8 and ship with them | n/a |
| N11 | Schema section | Trust note (operator cosigning) lands first; method reference lands after N8 | `SCHEMA.md` diff plus `npm test` green |

## Deferred on purpose

| # | issue | why | when |
|---|---|---|---|
| N1-d | Discovery client resolves the EVM market via `@arkade-os/solver-discovery` | the pinned client drops EVM markets and the reference card publisher omits them; a local pin is the interim | after upstream fixes the projection or an explicit local-pin decision |
| N4-s | Solver answers open RFQs in relay mode | split out of N4; the solver-side readiness (relay mode + card with the Base USDC market) is unverified | when the client side lands |
| N12 | Refund path and reverse direction on mainnet | not proven; needs the observation-lag fix from D1 | after D1 + replay |

Sequencing: Batch 1 (N2+N9, N3, N10, D1), then Batch 2 (N1b, N4, N5), then Batch 3 (N8, N6, N11).
N7 is not dispatched separately. The discovery-client half of N1 is deferred until upstream or a local-pin decision.
