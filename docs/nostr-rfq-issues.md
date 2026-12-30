# Nostr RFQ: issue list for discussion

Not dispatched. One goal per issue, one PR each. Discuss first.

| # | goal | done when | out of scope |
|---|---|---|---|
| N1 | Our solver is discoverable on Nostr | `lnswap card` publishes a kind-38859 card, version 1, with the Base USDC market, and a `@arkade-os/solver-discovery` client resolves it from the relay | any change to the solver, EVM side untouched |
| N2 | A client can send a directed RFQ over Nostr | a request sealed with NIP-44 on kind 24859 reaches our solver's relay ingress and gets an `rfq_quote` back | funding, claiming |
| N3 | The client verifies a Nostr quote exactly like an HTTP quote | one verification function serves both transports and refuses the same list (pair, rfq_id, amounts, hash, chain, contract, timeouts) | new client features |
| N4 | A client can broadcast an open RFQ | an `rfq_open` on kind 24860 is published and at least one solver answers with an `rfq_bid` | selection, funding |
| N5 | The client selects a bid by directed close | a chosen `rfq_bid` is followed by a directed `rfq_request` to that solver, and the resulting quote is the one funded | open-RFQ policy, price ranking |
| N6 | A nuri intent can be published as an open RFQ | an intent on kind 38384 appears as `rfq_open` on the Arkade bus with the same pair and amounts | the reverse direction |
| N7 | An Arkade bid can be ingested as a nuri quote | an `rfq_bid` becomes a kind-38385 quote that `verifyQuote` accepts or refuses | selection logic |
| N8 | The board can parse an Arkade method | `settle: "arkade-rfq-1"` registers with `{ id, parse, describe }` and refuses what the client refuses | execution |
| N9 | NIP-44 uses a persistent key | the client and the solver derive their Nostr key from the wallet mnemonic; no throwaway key per publish | key rotation |
| N10 | A local relay proves the round trip | a test runs request, quote, bid and close against a local relay with no public relay involved | public relays |
| N11 | The schema documents the method | `SCHEMA.md` gains an Arkade method section and a trust note about operator cosigning | any behaviour change |

Sequencing: N9 and N10 first (they make the rest testable), then N2 and N3, then N1, then N4 and N5,
then N6 to N8, then N11.
