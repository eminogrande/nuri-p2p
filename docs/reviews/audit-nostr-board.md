# Audit C · Nostr board, quotes and settlement

**2026-12-31 · Hold unattended funding from untrusted offers and quotes.** A valid
Seaport order can pay less than the displayed amount. The directed Arkade client
can fund without checking an acceptable price or a usable claim window. The
board proof can report success on a read-back with no Nostr signature.

Reviewed `origin/main` at `eaa3d8b`, including the relay harness from `96b12c9`.
The supplied checkout also contained `da7abc7`. References marked **N4** apply
only to that snapshot's open-RFQ driver, extended relay and tests. The two
snapshots have identical `src/`, board proof script and page. Upstream references
use `arkade-os/intent-solver@59e87dc` (abbreviated **solver** below). The
absolute imports at `scripts/arkade-client.mjs:18-21` matched the audited
verifier and transport byte for byte.

## What actually gets verified

The Nostr author signs a message. The maker signs the Seaport order. The
**taker** signs the HTLC quote. The maker's choice of taker becomes observable
at the BTC lock (`SCHEMA.md:63-80`). Those are three distinct authorities.

| Input and consumer | Signature, identity and time checks | Consequence |
|---|---|---|
| 38384 relay → `fetchIntents` → `fromNote` | `src/board.mjs:38-60,127-142` checks kind, schema, envelope expiry, method and body ID. No event ID, signature, pubkey or `created_at` verification. `fromFile` deliberately shares the unsigned parser (63-68). | Seaport verifies Base 8453, the contract, maker EIP-712 signature and order hash (`src/offer.mjs:108-138`, `src/settle-seaport.mjs:31-50`). The poster and the body's `by` remain untrusted. |
| 38385 relay → `fetchQuotes` → `fromQuoteNote` | `src/board.mjs:164-184`, `src/quote.mjs:65-118,134-147` check kind, first `e` if present, caller's intent, EIP-712 signer, expiry and heights. No Nostr ID, signature, pubkey or timestamp checks. | A valid taker signature is required. The request filter and quote method are not enforced locally. |
| Page relay or paste → `readOffer` → `inspect` | `index.html:164-207,302-332` passes only event content from the socket. It also accepts a bare body. It verifies the Seaport signer, network, contract, summary and shape, ignoring outer kind, ID, pubkey, time and signature. It skips body ID and expiry. | Listing hashes the order and filters signed end time. Inspection uses block time and checks status, counter and balances. Missing body ID and expired envelope both passed the extracted page parser and failed the module parser. |
| Signed order → `check`, `simulate`, `fill` | `src/fill.mjs:109-173` consumes no event. It rechecks the maker signature and signed times, compares the chain hash, status, counter, balances and allowances, then calls `fulfillOrder` statically before sending. `simulate` alone performs only the call. | A known fill, cancellation or counter change stops the normal path (`test/fill.test.mjs:67-81`). Concurrent fills still race. `scripts/prove.mjs:60-74` uses locally built notes with dummy outer fields. |
| HTLC and rail dispatch | `src/board.mjs:7-9,53-60`, `src/settle.mjs:14-25` dispatch by body method. HTLC registers on import (`src/quote.mjs:7`, `src/settle-htlc.mjs:105-135`). Fetch supplies no heights. With heights, a well-formed HTLC still returns `no_adapter_yet`. No maker proof is checked there. | Unknown methods fail closed. No route from a fetched HTLC or Arkade message to a Seaport fill was found. The separate BTC driver creates its own intent, quote and locks (`scripts/prove-swap.mjs:129-205`). |
| 24859 directed → `readRfqReply` | `src/arkade-rfq-nostr.mjs:34-48,62-95` checks kind, configured solver author, first recipient, `verifyEvent`, NIP-44 decryption, request ID and reply type. It ignores subscription ID on events and sends `since` only to the relay. | Signed time is authenticated, with no local age check. Fresh random request IDs in `scripts/arkade-client.mjs:126-145` limit replay. A signed old refusal decoded twice for one ID and failed for a different ID. Changing ID, sig, author or timestamp independently failed on JSON-decoded frames. |
| 24860 open → 24859 bids **N4** | `da7abc7:scripts/arkade-open-rfq.mjs:59-85,95-153` checks its own open and collected bids. The installed `@arkade-os/swap@0.1.22` (`solver:pnpm-lock.yaml:466`, `dist/chunk-4NHYDKQ4.js:411-445,470-506`) checks integer time and skew, deadline, recipient and open-event reference, ID/signature, decryption, request fields and duplicate IDs. | Bids are previews. The driver reports card verification as false. On main, `src/arkade-open-rfq.mjs:41-103,130-143` takes decoded objects only. Neither snapshot connects this selection to funding. |
| 38859 local card read-back | `scripts/publish-solver-card.mjs:45-53,80-100,166-215` pins the just-published ID, verifies the returned Nostr signature, author, kind, network, card signature, digest and contents. Exact ID covers the original timestamp. | A separate offline check reconstructed content from the committed `proofs/card-*.json` and verified the event and author. This checks the publisher's own card only. |

`nostr-tools@2.25.2` (`package-lock.json:281-283`, `lib/esm/pure.js:24-47,69-103`)
rehashes pubkey, timestamp, kind, tags and content and verifies the event against
that ID on fresh JSON. It checks numeric time, leaving freshness to the caller.
It caches verification on objects, so the negative checks above used wire JSON.

### Identity and disclosure

- `src/board.mjs:112-123,148-159` generates a fresh Nostr secret on each call unless
  supplied. Two posts of one intent and one quote produced three authors locally.
  The return value contains the event and relay results. No posting secret is
  persisted here. `scripts/prove-board.mjs:17-25` also creates a fresh EVM maker.
  The page uses the browser wallet and produces a copyable unsigned wrapper
  (`index.html:224-256`).
- Plaintext offers disclose maker, tokens, amounts, order, expiry and signature.
  Quotes link BTC claim key, EVM refund address, payment hash and deadlines
  (`src/settle-seaport.mjs:15-26`, `src/quote.mjs:45-60,120-131`). Signing does
  not hide those links. The normal builders expose no private key or preimage.
  Extra supplied fields are serialized too (P1).
- Directed Arkade uses the **wallet identity**. The client matches the derived
  pubkey to its wallet, encrypts the request and exposes the sender, recipient
  and timing (`scripts/arkade-client.mjs:126-145`, `src/arkade-rfq-nostr.mjs:18-27`,
  `solver:packages/solver-transport/src/relay/nostr.ts:49-61`). The card uses the
  solver wallet and advertises the configured loopback relay
  (`scripts/publish-solver-card.mjs:103-118,143-148`). **N4** uses a fresh key
  and public pair, side, amount, open ID and deadline, with no wallet profile
  (`da7abc7:scripts/arkade-open-rfq.mjs:59-63,95-104`).
- The BTC driver takes execution keys from the environment, writes all four and
  the preimage to a recovery note, and separately exports a public quote and hash
  (`scripts/prove-swap.mjs:58-83,260-285,371-386`). The Arkade client reads local
  wallet files and writes the preimage to a note and temporary copy
  (`scripts/arkade-client.mjs:26-41,136-139,177-189`). Both request 0700 directories
  and 0600 files on creation. `.gitignore:7` excludes `swaps/`. Actual file modes,
  contents, backups and key reuse are **unverified**. No swap files were opened.

## Verification record

Reviewer command on Node 22 with locked dependencies installed, from the repo root

```bash
node --test --test-concurrency=1 test/{board,quote,kind,local-relay,arkade-rfq-nostr,arkade-open-rfq,arkade-quote}.test.mjs
```

69 passed. `npm run check` passed. `npm test` with default, read-only Base RPCs
passed 135/135. `npm run test:contracts` passed 10/10 offline. Both page scripts
skipped for lack of Chrome. I ran `index.html:94-184` in Node with the installed
ethers 6.17.0, so browser execution with the page's 6.13.4 remains **unverified**.

I ran each guard removal separately against the named test file in a temporary
export of `eaa3d8b`, restored it and compared the files byte for byte. All 49
tests across those five files passed after restoration.

| Single removal | Test file under `test/` | Result |
|---|---|---|
| Seaport summary comparison, `src/settle-seaport.mjs:45-48` | `board.test.mjs` | 1 failed, 17 passed |
| Quote expiry, then timeout equality, `src/quote.mjs:96,98-100` | `quote.test.mjs` | Each run failed 1, passed 17 |
| Bid output floor, `src/arkade-open-rfq.mjs:138` | `arkade-open-rfq.test.mjs` | 1 failed, 5 passed |
| Expected author, then recipient, `src/arkade-rfq-nostr.mjs:39,40` | `arkade-rfq-nostr.test.mjs` | Each run still passed 4/4 |
| Offer `#m`, then quote `#e`, `src/board.mjs:129,169` | `local-relay.test.mjs` | Removing `#m` failed 1/3. Removing `#e` passed 3/3 |
| Nonlocal constructor refusal, `test/helpers/local-relay.mjs:130-132` | `local-relay.test.mjs` | Still passed 3/3 |

No public relay or real wallet was used. Nothing was deployed or settled.
Additional checks used synthetic signers, decoded fixtures, mocked sockets or loopback.
Actual loss, on-chain execution of edge cases and historical relay behavior are
**unverified**.

## Findings (annotated)

### C1 · Seaport can pay less than the displayed amount — blocker

- **Claim** A maker can sign a variable-price order that both readers present as a fixed swap.
- **Proof** `src/offer.mjs:80-105` builds fixed amounts. The reader compares only
  tokens and start amounts (`src/settle-seaport.mjs:35-50`). The page repeats
  that check, displays the start amounts and encodes both endpoints
  (`index.html:172-183,210-216,273,326-332`). The module checks balances at
  the start amounts and forwards the order (`src/fill.mjs:99-104,124-155`).
  A synthetic maker signed an offer with 1,000,000 starting units and 900,000
  ending units. Board, file and page parsers all accepted it. [Seaport's item
  models](https://docs.opensea.io/docs/seaport-models) specify interpolation over time.
- **Why** A taker can authorize the displayed payment and receive less. The maker
  signed both endpoints, so signer recovery and a successful simulation can both pass.
- **Decision** Require identical positive start and end amounts, ERC-20 items,
  supported order type and intended recipient before display, approval and fill.
  Test a correctly signed variable order on each leg.
- **Where** Both readers and the direct `fill` entry, which can bypass board parsing.

### C2 · Directed funding has no client price floor — blocker

- **Claim** The directed Arkade client can automatically fund a quote at any positive output.
- **Proof** `src/arkade-quote.mjs:15-22` checks input and positive output.
  `scripts/arkade-client.mjs:141-165,177-191` goes from the shared check through
  local covenant comparison to sending unless quote-only mode is selected.
  There is no local output floor. For the 500-sat fixture in
  `test/arkade-open-rfq.test.mjs:18-63`, changing only output to one atomic unit
  passed the shared verifier. `quoteMatchesBid` refused it at
  `src/arkade-open-rfq.mjs:134-139`. The client never invokes that function.
- **Why** A relay cannot rewrite a solver's signed ciphertext. A configured solver
  can itself quote a gross underpayment and the funding path lacks a price check.
- **Decision** Require an independently approved minimum output before funding.
  For a selected bid also enforce its floor for the same solver and market.
- **Where** Directed quote acceptance, before the wallet send. Keep unpriced requests quote-only.

### C3 · The Arkade quote check admits unusable settlement terms — blocker

- **Claim** A quote can pass before funding with no usable claim window or even
  without the EVM refund address needed to identify the lock.
- **Proof** `src/arkade-quote.mjs:23-30` bounds a height by constants and checks
  two wall-clock values against `now`. Separate fixture checks passed height 1,
  validity one second ahead and a missing `evm_refund_address`. The client derives
  the covenant but first encodes that address in `waitLock` **after** funding
  (`scripts/arkade-client.mjs:44-53,165-196`). Claim and resume check lock presence
  without requiring remaining blocks (`59-69,102-109,196-201`). Compare
  `solver:docs/rfq-protocol.md:820-837,1504-1521,1569-1607`.
- **Why** Late funding can leave the client waiting for a refund. Revealing the
  preimage close to the solver's refund height risks exposing it without final payment.
- **Decision** Validate and encode the exact lock inputs first. Check live height,
  conservative deadline ordering, observation time, a usable claim window and a
  maximum refund wait. Refresh validity before funding and the claim window before
  revealing, including on resume.
- **Where** Shared verifier and directed client. A valid Nostr signature alone cannot establish any of these conditions.

### C4 · The HTLC quote binds an ID but the ID does not commit to the deal — major

- **Claim** The verifier can accept the same taker proof against different prices,
  makers, methods or maker deadlines when given a different intent with the same ID and hash.
- **Proof** `src/quote.mjs:12-42,65-114` signs the ID, hash, BTC claim bytes,
  EVM refund address, two taker heights and validity in a constant chain-1
  domain. Amounts and assets are compared with the caller's object. The maker
  and method are absent. The driver uses the payment hash as ID and a placeholder
  proof (`scripts/prove-swap.mjs:146-157`). With fresh test keys, changing a
  signed destination or validity failed. Changing only the echoed amount failed.
  Changing that amount in both summaries passed with the original proof. Changing
  just the intent maker, method, or one still-safe maker deadline also passed.
- **Why** A maker retaining the original intent detects a changed summary. A
  reader reconstructing both sides from untrusted data cannot establish the
  taker's original bargain. This does not demonstrate a cross-rail spend.
- **Decision** Authenticate the maker's canonical terms, recompute their ID and
  have the taker sign that commitment. Include method, deployment, chain and asset
  IDs, amounts, both parties' destinations and relevant deadlines. Reject other
  methods before accepting a quote.
- **Where** HTLC intent and quote validation before enabling board funding.

### C5 · Repeat verification is possible after intent expiry and with too little time — major

- **Claim** The quote API supplies neither single-use funding authorization nor
  a guarantee that both locks can still be established.
- **Proof** `src/board.mjs:164-184` deduplicates by author and proof within one
  fetch only. Two loopback fetches each returned the quote. `src/quote.mjs:71-114`
  checks `validUntil`, omits intent expiry and compares the signer to `by`
  independently of the refund address. With valid signatures, separate checks
  accepted an expired intent, an empty BTC key, a signer distinct from the
  refund address and one remaining Base block. `src/settle-htlc.mjs:54-74`
  enforces positive time and the 4,800-second gap. `src/btc.mjs:47-58` rejects
  a short key later. The local driver checks the actual BTC key and initial gap,
  then checks the BTC output and remaining BTC blocks before the second lock
  (`scripts/prove-swap.mjs:175-195,332-364`). Its separate claim guard is at 448-474.
- **Why** A signed quote reserves no liquidity. A taker who never funds can tie
  up the maker's BTC until refund and cost fees. Multiple relays or restarts
  can present the same promise again. No duplicate funding was observed.
- **Decision** Validate both expiries, key format and refund role, refresh both
  tips and enforce a minimum usable interval before each lock. Record one accepted
  intent and reconcile existing locks before retries, independent of relay or poster.
- **Where** Before any board HTLC adapter or automated retry. Keep the current refusal.

### C6 · Open-RFQ selection loses part of the verified bid context — major

- **Claim** The close helpers alone cannot establish that the chosen bid,
  directed quote and intended market belong together.
- **Proof** `src/arkade-open-rfq.mjs:41-52,68-102` checks the card key only
  when supplied, looks for a token substring and rebuilds the direction.
  Missing card and reversed pair each passed selection. At 107-143 the quote
  check uses the supplied clock and compares inputs through `Number`. It
  accepted a changed expected solver, a missing settlement key, and distinct
  input strings 9007199254740992 and 9007199254740993. The last case exceeds
  realistic BTC amounts. An expired quote failed with current time and passed
  with the earlier selection clock. The directed transport does pin its
  configured signer (`src/arkade-rfq-nostr.mjs:39-44`). **N4** deliberately accepts a stub card
  (`da7abc7:test/arkade-open-rfq-driver.test.mjs:82-90`). The SDK checks card
  shape only (`@arkade-os/swap@0.1.22:dist/chunk-4NHYDKQ4.js:172-190`).
  The protocol requires the same solver at close and recommends matching
  settlement and transport keys (`solver:docs/rfq-protocol.md:585-586,754-764,802-814,842-844`).
- **Why** A caller can mistake a preview for an authenticated solver offer.
  The current driver stops before acceptance. A bid expires at selection, and
  the later directed quote has its own validity period.
- **Decision** Verify the inline card and its network, direction, transport and
  signer. Require exact original pair, side, input and open ID. Carry the selected
  signer into the pinned transport, validate the settlement key against the chosen
  policy, use exact units, generate a fresh request ID and refresh the clock.
- **Where** Before connecting open discovery to directed funding.

### C7 · Relay reads accept fabricated attribution and off-filter results — major

- **Claim** A relay can control unsigned metadata and which duplicate a reader
  keeps while preserving a genuine inner signature.
- **Proof** `src/board.mjs:99-105,127-141,164-182` collects events without
  checking the subscription and keeps the first accepted body per ID in relay
  array order. `src/settle-seaport.mjs:31-50` never matches `by` or `expiry`
  to the signed offerer and end time. A mock HTLC-only query returned Seaport.
  Reversing the relay array changed the accepted `by` for one order. A quote
  lacking tags and outer authentication passed when the supplied intent matched
  despite a different requested ID. See also `src/quote.mjs:134-144` and
  `index.html:302-316`.
- **Why** A relay can misattribute or suppress listings and bypass discovery
  filters. It cannot extend the signed order's lifetime or redirect signed
  consideration by editing the wrapper. Even a fresh valid Nostr wrapper
  establishes only who posted the order.
- **Decision** Verify fresh wire events before deduplication, including the
  event ID, signature, pubkey format, integer timestamp, acceptable skew,
  subscription, expected kind, required tags and request filters. Derive maker
  and expiry from signed terms or reject mismatches. Keep unsigned imports explicit.
- **Where** Module and page relay ingress. Preserve ordinary cross-relay distribution.

### C8 · Board proofs can pass on an unauthenticated echo — major

- **Claim** The proof checks a real inner order but cannot attest to publication
  of the recorded Nostr event, public reachability or durable storage.
- **Proof** `src/board.mjs:99-105,115-122` accepts an unrelated positive
  `OK` or any `EOSE` even during publication. `scripts/prove-board.mjs:31-35`
  uses dummy outer fields in dry mode. At 38-75 it combines aggregate acceptance
  with a fresh query, compares body ID, proof, amounts and maker, and writes the
  **outbound** event ID even on failure. It never checks a balance or attempts a
  fill. I ran the unchanged publish branch in a temporary directory with an
  in-memory WebSocket replacing all sockets. No repository proof was written.

  | Mock response on the two connections | Result |
  |---|---|
  | Matching acknowledgement and exact event | `PROVEN`, exit 0 |
  | Unrelated positive acknowledgement, original order without outer ID, pubkey, time or signature | `verifyEvent=false`, `PROVEN`, exit 0 |
  | Publication receives only `EOSE`, same unsigned return | `PROVEN`, exit 0 |
  | Inner proof removed, or read-back dropped | Both `FAILED`, exit 1 |

  All three files record 3/3 accepted. `proofs/board-5bf1411c62.json:8-16`
  records both read-back flags **false**. `proofs/board-cf666ced37.json:8-16`
  and `proofs/board-abaf3eae11.json:8-16` record both **true**. None retains
  signed event bytes, a kind, or per-relay read-back evidence. All were added
  at `98408a3` when `src/constants.mjs:24` named 38383. Commit `4608b64`
  moved offers to 38384. Their actual wire kind is **unverified**.
- **Why** A relay that saw the publication can return the order to this client
  alone and still get a green result. These summaries supply no independent
  evidence for today's 38384 or 38385, and no evidence of a swap.
- **Decision** Match the exact publication ID on positive acknowledgement,
  match the query subscription, verify the returned event and compare the
  published and returned IDs and content. Record signed public test events and
  per-relay outcomes. Label the result a round trip. Test lies and drops separately.
- **Where** Board transport and proof script. Preserve the historical failure.

### C9 · The loopback run is real, but important negative tests stay green — major

- **Claim** Current board tests use only loopback. Their assertions do not
  guarantee that subsequent tests or other socket constructors stay local.
- **Proof** `test/helpers/local-relay.mjs:43-46,68-89,115-140` defaults to
  127.0.0.1, verifies submitted JSON events and wraps this process's global
  WebSocket. `test/local-relay.test.mjs:16-30,42-65,92-129` passes the local URL.
  `strace -f -e trace=bind,connect node --test test/local-relay.test.mjs`
  showed one loopback bind and seven loopback connects only. The relay rejected
  a bad signature. With a non-networking constructor underneath the guard, all
  three configured public URLs were recorded and zero reached that constructor.
  **N4** separately traced one loopback bind and three loopback connects, 2/2
  tests passed. Its bidder imports `ws` directly and the driver runs in a child
  (`da7abc7:test/helpers/stub-open-rfq-bidder.mjs:12,54-58`,
  `da7abc7:test/arkade-open-rfq-driver.test.mjs:19-35`).
- **Why** The mutation results above show three blind spots. The guard test
  checks the URL predicate, inner quote checks hide a missing relay filter, and
  the stranger and solver return identical payloads
  (`test/arkade-rfq-nostr.test.mjs:71-75`). Losing solver pinning or the
  recipient check therefore leaves that suite green.
- **Decision** Exercise the guarded constructor with a harmless stub underneath,
  observe actual REQ frames, assert invalid events are refused and make wrong
  author and recipient fixtures observably distinct. Apply loopback enforcement
  to each test process and client used.
- **Where** Relay and directed transport tests. The standalone public board
  publisher is outside this guard.

### C10 · One malformed relay can suppress healthy results — major

- **Claim** Relay deadlines limit waiting time but leave event count, size and
  parse failures insufficiently contained.
- **Proof** `src/board.mjs:83-107,127-142` buffers every event, including past
  the requested limit, then calls `fromNote` outside a per-event catch.
  `src/settle-seaport.mjs:35` invokes a string method before checking the
  contract field's type. A healthy response plus a malformed contract field
  rejected the whole fetch with `TypeError`. The page also parses frames
  without a catch (`index.html:311-317`).
- **Why** A faulty relay can deny discovery across otherwise healthy peers.
  A relay can also drop results or end a query early. Silence cannot establish
  an empty market. Resource exhaustion was not load-tested.
- **Decision** Bound frames, bytes and events locally, validate shapes before
  using fields and isolate errors per event. Distinguish incomplete reads from
  an empty result.
- **Where** Both board consumers and the common relay reader.

## Must-haves

1. **Before taking untrusted Seaport orders**, enforce the displayed trade on
   both signed legs and reject conflicting maker or expiry metadata (C1, C7).
2. **Before funding directed Arkade quotes**, enforce price, complete lock
   inputs and live settlement windows, including the last check before revealing
   the preimage (C2–C3). Require authenticated selection for open bids (C6).
3. **Before enabling HTLC board execution**, bind both signatures to the same
   deal and enforce one funding decision, usable keys and current deadlines (C4–C5).
4. **Before claiming authenticated discovery or proof coverage**, verify and
   bound relay inputs, correlate acknowledgements and read-backs, and require
   negative tests to fail on removal of the relevant guards (C7–C10).

## Parked

Each minor item is a proposed follow-up. No code or proof was changed.

| ID and claim | Proof | Why and recommended decision |
|---|---|---|
| P1 · Extra fields become public | `src/board.mjs:13-30`, `src/quote.mjs:45-54,120-129`, `scripts/prove-board.mjs:14-15,65-71` | No actual secret leak confirmed. Before accepting mixed wallet objects, allowlist public fields and redact credentials or private relay URLs in saved evidence. |
| P2 · Quote indexing differs from documentation | `SCHEMA.md:76`, `src/constants.mjs:22-27`, `src/quote.mjs:10,120-129`, [NIP-01 tags and kinds](https://github.com/nostr-protocol/nips/blob/master/01.md#tags) | The schema says 38384, code emits 38385 without a `d` tag and uses an intent ID for `e`. Reused authors risk replacement or indexing differences. Specify and test the wire convention before interoperability claims. |
| P3 · The harness retains events by ID | `test/helpers/local-relay.mjs:68-89`, `da7abc7:test/helpers/local-relay.mjs:81-103` | It models neither addressable replacement nor ephemeral retention rules. Add lifecycle cases before relying on replay behavior outside the harness. |
| P4 · The page live check measures presence | `scripts/page-live.mjs:41-74`, `scripts/page-smoke.mjs:71-96` | Expiry on one relay and any listing on the page need not describe the same order. Compare a verified ID and add module/page parity cases. |
| P5 · Two “offline” checks require RPC | `src/fill.mjs:109-118`, `test/fill.test.mjs:53-65` | With `NURI_P2P_RPC=http://127.0.0.1:1 npm test`, both failed at `connect` (129 passed, 4 skipped). Run supplied-time checks first or inject a provider that fails on any RPC. |
| P6 · Directed transport freshness depends on unique request IDs | `src/arkade-rfq-nostr.mjs:34-45,78-95`, `scripts/arkade-client.mjs:126-145` | Fresh IDs limit ordinary replay. Check local skew, subscription and recipient cardinality before allowing request reuse or retries. |
| P7 · The RPC chain probe trusts the configured network | `src/fill.mjs:27-39`, `ethers@6.17.0:lib.esm/providers/provider-jsonrpc.js:331-336,397-408` | The static provider reported 8453 with zero RPC calls in isolation. Other probes check code and counter. Verify endpoint chain ID explicitly and check the sending wallet's network when widening provider support. |
| P8 · Simulation ignores a false result | `src/fill.mjs:12,151-156,166-172` | A mock returning ABI-encoded false yielded `ok=true`. Whether the deployed contract can do so is **unverified**. Require true and cover the return value alongside reverts. |

## Verdict

**Hold untrusted automated settlement.** The inner signatures and chain checks
give real protection, and the observed harness runs stayed on loopback. The
board proof establishes at most a round trip of a signed order. It does not
justify trusting a relay, enabling an HTLC adapter or funding a selected bid.
