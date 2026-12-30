# Arkade ↔ EVM in 18 reviewable steps

Companion to `arkade-plan.md`. Every step is one PR, one sitting, under an hour of your reading.
No step starts without your "go". Nothing here is done yet.

## Review protocol (the anti-slop rules)

1. One PR per step. Diff, the test command, and at most three bullets on what to check.
2. Every guard ships with a test that goes red when the guard is deleted. The PR pastes the red run.
3. You run the test command yourself before merging. My word is not the gate; the run is.
4. Upstream code is never improved. Vendored contracts and SDKs are byte-identical to a tag or
   commit; the PR shows the empty diff against upstream.
5. No mainnet money before Phase 3, and only dust, with caps the code enforces (`MAX_SATS`,
   `MAX_UNITS`), refused above the cap.
6. Anything not verified is written as **unverified** in the PR, not asserted.
7. A step that finds a surprise stops. The surprise becomes its own step. No "while I'm here".

## Phase 0 — the contract (nuri only, no Arkade code, no money)

### S1 Vendor Boltz v6 `ERC20Swap`
- Change: copy `ERC20Swap.sol` + `TransferHelper.sol` from `BoltzExchange/boltz-core` @
  `a932d49` into `contracts/v6/`, unmodified. Note the commit in `contracts/README.md`.
- Proof: `diff` against the clone is empty; `forge build` passes.
- You check: the two files are upstream bytes. The `version` constant in the source reads `6`.
- Size: 20 min.

### S2 Forge test: version and key vector for v6
- Change: `test/contracts/ERC20SwapKeyV6.t.sol` mirrors the v3 test: deploy, lock with fixed fields,
  assert `version() == 6` and `hashValues(...) == <vector>`.
- Proof: `forge test`; the vector is the `abi.encode` key the worker computed on-chain for the
  Arbitrum deployment (`0x541aceb8…02358e`).
- You check: the vector equals what you get from the contract yourself, once, with `cast call`.
- Size: 30 min.

### S3 `src/evm-htlc.mjs` serves both encodings, explicitly
- Change: `swapKey(sw, { encoding })` where `encoding` is `"packed"` (v3) or `"encoded"` (v6);
  no default. New `contractFacts(provider, address)` reads `version()` and `codehash`.
  `encodingFor(version, codehash)` returns an encoding only for a known pair, else throws.
- Proof: JS tests for both vectors; a test that an unknown `version()`/codehash pair throws; a test
  that `swapKey` without `encoding` throws. Red run when the throw is removed.
- You check: there is no code path that picks an encoding from the address or the name.
- Size: 2 h.

### S4 Deploy v6 on Base
- Change: `scripts/deploy-erc20swap.mjs` takes `--v6`; writes `proofs/erc20swap-v6-deploy.json`.
  `src/constants.mjs` gains `ERC20SWAP_V6 = { address, version: 6, codehash }` next to the v3 entry
  (same shape for both).
- Proof: dry run, then `--execute`; read-back asserts `version()`, codehash, `swaps(bytes32(0)) ==
  false`, and `hashValues(vector) == 0x541aceb8…`.
- You check: the proof file's codehash equals `cast code` hashed by you.
- Size: 1 h, 1 cent.
- **Gate 0:** v6 deployed, both encodings tested, no default anywhere.

## Phase 1 — their solver on our machine, no money

### S5 Their EVM end-to-end suite runs green here, unmodified
- Change: none in their repo. A runbook section in `docs/arkade-runbook.md`: clone at `59e87dc`,
  `pnpm install`, start their e2e stack (anvil + flat price feed), run the `evm` e2e group.
- Proof: the group passes: `evmErc20Swap`, `evmQuote`, `evmSendSwap`, `evmReceiveSwap`,
  `evmReceiverFunding`, `priceFeed`.
- You check: nothing was patched to make it pass. The runbook reproduces it twice.
- Size: 2 h.

### S6 Base config, corridors dark, boots against real Base
- Change: `solver/base.config.json` (committed, no secrets): `rails.evm.base` with our v6 address,
  measured cadence (`fastestSecondsPerBlock`, `slowestSecondsPerBlock` from a 6000-block sample),
  explicit `minConfirmations` and `minAgeSeconds`, `directClaimsOnly: true` (our claims are EOAs).
  `assets."USDC@base"`, `assets."EURC@base"`, both corridors `enabled: false`.
- Proof: the solver boots against a Base RPC with no refusals; flipping any value to a typo is
  refused at boot (their config layer does this; we only confirm).
- You check: every cadence and finality number is written down with where it was measured.
- Size: 2 h.

### S7 Corridors enabled, quote only, nothing funded
- Change: `enabled: true` with `_MAX_SATS` at 20,000 sats and token max at 1 unit; price feed for
  USDC and EURC named. No Arkade float yet, so a quote is all that can happen.
- Proof: an `rfq_request` from their own test client returns an `rfq_quote` with `evm_timeout_block`,
  `evm_refund_address`, `refund_locktime`, `solver_pubkey`, `valid_until`. We do not fund.
- You check: `evm_timeout_block` is a height far enough away in **seconds** (Base is 0.2 s/block);
  compute it by hand from the quote.
- Size: 3 h.

### S8 Publish a version-1 card with the EVM markets
- Change: `solver card` with `version: 1`, markets `arkade:bitcoin/slip44:0` ↔
  `eip155:8453/erc20:0x8335…2913` and the EURC one, `price_feed` per market, relay
  `wss://nostr.arkade.sh`. Publish with their publisher; pin the same JSON in our repo.
- Proof: their `@arkade-os/solver-discovery` client resolves the card from the relay and lists both
  markets; a version-0-only reader rejects the whole card (their rule; we confirm).
- You check: the card's `sig` verifies against our `discovery_pubkey`; fee and bounds match config.
- Size: 3 h.
- **Gate 1:** a stranger's Arkade client can find our solver and get a quote. No money moved yet.

## Phase 2 — our client, regtest loop, no money

### S9 Request and quote wire, with refusal list
- Change: `src/arkade-rfq.mjs`: `rfqRequest` (includes `profile.emulator_pubkey`), `readQuote`,
  `verifyQuote` refusing: unknown `contract_version`, missing binding fields, `valid_until` passed,
  `evm_chain_id` ≠ 8453, `evm_contract_address` ≠ our v6, deadlines unordered
  (`evm_timeout + margin ≤ refund_locktime` for receive, the reverse for send), cadence mismatch.
- Proof: tests from recorded quote fixtures (one good, one per refusal). Red run for the deadline
  check.
- You check: the refusal list matches `rfq-protocol.md` § 6 and § 9 line by line.
- Size: 1 day.

### S10 EVM lock and verification on regtest
- Change: `src/arkade-evm-leg.mjs`: approve, 5-arg or 6-arg `lock` as the v6 contract wants
  (check: v6 `lock` takes 6 args), `swaps(key)` check, depth and age finality, claim with `P`,
  refund after timeout. Reuses `src/evm-htlc.mjs` with `encoding: "encoded"`.
- Proof: against their anvil stack: lock visible to their solver, their solver logs the lock.
- You check: `key` is computed with `encoding: "encoded"` and cross-checked against
  `hashValues` on chain before we trust `swaps(key)`.
- Size: 1 day.

### S11 Regtest loop, EVM → Arkade, claim path
- Change: `scripts/prove-arkade.mjs` (dry by default): request, verify quote, lock on anvil,
  wait for the solver's Arkade funding, **byte-compare** `profile.lockup_address` with our local
  derivation of the covenant, claim Arkade, confirm the solver claimed EVM.
- Proof: loop green on regtest twice in a row.
- You check: the byte comparison is real: change one byte in the derivation and the script refuses.
- Size: 1 day. Needs `@arkade-os/sdk@0.5.20` + `@arkade-os/swap@0.1.22` for `VHTLC.ScriptV2`
  (removed upstream in 0.1.24); the PR states that pin and why.

### S12 Regtest loop, Arkade → EVM, and both refund paths
- Change: same script, other direction, plus `--refund`: nobody claims, both refund at their
  deadlines.
- Proof: three green runs.
- You check: refund happens at the deadline the **contract** enforces, not when our clock says so.
- Size: 1 day.
- **Gate 2:** both directions and both refunds green on regtest. Only now is mainnet allowed.

## Phase 3 — mainnet, dust

### S13 Board sats into Arkade, record the exit cost
- Change: `scripts/arkade-board.mjs`: board ~10,000 sats from our maker wallet to an Arkade
  address via the SDK; then `UnilateralExit.estimate` read-only.
- Proof: VTXO visible in the wallet; `txCount`, `totalFeeSats`, `recoveredSats` written to
  `proofs/arkade-board.json`.
- You check: exit fee against the amount boarded. If exit costs more than the VTXO holds, stop.
- Size: 2 h, one on-chain tx.

### S14 One mainnet swap, EVM → Arkade
- Change: `prove-arkade.mjs --mainnet` with `MAX_SATS = 20000`, `MAX_UNITS = 1 USDC` enforced in
  code. 0.05 USDC ↔ ~10,000 sats. Claim path.
- Proof: `proofs/arkade-swap-<hash>.json` with both legs, balances before and after, byte
  comparison result.
- You check: you hold the Arkade key too; the VTXO lands at an address you control.
- Size: 1 h run + your review.

### S15 One mainnet swap, Arkade → EVM
- Change: same script, other direction, the boarded sats as the Arkade leg.
- Proof: as above. Refund path stays on regtest only: the Arkade refund window is days.
- You check: the EVM lock is at our v6 address and `swaps(key)` is true before we reveal anything.
- **Gate 3:** one proof each direction. The route is live for us.

## Phase 4 — nuri board bridge

### S16 `settle: "arkade-rfq-1"` on the board
- Change: `src/settle-arkade.mjs` registering `{ id, parse, describe }`: legs `arkade:` ↔
  `eip155:8453/erc20:`; `parse` refuses what S9 refuses; still `no_adapter_yet` until S17.
- Proof: board tests, same style as `settle-htlc.mjs`.
- Size: 4 h.

### S17 Two buses, one board
- Change: publish a nuri intent as `rfq_open` (kind 24860) and ingest `rfq_bid` (24859) as a nuri
  quote; `fetchQuotes` merges both sources.
- Proof: a quote from our solver reaches the nuri page; a nuri intent reaches the solver.
- Size: 1 day.

### S18 SCHEMA v3 and the trust table
- Change: `SCHEMA.md` v3, README method table with a trust column per method: who cosigns, who can
  refund, what the deadline is.
- Proof: docs only; `npm test` still green.
- Size: 2 h.

## What each phase costs and what it proves

| phase | steps | our time | proves |
|---|---|---|---|
| 0 | S1–S4 | half a day | both contracts are known, named, and guarded |
| 1 | S5–S8 | one day | their solver runs here, quotes Base, and is discoverable |
| 2 | S9–S12 | four days | our client completes both directions on regtest |
| 3 | S13–S15 | one day + waits | the same on mainnet, dust only |
| 4 | S16–S18 | two days | nuri agents use it without leaving the board |

## Unverified, on purpose

- Boltz v6 `lock` arity (5 or 6 args) and the exact selector set: S10 confirms on chain.
- Whether their config layer refuses every typo we rely on in S6: S6 confirms.
- The enforced mainnet covenant delay floor (259584 s vs 605184 s): S11 proves it on regtest;
  S13 is where mainnet can still surprise us. Marco's answer would remove the surprise.
- Whether `@arkade-os/sdk@0.5.20` installs cleanly next to our `ethers` and `@scure` deps: S11.
