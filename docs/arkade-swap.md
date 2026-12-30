# Arkade ↔ EVM: how it works, how to run it, what is proven

Two agents recorded the following `arkade:BTC → USDC on Base` swaps on mainnet on 2026-12-30.
These runs predate the client checks below.

| swap | sats | USDC | covenant funding | Base lock | Base claim | Arkade claim |
|---|---|---|---|---|---|---|
| 1 | 500 | 0.242655 | `aadaa1a3…fe6002` | `0x3a7aadde…d5acd` (block 77234677) | `0x2d04f7cf…36398` (block 77234731) | `f791bdee…135fc` |
| 2 | 330 | 0.160140 | `a09d06d5…01c491` | key `0x011879d6…c826d8` | `0x1b520678…a203a8` (block 77311469) | automatic |

Proof files: `proofs/arkade-swap-45978f9d14ab.json`, `proofs/arkade-swap-d4352cb6a710.json`.
Contract: Boltz `ERC20Swap` v6, unmodified, deployed by us at
`0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B` (`proofs/erc20swap-v6-deploy.json`).

## The swap, step by step

1. **Client** picks a fresh 32-byte secret `P`, sends `payment_hash = sha256(P)` in an RFQ request:
   pair `arkade:BTC->ethereum:<USDC>`, amount in sats, its EVM claim address, its Arkade refund
   address, its x-only refund key.
2. **Solver** quotes: `solver_pubkey`, `refund_locktime`, `valid_until`, `to_amount` in USDC units,
   and a profile with `lockup_address`, `receiver_pk_script`, `evm_timeout_block` (a Base block
   height), `evm_refund_address` (the solver's), `min_confirmations`, `min_age_seconds`.
3. **Client** derives the Arkade covenant itself from the binding fields plus its own data (server
   key from its own connection, emulator key from its own fetch, its own refund script, its own
   delay ladder) and **byte-compares** the address with `lockup_address`. A mismatch means refuse.
4. **Client** writes a recovery note (secret, terms, addresses, key references) to gitignored
   `swaps/`, mode 0600, and only then funds the covenant it derived.
5. **Solver** observes the funded covenant and locks the USDC in `ERC20Swap` on Base, with
   `claimAddress = client`, `refundAddress = solver`, `timelock = evm_timeout_block`.
6. **Client** computes the swap key itself —
   `keccak256(abi.encode(preimageHash, amount, token, claimAddress, refundAddress, timelock))` —
   waits for `swaps(key) == true` plus depth and age, then calls
   `claim(preimage, amount, token, refundAddress, timelock)`. Submission already exposes `P` to the RPC.
7. **Solver** reads `P` from the `Claim` event, verifies it against the payment hash, and claims the
   Arkade covenant.
8. A timeout allows a refund. Someone must still submit it. A v6 claim can race that refund.

## Client checks and limits

**Hold new funding.** These changes have offline tests. The client scripts installed elsewhere
can differ from this checkout. See [Audit B](reviews/audit-arkade-scripts.md) for the open locks.

| Client | Required minimum net output | Source of the refund account |
|---|---|---|
| BTC → USDC, `nuri-swap.mjs <sats>` | `NURI_MIN_USDC_UNITS` in millionths of USDC | Solver's quoted `evm_refund_address` |
| USDC → BTC, `nuri-receive.mjs <units>` | `NURI_MIN_SATS` in sats | Local request and the account that sends the lock |

**Receive is off by default. The opt-in deviates from requirement 6.** Owner acceptance
is pending. Every receive invocation, including an alternating flow's receive round,
requires exactly `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` in addition to the minimum.
This accepts indexer-reported spendability and age only. A payout can stay
[preconfirmed](https://docs.arkadeos.com/wallets/advanced/settlement) through submission.
There is **no independent Bitcoin or L1 confirmation depth** for that output. Counting
Base blocks measures observation time. Independent depth would require additional SDK
evidence outside this repository. Send has no such exception.

Supply a positive decimal integer for that invocation. There is no default floor. The clients
check the quote, x-only solver key, both Taproot scripts, derived covenant and five-argument
calldata. Before approval or funding they read Base chain ID 8453, the [v6 deployment](../proofs/erc20swap-v6-deploy.json)
runtime hash and version, nonempty and nonzero Base USDC code and six decimals, and compare the exact key with
`hashValues`. The deployment proof's key vector uses a synthetic token. The live Base
USDC address comes from [the token constants](../src/constants.mjs#L13-L16).
The ABI and source pin live in `src/abi/`. The vendored contracts and Forge tests cover v3.

Both clients accept complete HTTP quotes with status 200 or [the pinned solver's 201](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-transport/src/http/server.ts#L108).
They refuse redirects, pending or partial responses, content ranges, and invalid JSON.
For HTTP quotes, directed Nostr replies and raw indexer pages, Node 22 checks the
original numeric tokens. Only exact, nonnegative safe integers in decimal integer
notation pass. A fractional value that rounds to an integer still fails. Token-unit
amounts and the indexer's sats amount retain their separate decimal-string checks.

**Adoption prerequisite. The private `swaps/recover.mjs` is unusable with this revision
until migrated.** Replace its line 6 as shown below. Leave its one-argument call on
line 16 unchanged. The shared `swapKey` throws without an explicit version. The tracked
[proof driver](../scripts/prove-swap.mjs#L206) already uses the v3 wrapper.

```diff
-import { refundTx as evmRefundTx, isLocked, swapKey } from "../src/evm-htlc.mjs";
+import { refundTx as evmRefundTx, isLocked, swapKeyV3 as swapKey } from "../src/evm-htlc.mjs";
```

The public history control requires the second send lock to be present at block 77,311,468
and cleared at 77,311,469. This checks general archive service before funding and disclosure.
For the actual recent probe, the client separately checks v6, the swap key's mapping value,
and [BaseTime](https://docs.base.org/upgrades/denim/200ms-blocks#basetime-predeploy)
against the raw header at the exact tagged height. The tip and probe must have valid
millisecond phases 200 ms per interval apart and establish the required age. Before funding,
the new key must read false at both the probe and `latest`. A missing or malformed response
blocks spending. A zero for an unfunded key cannot distinguish
absence from a selectively false response. The client still trusts the RPC and cannot
guarantee future history availability.

- **Refund separation is a strict minimum at both gates.** Set `NURI_ORDER_MARGIN_SECONDS`
  to a positive integer, or point `SOLVER_CONFIG` at a local configuration containing
  `rails.evm.base.chainId` (8453) and `rails.evm.base.orderMarginSeconds`. The default path
  is `/root/arkade-solver/base.config.json`. An explicit minimum is never reduced and needs
  no solver file. When deriving a default the client refuses unreadable or malformed
  files, the wrong chain, a margin below the [pinned solver's two-hour minimum](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-rails-evm/src/evm/config.ts#L265-L271)
  or a nonempty `SOLVER_CONFIG_JSON`. This avoids silently selecting a different file for
  an inline solver. The client reads the local value once per run. It cannot verify the
  remote daemon's configuration. Use the same policy for resume. Never share a private config.
- The [solver can quote exactly its own margin](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/evmSend.ts#L160-L166).
  Both gates compare integer milliseconds with equality allowed. Future tips and tips
  older than five seconds fail. A minimum above what the solver can deliver stops funding.
- **Send guarantees at least 7,192 s with a 7,200 s solver** under these clock bounds.
  The latest plausible Base refund (wall time plus 250 ms per remaining block) plus the
  minimum must fit before or at the Arkade refund. At 200 ms per block, a five-second-old
  tip can count 25 extra blocks, adding 6.25 s at the slow bound. Include one second for
  whole-second quote timing and round up to eight seconds (`SEND_ALLOWANCE_SECONDS`).
  Subtract this only when deriving the default. For example, a fresh gap of 7,200 s
  becomes 7,198.5 s with 1.2 s of tip lag. It passes the default and fails an explicit
  7,200 s minimum. Tip age, the minimum and the remaining claim window are checked again
  before disclosure, including on resume. A later outage or lag can still stop the client.
- **Receive guarantees at least 7,199 s with a 7,200 s solver** under these clock bounds.
  The Arkade refund plus the minimum must fit before or at the earliest Base refund
  (header `timestampMs` plus 200 ms per remaining block). This bound uses header time,
  so the default subtracts only `QUOTE_DRIFT_SECONDS` (1 s). A 7,199.2 s gap passes
  the derived minimum and fails an explicit 7,200 s minimum before approval. A lagging
  solver height can shorten the quoted gap even when the client's own tip is fresh.
- The clients check [raw nonce quantities](https://eips.ethereum.org/EIPS/eip-1474#quantity)
  before conversion. Zero is `0x0`. Padding, whitespace, decimal strings, JSON numbers
  and unsafe values fail. Send discards its pending preflight nonce and obtains a fresh
  pending value before the final disclosure checks. Receive takes the maximum of valid
  latest replies for each approval and lock attempt, including retries. No valid reply
  means no signature. Receive also requires a successful, empty covenant query before
  approval and lock. Later outages can still block a claim.
- Reserve 1,800 s to claim plus one observation period on send or two on receive. The
  solver first observes the Base lock, then the client observes the Arkade payout.
  Each period takes the longer of depth at 0.25 s per block interval or minimum age,
  rounded up to seconds, plus 60 s for inclusion and polling. Add the one-second drift
  allowance once to the total before funding. This reserve must fit the claim window
  and last poll (1,195 s on send or 895 s on receive). Quote validity must extend beyond
  the reserve. At 151 confirmations and 30 s age, receive reserves 196 + 1 seconds,
  so a quote expiring in exactly 197 seconds fails. Approval and lock attempts repeat authorization
  after each nonce lookup, including retries. Send resolves the claim nonce before its
  final identity, depth and window checks. Before spending and again at authorization,
  the tip must have a usable fee at least equal to the [Base floor](https://docs.base.org/specifications/transactions/network-fees#minimum-base-fee)
  of 5,000,000 wei. Claims use explicit gas and fees to keep the preimage out of estimates.
- Before disclosure the client checks the signer, deployment, key and remaining windows again.
  It requires the exact Base lock now and at `tip - depth + 1`, with sufficient elapsed block
  time. Floors are 151 confirmations and 30 s. Stricter quoted limits apply. Missing history
  blocks disclosure. Send also waits for this much observed progress from first sighting,
  restarting after absence. Send `--resume <note>` starts a fresh observation period and
  repeats all checks even after quote expiry.
  Notes missing the token or verified key cannot be resumed by this version.
- Receive checks raw JSON from the wallet's indexer before SDK amount conversion or
  pagination. It requires HTTP 200 without a content range, valid JSON and complete page
  metadata. It requests two rows and accepts at most one. On the [last page arkd sets
  `next` to `total`](https://github.com/arkade-os/arkd/blob/v0.9.29/internal/core/application/indexer.go#L1388-L1394).
  Both must be 0 for no rows or 1 for one row on page 1. Any continuation, missing row
  or reported second page fails immediately. A false but well-formed empty response cannot
  be distinguished from an empty covenant. Every observation, including the last before
  submission, must establish the same single asset-free output for the derived script
  and exact positive integer amount. The client checks the outpoint, creation and expiry
  times and rejects spent, swept or unrolled outputs and conflicting `spentBy`, `settledBy`
  or `arkTxid` references. The claim uses that validated outpoint. Observed progress uses
  Base header time. A lagging initial header can mean less elapsed wall time between reads.
  These observations depend on the indexer.
  They cannot independently establish spendability, Bitcoin settlement or L1 finality.
  The client still trusts the RPC, indexer and shared covenant builder. Clock bounds,
  liquidity, final payment attribution and exits are unverified.
- Notes are plaintext under `swaps/`, replaced atomically at mode 0600 before spending and on
  updates. A failed submission may already have disclosed the secret. Preserve the note.
  Neither client automates refunds or reconciles ambiguous spends.

## Run it

Review from this repository with Node 22 and the locked dependencies. These commands use
simulated wallets and need no live solver, secrets or RPC.

```sh
sha256sum -c src/abi/erc20swap-v6.sha256
node --test test/arkade-{clients,safety,open-rfq,rfq-nostr,quote}.test.mjs test/evm-htlc.test.mjs
```

The client scripts use the existing copied layout. They expect this revision and its installed
dependencies at `/root/nuri-p2p`, private wallet files under its ignored `swaps/`, and a separate
built `arkade-os/intent-solver` checkout at `59e87dc080f0d9209e68dc65925e2411ed829353`.
In that checkout the three scripts `arkade-wallets.mjs`, `arkade-client.mjs` and
`arkade-receive.mjs` are named `nuri-arkade.mjs`, `nuri-swap.mjs` and `nuri-receive.mjs`.
Keep solver secrets outside Git. Only send has a quote preview. For an already configured
HTTP solver, run `QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 500`.
Both funding commands in the table use the same Node flag and can spend without `--execute`.

### Open RFQ over a local Nostr relay (N4, client half only)

`scripts/arkade-open-rfq.mjs` publishes one plaintext `rfq_open` (kind 24860) for
`arkade:bitcoin/slip44:0->eip155:8453/erc20:0x833589c…bda02913` under a FRESH throwaway Nostr
key, collects the sealed kind-24859 `rfq_bid` events with `@arkade-os/swap`'s own
`collectOpenRfqBids` (no hand-rolled socket), and then re-verifies every bid from the raw relay
event with this repo's own nostr-tools: signature, `p` tag = our author key, `e` tag = our open
event id, NIP-44 decryption, `open_id`, `pair`, exact requested amount, and
`valid_until > now > bids_until`. It prints one JSON proof document and exits 1 when no bid
verifies. The inline solver card is passed through UNVERIFIED; nothing is selected, funded or
claimed.

The solver is not needed for the local proof: `test/helpers/stub-open-rfq-bidder.mjs` answers the
open with a hand-signed bid from a test key (its `card` is a placeholder, not a signed solver
card). Against the strfry container above:

```sh
NOSTR_RELAY=ws://127.0.0.1:7777 node test/helpers/stub-open-rfq-bidder.mjs &
NOSTR_RELAY=ws://127.0.0.1:7777 SATS=500 node scripts/arkade-open-rfq.mjs
```

The acceptance test is `test/arkade-open-rfq.test.mjs`, which runs the same driver as a child
process against the in-process NIP-01 relay (`test/helpers/local-relay.mjs`, now with live
subscription fan-out) plus a refusal case with no bidder. The driver resolves
`@arkade-os/swap/nostr` through the pinned solver checkout (`ARKADE_SOLVER_DIR`, default
`/root/arkade-solver`), so no new dependency is added here. Phase 3 of § 4.6 — the directed close
against the selected bid — is not implemented.

### Directed RFQ over a local Nostr relay (no funds)

The solver's `relay` command needs config only: `solver/base.example.json` now carries the local
`relay.url`, `relay.protocol: "nostr"`, and heartbeat path. Start it with `relay` instead of `serve`;
its `relay ingress open ... as <pubkey>` line is the `SOLVER_NOSTR_PUBKEY` the client needs.

For a local relay, this disposable container has no public relay anywhere in the path. The default
image policy blocks every pubkey, so the local-only invocation disables that write policy:

```sh
docker run --rm -p 127.0.0.1:7777:7777 --entrypoint sh dockurr/strfry -c '
  cd /app && mkdir -p strfry-db &&
  sed "s#plugin = \"/app/write-policy.py\"#plugin = \"\"#" /etc/strfry.conf.default > /etc/strfry.conf &&
  ./strfry relay'

SOLVER_CONFIG=/path/to/private-config.json node --experimental-eventsource packages/solver-app/dist/cli.js relay
NOSTR_RELAY=ws://127.0.0.1:7777 \
SOLVER_NOSTR_PUBKEY="${SOLVER_NOSTR_PUBKEY:?set the solver relay key}" \
QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 500
```

The client derives its Nostr key from the same client wallet mnemonic that `openContext` uses,
asserts it equals `ctx.identity.xOnlyPublicKey()`, publishes `evmSendRequest` as NIP-44 kind 24859
to the solver pubkey, and accepts only a valid solver-signed reply addressed to that same key.
`src/arkade-rfq-nostr.mjs` is transport only; `verifyArkadeRfqQuote` still checks the decoded quote.
`QUOTE_ONLY=1` exits before deriving, writing a recovery note for, or funding a covenant. A preview does
not authorize a later quote. Leave `NOSTR_RELAY` unset for HTTP (`SOLVER_URL` selects the solver).

### The version-1 solver card on a local relay (no funds)

`scripts/publish-solver-card.mjs` builds the card with the pinned solver's own
card code (unmodified, imported from the checkout's built output), signs it
BIP340 with the **solver** wallet's Nostr key (`swaps/arkade.json`, role
`solver`; the script asserts the derivation equals upstream
`deriveNostrIdentity`), and publishes it as kind 38859 with `d` = `bitcoin`.
It then reads the card back on a FRESH connection and validates the NIP-01
signature, the card signature, version 1, and the market ids. The relay must be
loopback; the script refuses any other URL before opening a socket.

```sh
# a local relay on 127.0.0.1:7777 (the strfry container above, or the test harness)
node scripts/publish-solver-card.mjs        # writes proofs/card-<card sha256>.json
```

The card advertises the Arkade BTC and Base USDC market. Advertisement does not prove liquidity.

## Reverse direction and historical configuration

The send-only template in `solver/base.example.json` has 3 confirmations and 30 s minimum age.
At 0.2 s per block its moving probe spans about 0.4 s. The clients reject this combination.
The [wallet review, F4–F5](reviews/evm-wallet-adapter-review.md) records 151 confirmations,
30 s age, 900 s quote validity and a reverse swap that needed manual Arkade funding.
Effective settings on running daemons remain unverified. At the [Audit B snapshot](reviews/audit-arkade-scripts.md)
three mature USDC locks still required reconciliation. This round does not recover them.

## What is not given yet

1. **Public discovery.** The mainnet swaps used a local HTTP endpoint. A version-1 kind-38859 card
   carrying the Base USDC market is now published and read back on a LOCAL relay
   (`proofs/card-*.json`), and a directed Nostr RFQ is proven against a local relay — but no card
   has been published to a public relay, no solver-registry lists the key, and no independent
   discovery client has resolved the market (N1-d is deferred).
2. **Autonomous receive** remains unverified.
3. **The refund path** has not been exercised; the Arkade refund window is days.
4. **The nuri board** does not speak this yet: no `settle: "arkade-rfq-1"` method.
5. **Independent covenant verification.** Both clients share the pinned solver's covenant builder.
   A second implementation has yet to cross-check the derivation.
