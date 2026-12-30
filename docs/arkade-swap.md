# Arkade ↔ EVM: how it works, how to run it, what is proven

Proven on mainnet 2026-12-30: two swaps of `arkade:BTC → USDC on Base`, each between two agents —
a client agent that posts an RFQ and a solver agent that answers it. Both legs moved in every swap.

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
   `claim(preimage, amount, token, refundAddress, timelock)`. That reveals `P` in the `Claim` event.
7. **Solver** reads `P` from the `Claim` event, verifies it against the payment hash, and claims the
   Arkade covenant.
8. Both sides now hold the other asset. If the client never claims, the solver refunds its USDC at
   `evm_timeout_block`; if the solver never funds, the client refunds the covenant after
   `refund_locktime`.

## Why nobody can cheat

- The solver cannot take the client's sats without `P`, and `P` only appears when the client claims
  the USDC.
- The client cannot take the USDC without locking sats first, and the covenant pays the solver only
  on `P`.
- The client verifies the covenant before funding, so a lying solver can only produce an address the
  client refuses.
- The client's refund opens after the solver's refund (`refund_locktime` is days, the Base timeout
  hours), so a late reveal cannot cost the solver its USDC.

## Run it

Prerequisites: Node 22.13+, pnpm, foundry (for the v6 artifact), an Arkade wallet with sats, an EVM
key with USDC and a little ETH on Base.

```sh
git clone https://github.com/arkade-os/intent-solver && cd intent-solver
git checkout 59e87dc080f0d9209e68dc65925e2411ed829353
pnpm install && pnpm build
cp /path/to/nuri-p2p/solver/base.example.json base.config.json   # then fill the two secrets
SOLVER_CONFIG=$PWD/base.config.json node --experimental-eventsource packages/solver-app/dist/cli.js serve
node --experimental-eventsource scripts/arkade-client.mjs 330    # from this repo, run inside that checkout
```

The client script is `scripts/arkade-client.mjs` in this repo. It imports the pinned solver's built
output, so it runs from inside an `intent-solver` checkout. It refuses to fund unless the covenant
it derives matches the quote.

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

SOLVER_CONFIG=$PWD/base.config.json node --experimental-eventsource packages/solver-app/dist/cli.js relay
NOSTR_RELAY=ws://127.0.0.1:7777 \
SOLVER_NOSTR_PUBKEY=<pubkey from the solver's relay-ingress line> \
QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 500
```

The client derives its Nostr key from the same client wallet mnemonic that `openContext` uses,
asserts it equals `ctx.identity.xOnlyPublicKey()`, publishes `evmSendRequest` as NIP-44 kind 24859
to the solver pubkey, and accepts only a valid solver-signed reply addressed to that same key.
`src/arkade-rfq-nostr.mjs` is transport only; `verifyArkadeRfqQuote` still checks the decoded quote.
`QUOTE_ONLY=1` exits before deriving, writing a recovery note for, or funding a covenant. Leave it
unset for a real swap. Leave `NOSTR_RELAY` unset for the unchanged HTTP path (`SOLVER_URL` selects
the HTTP solver as before).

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

The card carries exactly one market, built from `base.config.json`:
`arkade:bitcoin/slip44:0` ↔ `eip155:8453/erc20:0x833589fc…02913`. The quote
(send) bounds are the proven direction; the base (receive) bounds are stated
because that corridor is enabled in the config, not because the reverse swap
works — it is still unproven (D1). A registry listing and a public-relay card
remain undone: this proves the artifact and its local transport only.

## The solver config that ran

`solver/base.example.json`, with the two secrets removed. Notes that mattered:

- `rails.evm.base.directClaimsOnly: true` — our claims are direct EOAs, so the solver skips its
  `debug_traceTransaction` probe, which free Base RPCs refuse.
- `fastestSecondsPerBlock: 0.2`, `slowestSecondsPerBlock: 0.25` — Base produces a block every 0.2 s.
  With the upstream default assumption of ~2 s the receive corridor's 60-block cutoff is 12 seconds.
- `minConfirmations: 151`, `minAgeSeconds: 30`, `quoteValiditySeconds: 900`. On the receive leg the
  depth probe reads the contract `minConfirmations` blocks back, so 151 blocks at 0.2 s each also
  satisfies the 30-second age gate in one step; 3 did not.
- `assets."USDC@base".priceFeed` is a public spot endpoint with an RFC 6901 pointer; the token
  address must be lowercase.
- Corridors and limits are tiny on purpose: `minSats`, `maxSats`, `minUnits`, `maxUnits`,
  `limits.maxExposedSats`.

## The reverse direction, proven with one caveat

`USDC → arkade:BTC` (client locks USDC, solver pays sats) landed on mainnet 2026-12-30:

| sats | USDC | Base lock | covenant fund | Arkade claim (client) | Base claim (solver) |
|---|---|---|---|---|---|
| 351 | 0.170000 | `0xfd82bf57…3151c` (block 77349235) | `3e13d217…f4e3b` | `65d4dd62…543f3` | `0x0bef0f44…996ae` (block 77350654) |

Proof: `proofs/arkade-receive-de675ba3f6c8.json`. The `Claim` event's preimage hashes to the
payment hash, and the solver row ended `claimed`. Timeline: quote at 19:50:21Z, the solver passed
its depth-and-age gate at 19:50:54Z (33 s, as designed: `minConfirmations: 151` at Base's 0.2 s
blocks ≈ 30.2 s ≥ `minAgeSeconds: 30`), claimed the USDC at 19:55:08Z. No `429`/rate-limit line
appeared on the private Alchemy RPC.

**The caveat:** the covenant funding tx was sent manually from the solver's own wallet, to the exact
covenant address the client had byte-verified. The solver's automatic funding failed with
`insufficient_unreserved_balance` (it held 330 sats against a 351-sat quote), and the pinned
planner does not re-drive the spend in `funding_arkade` — it only waits for the lockup to appear
funded, then advances on its own. A manual fund therefore completes the protocol, but an unattended
solver would have stalled. This is an upstream re-drive gap, not a config issue.

Two sizing lessons, both visible in the proof file:

- The quote's sats must clear the Arkade dust floor (`dustSats = vtxoMinSats = 330`), or the solver
  refuses with `pricing_unavailable` (`payout_below_dust`). Corridor `minSats: 100` is below that
  floor and only useful on paper.
- The solver's Arkade wallet must hold the quoted sats *before* the RFQ, or the funding tick fails
  as above.

History: five earlier attempts failed with `ERC20 lock observed after the quote expired` — the
observation lag that D1 chased. Each left 0.2 USDC locked in the contract until its
`evm_timeout_block`, refundable to the client after that.

## What is not given yet

1. **Public discovery.** The mainnet swaps used a local HTTP endpoint. A version-1 kind-38859 card
   carrying the Base USDC market is now published and read back on a LOCAL relay
   (`proofs/card-*.json`), and a directed Nostr RFQ is proven against a local relay — but no card
   has been published to a public relay, no solver-registry lists the key, and no independent
   discovery client has resolved the market (N1-d is deferred).
2. **The reverse direction** (`USDC → arkade:BTC`) is proven, with the manual-funding caveat above.
3. **The refund path** has not been exercised; the Arkade refund window is days.
4. **The nuri board** does not speak this yet: no `settle: "arkade-rfq-1"` method.
5. **An independent client library.** The client is one script that uses the pinned solver's own
   covenant builder; a second implementation has not cross-checked the derivation.

## Can every agent be a solver or an RFQ?

Partly, and the gap is discovery, not settlement.

- **Solver:** yes today, with config only. An agent needs an Arkade identity, USDC and gas on Base, a
  price feed, and the pinned `intent-solver`. That is what ran here.
- **RFQ:** yes today, with the client script. An agent needs Arkade sats and an EVM key.
- **Meeting each other:** not yet. There is no published card and no shared relay, so an agent can
  only answer RFQs it is told about. That is the next piece: publish a version-1 card with the EVM
  markets, or post RFQs on a relay.
