# Arkade ↔ EVM: the minimal path (v3)

Supersedes v2. v2 was reviewed by Codex and by Antigravity for over-engineering; both said: prove
one route first, do not build modules. Ledger with proof and reasoning:
`docs/reviews/2026-12-30-over-engineering-review.md`. Nothing is built yet.

## What v3 is

One private proof: **arkade:BTC → USDC on Base**, dust, driven by a small single-run script that
reuses the pinned `intent-solver@59e87dc` E2E flow. No reusable nuri client yet, no second
direction, no board bridge, no public discovery.

Why this direction first: the pinned *receive* planner (EVM → Arkade) hardcodes a 20+40 block
funding and claim cutoff and checks quote expiry before lock depth and age. On Base that cutoff is
12 s. The *send* planner has none of that, so it is not a launch dependency.

## Safety checks that cannot be skipped

1. Contract identity before approval or funding: `chainId === 8453`, the exact v6 address,
   `version() === 6`, `keccak256(code)` equal to the recorded runtime hash, and `hashValues` equal to
   the vector from the vendored source.
2. Covenant derived locally and byte-compared with `profile.lockup_address` **before either first
   lock**, using the real operator delay ladder and co-signer keys.
3. Deadline window in wall clock with the conservative cadence edge; never reveal the secret with
   less than the configured minimum left; refuse at or past the timelock.
4. Before the solver spends Arkade: successful canonical receipt at the swap address, the `Claim`
   event, the exact lock tuple, and `sha256(preimage) === expectedHash`.
5. Recovery note written atomically (temp file + rename, mode 0600) to gitignored `swaps/` before
   the first broadcast and before revealing the secret. No preimage in `proofs/` or git.
6. Caps in code: `MAX_SATS`, `MAX_USDC_UNITS` (USDC only for the first proof), gas for claim and
   refund, and `UnilateralExit.estimate` before boarding.
7. No public discovery and no stranger-funded locks until the mainnet proof exists.

## Two workstreams, not eight PRs

Reviewing the first integrated rehearsal as one change is the point: the risk is in the behaviour
where funds move, not in the files.

### A. The route (one owner)
- Run the pinned upstream send E2E with **zero skips** on a machine with pnpm, docker and foundry.
- Build the v6 contract in an isolated profile: default profile gets `skip = ["v6/**"]` (or v6 lives
  outside `contracts/`), own test directory, `contracts/out-v6/` gitignored. Both profiles pass on
  the combined tree.
- A single-run driver (`scripts/arkade-proof.mjs`, dry by default) on a Base fork plus Arkade
  regtest: verify contract and quote binding, compare the covenant before funding, one success, one
  no-claim recovery with a restart after a broadcast.
- Files: `docs/arkade-runbook.md`, `scripts/arkade-proof.mjs`, `solver/` (private config, no secrets).
- Reviewer command: the runbook, run twice; upstream E2E must execute, not skip.

### B. The facts (one owner)
- Read the live operator: enforced delay ladder, co-signer and emulator keys, VTXO expiry, minimum
  amounts, exit cost. Write `docs/arkade-operator.md`.
- Record the v6 deployment facts in `src/constants.mjs` (address, version, runtime hash).
- The ordering guard for this direction only, at the call site that can move money, with a test that
  a reversed ordering is rejected.
- The recovery note format and a stop-and-recover rehearsal.
- Files: `docs/arkade-operator.md`, `src/constants.mjs`, one guard in the driver, `test/*.test.mjs`.

## Gates

- **Gate A:** upstream send E2E green here with zero skips.
- **Gate B:** fork rehearsal green: one success, one no-claim recovery, restart after a broadcast,
  late-reveal refusal, non-canonical evidence cannot advance the Arkade spend.
- **Gate C:** mainnet dust, owner runs it: record Base lock and claim receipts, Arkade funding and
  claim ids, the common payment hash, both balance deltas.

## Order

1. A and B start together.
2. Gate A, then Gate B.
3. Deploy v6 to Base (needs the isolated build from A and the facts from B), about one cent.
4. Board sats only if spendable Arkade float is missing.
5. Gate C.

## Deferred, with the reason

| deferred | why | revisit |
|---|---|---|
| reusable nuri RFQ client, dual-encoding adapter, standalone SDK integration | ~3.5 days of modules before any route has run end to end | after Gate C |
| multi-deployment allowlist, cadence interval module, recovery state machine with `resume()` | one deployment, one measured cadence, one recovery rehearsal is enough for a dust proof | second deployment or second direction |
| second direction (EVM → Arkade), full failure matrix (reorg, multi-day Arkade refund, crash resume) | first proof is one route; the Arkade refund window is days | after Gate C, in dust |
| EURC corridor, aggregate exposure cap, chain-scoped RPC refactor | one asset, one chain, one capped run | before any public corridor |
| version-1 card, `settle: "arkade-rfq-1"`, two-bus bridge, SCHEMA v3 | zero contribution to a private proof; the trust-class decision in `SCHEMA.md` belongs before any public method | before public discovery |

Parked small findings are in `docs/parked.md`.

## Unverified

- Whether the pinned E2E client runs against a Base fork plus real `arkd` without patches.
- Whether the solver's config can satisfy the deadline checks on 0.2 s Base blocks at all; Gate A
  and Gate B answer it, and a failure becomes its own step.
- The enforced mainnet covenant delay ladder (workstream B reads it).
- `npm test -- <name>` does not filter: it runs every test. Use `node --test test/<file>.test.mjs`.
