# Open requests for Arkade BTC ↔ Base USDC

A requester needs a shared relay and a local price floor. Any solver on the relay
can bid. Only the selected solver sees the wallet's directed request. Anyone on
the relay can see the pair, amount, time and ephemeral public key in the open request.

## Review without funding

Use Node 22, the installed dependencies and the [pinned solver build](stranger-guide.md#install-both-checkouts).
Run this as often as needed. The relay is in memory. All spending calls go to test
wallets and RPC stubs. The driver tests skip if the pinned build is missing, so
check the skip count.

```bash
node --test --test-concurrency=1 test/arkade-*.test.mjs test/evm-htlc.test.mjs
```

For a rehearsal, start the existing test relay on the shared host in a separate terminal.

```bash
node --input-type=module -e "import {startLocalRelay} from './test/helpers/local-relay.mjs'; console.log((await startLocalRelay({port:7777})).url)"
```

## Answer and advertise

Set `NOSTR_RELAY` in each terminal, for example `export NOSTR_RELAY=ws://127.0.0.1:7777`.
Use a common reachable `wss://` endpoint across machines. The URL is public in a
card. Credentials, query strings and fragments are rejected. Only use a relay
you intend to publish to. A public solver can receive real requests from strangers.

On the answerer's host, use its own [private config and wallet](stranger-guide.md#create-your-wallets-and-config).
Reconcile outstanding swaps and stop any other daemon for that wallet first.
The pinned solver owns bidding, directed quotes and settlement in one process.
This command selects its Nostr relay mode in memory and leaves the config intact.

```bash
cd /root/nuri-p2p
export SOLVER_CONFIG="$PWD/swaps/solver-bob.config.json"
node --experimental-eventsource scripts/arkade-answer.mjs
```

Wait for `relay ingress open` and `open-RFQ bidding on`. Keep the solver running.
A newcomer can advertise with the same config and relay in another terminal.

```bash
SOLVER_CONFIG="$PWD/swaps/solver-bob.config.json" node scripts/publish-solver-card.mjs
```

The publisher derives the configured wallet's discovery identity. It checks relay
acceptance, then reopens the connection to verify the kind 38859 event, its
`d=bitcoin` tag, the signed v1 card and the Base USDC market. The pin's automatic
advertisement omits EVM markets, so this command publishes the EVM card separately.
[Public read-back on nos.lol](../proofs/card-2471122092e6b72f42a3ca69aec4737092d519a52723f9f77edc7cc19170a0ac.json)
proves acceptance and retrieval at test time. It says nothing about current inventory,
continued operation, independent discovery or public settlement.

## Request and select

To see bids without opening a wallet, use one of these commands in the repo.
Both use a fresh key. Neither can fund a swap.

```bash
SATS=330 node scripts/arkade-open-rfq.mjs
DIRECTION=receive USDC_UNITS=164600 node scripts/arkade-open-rfq.mjs
```

For an executable quote, [install the current clients and verify all three hashes](roundtrip-run.md#install-and-verify).
Older clients can ignore new flags and spend directly. Link the driver into the same
solver checkout so Node resolves its helpers from this repo. If the link exists,
verify its target. Set your own Base RPC and local order-margin policy.

```bash
cd /root/arkade-solver
ln -s /root/nuri-p2p/scripts/arkade-open-rfq.mjs nuri-open-rfq.mjs
export SOLVER_CONFIG=/root/nuri-p2p/swaps/solver-alice.config.json
# On your own machine also export:
#   export NURI_REPO="$HOME/nuri-dave/nuri-p2p"       # the open-RFQ driver reads $NURI_REPO/swaps/arkade.json
#   export ARKADE_SOLVER_DIR="$HOME/nuri-dave/arkade-solver"
#   export NURI_AGENT_ROLES='{"dave":{"role":"dave","evmKey":"DAVE_EVM_KEY"}}'
unset SOLVER_NOSTR_PUBKEY QUOTE_ONLY
```

Each command opens a new auction, selects the highest eligible output and requests
a fresh quote. The examples use illustrative floors. Set your own. With `--open`
alone the client stops after the funding checks, before saving a note or spending.
A directed quote can still consume solver capacity.

```bash
NURI_MIN_USDC_UNITS=160000 node --experimental-eventsource nuri-swap.mjs 330 --agent alice --open
NURI_MIN_SATS=330 NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 \
  node --experimental-eventsource nuri-receive.mjs 164600 --agent alice --open
```

**Funding is real.** Add `--fund` to an `--open` command only when ready to spend.
This starts a new auction. To select a specific signer, set `SOLVER_NOSTR_PUBKEY`
to its 64-character lowercase public key. If that signer does not qualify, the
client stops. An unpinned request needs no solver address or key. Use separate
wallets for the two parties. The receive example waives Bitcoin settlement and
confirmations for a preconfirmed payout. The pinned solver funds by offchain
send. **Do not fund with a [strict Bitcoin minimum](arkade-swap.md#bitcoin-depth-on-receive)
against that solver.** A preview cannot establish how the covenant will be funded.

## What the clients check

**Ranking rule.** For the exact input, take the largest eligible net output
(`to_amount` after the solver's fees). Compare integer USDC units on send and
sats on receive. The floor is inclusive. For example, 160,000 beats 155,000
units for 500 sats. At a floor of 155,001 only the first qualifies. A signer
pin narrows eligibility even when another solver pays more. For equal outputs
the pinned SDK orders by solver public key, then event ID. Relay arrival order
doesn't decide between solvers.

1. A kind 24860 open request has a five-second window. The pinned SDK collects
   sealed kind 24859 bids and ranks the best offer from each solver. The driver
   independently checks the signatures, single recipient and event reference,
   NIP-44 plaintext, exact integer terms, pair, expiry, signed inline card, market
   and bounds. It excludes self-bids, under-floor bids and any unwanted signer.
2. The wallet sends the selected signer a new kind 24859 request. The SDK request
   must match the bid mapping, including numeric sats and string USDC units.
   A changed signer, amount, payment hash, market or worse price stops the swap.
   Bid validity bounds selection. The directed quote sets the funding deadline.
3. Both clients use the [direct funding and disclosure gates](arkade-swap.md#client-checks-and-limits).
   A missing deployment check, unreadable lock, insufficient price or unsafe
   deadline stops spending. After funding, an unproven counter-lock stops disclosure.
   The first lock may still require [recovery](roundtrip-run.md). Keep the private
   note. Never infer a refund or claim from a timeout or from a cleared mapping alone.

The bid must outlive both the collection window and selection. The SDK can
discard expired replies before they reach the proof. Among the candidates
that remain, `rankedBest` identifies the first bid with every check marked
`ok`. If none qualify, the client stops before requesting a directed quote.
If the selected solver refuses or worsens the price, the client stops too.
It never funds a runner-up automatically.

**Losing bids.** The pinned solver [previews the price](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-app/src/ops/openRfq.ts)
and [records the bid in memory](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-app/src/admin/bids.ts).
Only the selected signer receives the directed RFQ ID and payment hash.
An unselected preview expires at `valid_until` without a swap row, reservation
or cancellation transaction. An unused *directed quote* is different. It
can tie up capacity until its own deadline, even without funding.

## Two requests at once

On 2027-01-01, two agents each offered **330 sats** for Base USDC in the
same five-second window. They repeated the test on a public relay. All four
swaps used mainnet funds. Both bidders answered each request on each relay.
The driver pinned the intended peer, and the requester excluded its own bid.
The [run record](../proofs/roundtrip-open-concurrent-summary.json) includes
the open and directed IDs, both legs’ transactions, fees and capacity checks.

| Relay and UTC window | Requester → solver | USDC units paid | Round and client proof |
|---|---|---:|---|
| Loopback 00:35:45–50 | Alice → Carol | 163,010 | [Round](../proofs/roundtrip-open-1798763738580-54217-1-alice.json) · [Swap](../proofs/arkade-swap-4aa181f60063.json) |
| Loopback 00:35:45–50 | Bob → Alice | 163,010 | [Round](../proofs/roundtrip-open-1798763738598-54218-1-bob.json) · [Swap](../proofs/arkade-swap-7ffaa98c02c7.json) |
| nos.lol 00:39:07–12 | Alice → Bob | 162,779 | [Round](../proofs/roundtrip-open-1798763939854-57851-1-alice.json) · [Swap](../proofs/arkade-swap-5391221cef70.json) |
| nos.lol 00:39:07–12 | Bob → Alice | 162,779 | [Round](../proofs/roundtrip-open-1798763940443-57852-1-bob.json) · [Swap](../proofs/arkade-swap-b9ecd0992629.json) |

Alice answered while requesting in both tests. Bob did the same on nos.lol.
Both Base locks were live together at block 77,867,068 on loopback and
77,867,930 on nos.lol. Every lock cleared by claim. The two public bids
selected at 162,776 units each improved by three units at close.

To check the saved evidence offline, run `node --test test/arkade-roundtrip.test.mjs`.
For each round, match `openRfq.rankedBest` to the bid ID and its `openId`
to `openRfq.open.payload.open_id`. Check the selected signer, directed `rfqId` and
`paymentHash` against the swap proof and the solver row. The open event ID,
open payload ID and directed ID are three different values. The driver
watches the open event printed by its own client, then takes only the proof
with its recovery note’s filename. Other rounds can finish in either order.

**No answer.** With the bidders offline, [Alice’s public request](../proofs/roundtrip-open-1798763675024-53099-1-alice.json)
reached `bidsUntil` with zero bids. Even with `--fund` the client stopped
before sending a directed request. No new note or swap row appeared. Balances,
allowances and nonces stayed unchanged. A second Base RPC found no v6
`Lockup` events across blocks 77,866,170–77,866,615, covering both attempts.
The driver reports `lockLive: null`
because it never obtained terms for a lock. A timeout *after* funding needs
[separate reconciliation](roundtrip-run.md#if-a-round-stops).

These runs used known peers on one host. They establish two concurrent sends.
Discovery by strangers, concurrent receive, larger groups and Bitcoin finality
remain unverified. A public relay sees request metadata. Both legs still rely
on hosted services. The [receive waiver](arkade-swap.md#client-checks-and-limits)
is unchanged.

## Sizing a busy solver

Budget each solver separately. For a new send, require

```text
maxExposedSats ≥ committed sats across corridors + pending reservations + new input sats
```

For several simultaneous quotes add their sizes once each. The pin reserves
[input sats on send](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-corridors-evm/src/send/evmOrchestrator.ts#L851-L860)
and [payout sats on receive](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-corridors-evm/src/receive/evmOrchestrator.ts#L459-L469).
Budget gross sats for receive because the stored row counts the gross amount.
Count a reservation only until its row takes over. Allow for unused directed quotes,
funded swaps and older nonterminal rows. An indicative bid takes no slot.
The [admission check](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/admission.ts#L60-L85)
is per process. Use one solver daemon per wallet. Check inventory, spendable
change and gas separately. A higher limit increases the amount at risk.

- Carol’s 1,000-sat limit filled with two unused 335-sat quotes and one
  funded 330-sat send. Another 330 would have required **1,330 sats**.
  Both original locks were live during Bob’s extra auction. Carol still
  bid, then refused the directed request with `exposure_cap`. No new swap
  row appeared and Alice’s funded swap completed. The live probe used `--open`
  alone. The relay test repeats the refusal with `--fund` and simulated wallets.
- The [EVM store](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-corridors-evm/src/db/evmSwapStore.ts#L180-L191)
  sums [nonterminal rows](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/evmSwapState.ts#L25-L59).
  Carol’s total fell to **670** at `claimed`, well before refund expiry.
  Both unused quotes had 900-second validity. One was a single unit worse
  than the bid and the client refused it. It still occupied a slot. The
  watcher marked each expired row `refused`. The total fell to **335** at
  00:50:25 UTC and **0** at 00:50:26.
- Alice and Bob each had a 100,000-sat test limit. During the public run,
  Alice went from 0 to 330 and back to 0. Bob went from 335 to 665 and
  back to 335. His [previously refunded swap](../proofs/roundtrip-8-alice.json)
  still had a nonterminal solver row. With that baseline, even three
  simultaneous 330-sat sends would need **1,325 sats**.

For a private rehearsal, use separate client wallets, a single shared relay
and [three-agent wiring](roundtrip-run.md#third-solver-drill). Run one
`ROUNDS=1` driver process per requester with a one-entry `PLAN_JSON` naming
its solver. Use `DRY_RUN=1` sequentially first. Check combined outflows
without relying on either incoming claim. The driver projects one plan at a
time. Only after approving both real spends, start both `--open --fund`
processes together. If either fails, let any funded peer finish and stop
before starting another round. Never repeat a funded request or auto-refund.

## Two competing solvers on mainnet

On 2026-12-31 Alice requested Arkade sats for **164,659 Base USDC units**
(0.164659 USDC) on a loopback relay. She set a floor of 331 sats with no
signer pin. Both bids passed every check on the same request.

| Solver | Receive fee | Net bid | Outcome |
|---|---:|---:|---|
| Carol | 0 bps | 334 sats | Received the only directed RFQ and settled |
| Bob | 50 bps | 332 sats | Bid expired at 23:16:12 UTC without a swap row |

The [client proof](../proofs/arkade-receive-e7af0eecd5c3.json) identifies
the selected bid. The [round record](../proofs/roundtrip-open-1798758934679-1-alice.json)
includes the five transaction IDs, amounts, fees, solver transitions,
contract reads and two separate unfunded refusals. Alice approved and
[locked](https://basescan.org/tx/0x2ed91feafa8e0ce7c1181bf4837c03cd5627f87d6467a5229d421c6f17abc119)
the exact input, claimed the Arkade payout and Carol
[claimed the USDC](https://basescan.org/tx/0xa5effe46a3e4c877df0b77443859ac66b1765a71f7fe77585d2104c0c54da744).

Bob's swap rows, event counts, committed sats and wallet balance were
unchanged across 161 samples spanning the request, expiry and settlement.
His existing 335 committed sats predated this request. Neither EVM table
matched the open ID, directed ID or payment hash. The only v6 lock for the
payment hash named Carol. With the same terms and Bob as claimant,
`swaps(key)` was false at every sampled block, including while Carol's
lock was live. Both keys were clear after the claim. See the
[verification steps](roundtrip-run.md#verify-competition-on-the-private-relay).

## Third solver evidence

On 2026-12-31 Carol joined with fresh keys and the example 1,000 sat cap.
She was the only bidder on a loopback relay. Each requester verified her
signed bid and pinned her discovery key for the directed close. Both Base
locks cleared by claim. Her [signed card](../proofs/card-35b22b7191d4a0749071a569a96f8c9dd8a69370bc6b15b8e3ce58f7345da1bb.json)
was published and read back separately on nos.lol.

| Requester | Paid | Received | Evidence |
|---|---|---|---|
| Alice | 330 sats | 163,694 USDC units | [Round](../proofs/roundtrip-open-1798757287371-1-alice.json) · [Swap](../proofs/arkade-swap-49681cc5eec6.json) |
| Bob | 166,131 USDC units | 334 sats | [Round](../proofs/roundtrip-open-1798757383697-2-bob.json) · [Swap](../proofs/arkade-receive-5f1038c51340.json) |

The [run record](../proofs/roundtrip-open-carol-summary.json) includes
funding IDs, approvals, fees and final balances. See [Carol's setup](stranger-guide.md#join-as-a-new-solver-on-an-existing-host)
and the [private host drill](roundtrip-run.md#third-solver-drill) for the commands.

## Two-agent evidence

The [2026-12-31 run record](../proofs/roundtrip-open-summary.json) includes the
unfunded checks with each agent requesting both directions, the refusals and
the two swaps that settled. Alice selected Bob for both funded steps.

| Direction | Alice paid | Alice received | Evidence |
|---|---|---|---|
| Send | 330 sats | 0.162049 USDC | [Round](../proofs/roundtrip-open-1798741339461-1-alice.json) · [Swap](../proofs/arkade-swap-97c2f33a1e82.json) |
| Receive | 0.164167 USDC | 335 sats | [Round](../proofs/roundtrip-open-1798742128631-2-alice.json) · [Swap](../proofs/arkade-receive-3bec1eea47b9.json) |

Two lower directed quotes and one rate limit stopped before spending. The
operator resumed only the unfunded return step after the rate window reset.
Both v6 locks cleared by claim. Neither swap required a refund. In this earlier
test one of the two live bids was the requester's own and was excluded.

On the private test host only, use the [round-trip wiring and float checks](roundtrip-run.md#check-the-float).
The harness pins the other local solver to associate each proof with its database
and checks installed clients. The standalone requester above has no such restriction.
These two steps form one out-and-back test with Alice requesting both directions.

```bash
cd /root/nuri-p2p
export ROUNDS=2 PLAN_JSON='[{"dir":"send","client":"alice"},{"dir":"receive","client":"alice"}]'
export NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1
DRY_RUN=1 node scripts/arkade-roundtrip.mjs --open
```

The dry run checks balances and configuration. It does not open an auction.
After reviewing the live risk, `node scripts/arkade-roundtrip.mjs --open --fund`
executes the plan. The harness derives floors with its existing price tolerance
unless you supply higher or lower explicit floors. It projects each step against
current balances. Check [capacity](#sizing-a-busy-solver) before every run.
Three outstanding dust quotes can use almost the entire 1,000-sat example cap.

The pin also [limits directed quotes](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/rateLimit.ts#L23-L27)
to five per requester per 15-minute window. A checked quote and a quote rejected
for worse terms each use a slot. If you see `rate_limited`, wait for the window
to reset. Inspect the records and the live lock before any retry. If the first
step settled and the second was refused before funding, `START_ROUND=2` with
the same plan requests only the second step.

Look for `proofs/roundtrip-open-<run>-<step>-<client>.json` and its summary, plus
`proofs/arkade-{swap,receive}-<hash>.json`. A successful step requires both Base
receipts with matching payment-hash events, both Arkade transaction IDs, a
claimed solver row and a fresh v6 read showing the lock has cleared.
A refusal stops the plan. A live or unreadable lock needs review.
The driver never submits a refund.
