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

**Receive funding is disabled by default.** Each receive invocation, including an alternating
flow's receive round, requires `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` in addition to
the minimum. This accepts the weaker off-chain policy described below. The pinned SDK
omits confirmation status. Base blocks measure elapsed progress and cannot prove Arkade
or Base confirmation depth for an Arkade payout. Independent confirmation evidence
requires an SDK change outside this repository. Send has no such opt-out.

Supply a positive decimal integer for that invocation. There is no default floor. The clients
check the quote, x-only solver key, both Taproot scripts, derived covenant and five-argument
calldata. Before approval or funding they read Base chain ID 8453, the [v6 deployment](../proofs/erc20swap-v6-deploy.json)
runtime hash and version, Base USDC code and six decimals, and compare the exact key with
`hashValues`. The deployment proof's key vector uses a synthetic token. The live Base
USDC address comes from [the token constants](../src/constants.mjs#L13-L16).
Before spending, the endpoint must show the public second send lock present
at block 77,311,468 and cleared at 77,311,469. It must also serve v6 and the proposed
key at the required observation depth, with a header older than the tip. An endpoint
returning zeros for history fails.
The ABI and source pin live in `src/abi/`. The vendored contracts and Forge tests cover v3.
The shared `swapKey` requires a version. Legacy v3 tools must import `swapKeyV3` explicitly.
An untracked recovery tool using the old name needs `import { swapKeyV3 as swapKey }`
in its existing import from `src/evm-htlc.mjs` before using this revision.

- Set `NURI_ORDER_MARGIN_SECONDS` to a positive integer to override 7,200 s. Send requires
  the latest Base refund (0.25 s/block) plus this margin before or at the Arkade refund.
  Receive requires the Arkade refund plus the margin before or at the earliest Base refund
  (0.20 s/block). **The client margin cannot exceed the solver's order margin.** The pinned
  solver leaves zero slack by design at equal settings. Both estimates round up to whole
  Unix seconds for ordering. This allows less than one second of receive-side rounding
  drift. A full second short still fails. The claim window uses the unrounded block count.
  The client rejects a future tip or one over five seconds old. The fast bound deducts
  five blocks per second of accepted tip lag. The slow bound starts at the current time.
  Reserve 1,800 s to claim plus one observation period on send or two on receive. The
  solver first observes the Base lock, then the client observes the Arkade payout.
  Each period takes the longer of depth at 0.25 s per block interval or minimum age,
  plus 60 s for inclusion and polling. All periods must fit the quote and the last poll
  (1,195 s on send or 895 s on receive). Approval and lock attempts repeat authorization
  after each nonce lookup, including retries. Send resolves the claim nonce before its
  final identity, depth and window checks.
- Before disclosure the client checks the signer, deployment, key and remaining windows again.
  It requires the exact Base lock now and at `tip - depth + 1`, with sufficient elapsed block
  time. Floors are 151 confirmations and 30 s. Stricter quoted limits apply. Missing history
  blocks disclosure. Send `--resume <note>` repeats these checks even after quote expiry.
  Notes missing the token or verified key cannot be resumed by this version.
- On receive the same single, exact, asset-free Arkade outpoint must remain spendable across
  that Base observation window. Its creation time and expiry must be available. The pinned
  indexer supplies no Bitcoin confirmation height for this off-chain output. These observations
  do not prove Bitcoin or L1 finality. The client still trusts the RPC, indexer and shared
  covenant builder. Clock bounds, liquidity, final payment attribution and exits are unverified.
- Notes are plaintext under `swaps/`, replaced atomically at mode 0600 before spending and on
  updates. A failed submission may already have disclosed the secret. Preserve the note.
  Neither client automates refunds or reconciles ambiguous spends.

## Run it

Review from this repository with Node 22 and the locked dependencies. These commands use
simulated wallets and need no live solver, secrets or RPC.

```sh
sha256sum -c src/abi/erc20swap-v6.sha256
node --test test/arkade-{clients,safety}.test.mjs test/evm-htlc.test.mjs
```

The client scripts use the existing copied layout. They expect this revision and its installed
dependencies at `/root/nuri-p2p`, private wallet files under its ignored `swaps/`, and a separate
built `arkade-os/intent-solver` checkout at `59e87dc080f0d9209e68dc65925e2411ed829353`.
In that checkout the three scripts `arkade-wallets.mjs`, `arkade-client.mjs` and
`arkade-receive.mjs` are named `nuri-arkade.mjs`, `nuri-swap.mjs` and `nuri-receive.mjs`.
Keep solver secrets outside Git. Only send has a quote preview. For an already configured
HTTP solver, run `QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 500`.
Both funding commands in the table use the same Node flag and can spend without `--execute`.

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
