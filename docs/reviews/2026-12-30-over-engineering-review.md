# Review ledger: over-engineering review of v2 and wave 0

Date 2026-12-30. Two read-only reviews of the v2 step plan, the wave-0 split, and the four code
fixes in `ce37ac7`: Codex (`gpt-6.2-sol`, xhigh) and Antigravity (`gemini-helium`, high).
Codex verdict: proceed with the private rehearsal, hold mainnet until the route passes the
deadline, evidence and recovery checks, replace the eight-PR wave with two workstreams.
Antigravity verdict: do not launch the eight-PR wave, launch three items, cut the caller-less
modules.

Sources: repo at `ce37ac7`; `arkade-os/intent-solver@59e87dc`; `boltz-core@a932d49`. The upstream
E2E suite, a Base fork and the live operator parameters were not run or read by either reviewer.

## Correctness of the fixes in ce37ac7

### R1 The claim gate could be bypassed
severity: major · reviewers: Antigravity F1, Codex C1
- Claim: `CLAIM_MIN_SECONDS=""` became `0` (`Number("") === 0`), `secondsPerBlock: Infinity` passed
  as "plenty of time", and `tip === timelock` returned true. The cadence was a mean measured up to
  95 minutes earlier, and the tip came from one endpoint.
- Proof: `scripts/prove-swap.mjs:448` (old), `src/evm-htlc.mjs:54-56` (old); both reviewers
  reproduced the empty-string and Infinity cases with `node -e`.
- Why: a reveal at or past the refund boundary lets the counterparty refund and still claim.
- Decision: fixed in `9115463` and the commit after it. Finite, strictly positive inputs; `tip >=
  timelock` is always false; empty or non-positive `CLAIM_MIN_SECONDS` aborts; cadence at claim time
  is `min(measured, 0.2)`; tip is the maximum over every RPC endpoint.
- Where: `src/evm-htlc.mjs`, `scripts/prove-swap.mjs`, `test/evm-htlc.test.mjs`.

### R2 `takerDeadline` slack was two blocks of the maker's chain
severity: major · reviewers: Antigravity F2, Codex C2
- Claim: with a Base maker the slack was 0.4 s, so a deadline that passed at sizing failed the
  maker's own re-read a few blocks later. Codex adds: a positive budget that buys no whole taker
  block still returned a deadline the verifier rejects.
- Proof: `src/settle-htlc.mjs:94` (old); Antigravity reproduced the flip from safe to unsafe three
  Base blocks later; Codex reproduced `null` → a rejected height.
- Why: the maker verifies with heights read later than the taker's. A deadline that cannot survive
  that is a refused quote, or worse, a swap started on a deadline that will not hold.
- Decision: fixed. Slack is wall clock with a 1200 s floor (`Math.max(2*makerSeconds,
  2*takerSeconds, 1200)`); a budget that buys fewer than one whole taker block returns `null`.
  Bitcoin-maker behaviour is unchanged (`2 * 600`). Tests: Base maker safe 6000 blocks later; a
  sub-block budget returns `null`.
- Where: `src/settle-htlc.mjs`, `test/swap.test.mjs`.

### R3 The refund outpoint filter and the log fix are correct
severity: minor · reviewers: Antigravity F3, Codex C3
- Claim: both edits in `ce37ac7` are sound.
- Proof: `scripts/prove-swap.mjs:338,396,411`; Codex checked the predicate fields.
- Why: no change needed.
- Decision: keep. Antigravity parks the `htlcLeft` stranger-dust caveat and a unit test for
  `isFundingUtxo`.
- Where: `docs/parked.md`.

### R4 The 4800 s correction is right
severity: minor · reviewer: Codex C4
- Claim: `2 × 600 + 3600 = 4800` s; the seven-block example in the test is correctly 4200 s.
- Proof: `src/settle-htlc.mjs:36`, `SCHEMA.md:43`, `test/swap.test.mjs:34`.
- Decision: keep.

### R5 Legacy refund accounting subtracted one fee where two are paid
severity: minor (parked by Codex, fixed anyway)
- Claim: the refund-mode assertion expects `before - BTC_FEE_SATS`; the funding and the refund each
  pay a fee.
- Proof: `scripts/prove-swap.mjs:318` and the refund assertion; `src/btc.mjs:137`.
- Why: the legacy `--refund` proof would print MISMATCH on a correct refund.
- Decision: fixed to `2 * BTC_FEE_SATS`. The address-wide `htlcLeft` check stays parked.
- Where: `scripts/prove-swap.mjs`.

## Scope for the first proof

Both reviewers cut the same things. Decisions, with the risk each cut buys:

| item | decision | risk bought | where |
|---|---|---|---|
| reusable nuri RFQ client, dual-encoding adapter, standalone SDK integration (v2 S9a, S10, S11a, S11b) | defer | proof #1 validates their solver and their E2E flow, not an independent nuri client; the driver must still enforce contract identity and the covenant byte-compare | after Gate C |
| multi-deployment allowlist (v2 P2) | cut now, keep one pinned address + version + runtime hash + on-chain key vector | a second deployment must reintroduce the allowlist before shipping | `src/constants.mjs` |
| cadence interval module (v2 P3) | cut now, keep one measured cadence with a tight band and the conservative edge per check | a single mean misses short stalls; the conservative edge plus a 300 s claim floor covers a dust run | driver |
| recovery state machine with `resume()` (v2 P4) | defer, keep atomic note and one stop-and-recover rehearsal | a crashed dust run is recovered by hand from the note | driver |
| trust-class change in `SCHEMA.md` (v2 P5) | defer | none for a private proof; required before any public method | before public discovery |
| second direction (v2 S12a, S16) | defer | one route proven, not two | after Gate C |
| full failure matrix (v2 S12b) | defer reorg, multi-day Arkade refund, crash resume; keep one no-claim recovery with a restart | failure-path bugs stay untested until after the first proof; acceptable only at dust cap | after Gate C |
| EURC corridor, aggregate exposure cap, chain-scoped RPC refactor (v2 S15) | defer | one asset, one chain, one capped run | before any public corridor |
| version-1 card, `settle: "arkade-rfq-1"`, two-bus bridge, SCHEMA v3 (v2 S17–S20) | cut now | none for a private proof | before public discovery |
| ordering module (v2 P0) | keep the guard for the chosen direction at the call site, with a reversed-ordering rejection; defer the shared module and the two-direction suite | the generic module is not needed to move money once | driver |
| v6 vendoring and profile (v2 P1, S1, S2, S4) | keep, with default-profile isolation | rehearsing the wrong bytecode | workstream A |

Conflict: Antigravity keeps `P1` as a hard blocker; Codex says permanent vendoring and the repo
profile may be deferred if an isolated build suffices. Decision: keep vendoring, because the
deployed bytecode has to be reviewable against the pinned source, and require `skip = ["v6/**"]` in
the default profile, a separate v6 test directory, and `contracts/out-v6/` in `.gitignore`.

## Direction

Codex: run **send** first (Arkade → Base USDC). The pinned receive planner hardcodes a 20+40 block
funding and claim cutoff and checks quote expiry before lock depth and age; on Base that cutoff is
12 s. Antigravity picked receive as the closest to nuri's proven flow. Decision: send first, per
Codex's evidence; receive is the second proof.

## Wave 0

### W1 Eight parallel PRs are too wide
severity: major · reviewers: Antigravity W2, Codex W1
- Claim: file-disjoint PRs still collide in behaviour. `P0` and `P3` share one acceptance check and
  would invent mismatched signatures; `S9a` needs fixtures from `S5` and bindings from `P0`, `P2`,
  `P3`; `P2`'s anvil fixture cannot deploy v6 before `P1`; two anvil stacks on one host collide on
  port 8545; five new `src/` modules with zero callers violate `CONTRIBUTING.md`'s approval rule.
- Proof: `docs/arkade-steps.md` v2 lines 37-75, 130-133, 216; `package.json:9`; `CONTRIBUTING.md:55`;
  `intent-solver@59e87dc test/e2e/evmSendSwap.e2e.test.ts:117-131`.
- Why: the risk is in the behaviour where funds move, and that is not isolated by a file split.
- Decision: two workstreams (route, facts) instead of eight PRs; run anvil stacks serially or on
  separate ports.
- Where: `docs/arkade-steps.md` v3.

### W2 Default-profile isolation for v6
severity: blocker if merged as specified · reviewers: Antigravity W1, Codex W1
- Claim: `contracts/v6/**` under `src = "contracts"` with solc 0.8.28 breaks `forge build` and
  `npm test`; `contracts/out-v6/` is not gitignored; a v6 test in `test/contracts/` collides across
  profiles.
- Proof: `foundry.toml:2,5-6`; `package.json:10`; `.gitignore:1-7`.
- Why: the default build fails, or worse, resolves the wrong artifact.
- Decision: default profile gets `skip = ["v6/**"]` (or v6 lives outside `contracts/`), v6 has its
  own test directory, `contracts/out-v6/` is ignored, both profiles pass on the combined tree.
- Where: workstream A.

## Must-haves

1. Contract identity before approval or funding (chain, address, version, runtime hash, key vector).
2. Covenant derived and byte-compared before either first lock.
3. Wall-clock deadline window with the conservative cadence edge; no reveal near or past the
   timelock.
4. Claim evidence: canonical receipt at the swap address, `Claim` event, exact tuple, matching
   preimage hash.
5. Atomic recovery note before the first broadcast and before the reveal.
6. Caps in code: sats, USDC units, gas for claim and refund, exit estimate before boarding.
7. No public discovery before the mainnet proof.

## Parked

See `docs/parked.md`: legacy `htlcLeft` stranger-dust caveat, unit test for `isFundingUtxo`, stale
timing comments in `src/settle-htlc.mjs`, numbering drift in the docs, and the earlier P1–P6.
