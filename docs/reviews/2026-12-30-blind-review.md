# Review ledger: blind review of v3

Date 2026-12-30. Two read-only reviews, blind to `docs/reviews/**`, `docs/parked.md` and
`docs/arkade-plan.md`: Codex (`gpt-6.2-sol`, xhigh) and Antigravity (`gemini-helium`, high).
Both verdicts: hold mainnet until the rehearsal passes, and cut what does not protect a dust run.
Codex: keep send, one owner, one integrated gate. Antigravity: fix five must-haves, cut the
repo-elegance items, run the dust proof.

## Cuts both reviewers agreed on

### C1 One owner, one gate
severity: major · both
- Claim: two workstreams create handoffs and collisions (B owns facts that depend on A's deploy; B
  also owns a guard inside A's driver).
- Proof: `docs/arkade-steps.md` v3 lines 37-54, 67-73.
- Why: the risk is in the behaviour where funds move, and a file split does not isolate that.
- Decision: v4 has one owner, sequential, one rehearsal gate. Upstream E2E stays a diagnostic.
- Where: `docs/arkade-steps.md` v4.

### C2 No permanent v6 vendoring, no constants entry, no docs or `solver/` directory
severity: minor · both
- Claim: a dual Foundry profile is only needed if v6 is committed into this repo; deployment facts
  in `src/constants.mjs` contradict the convention stated in `scripts/prove-swap.mjs:87`; separate
  operator and runbook documents and a checked-in config are repeatability, not runtime safety.
- Proof: `foundry.toml:1-7`; `scripts/prove-swap.mjs:87`; v3 lines 40-41, 43, 50-51.
- Why: none of it changes what a dust run can lose.
- Decision: v4 builds v6 outside the repo if needed, records deployment facts in
  `proofs/erc20swap-v6-deploy.json`, and keeps operator facts in the run log.
- Where: v4 steps 1 and 3.

### C3 Board only with `MAX_SATS` and an exit-cost sanity check
severity: minor · both
- Claim: the exact pre-boarding swap estimate is premature; upstream's estimator needs a registered
  contract and funded outpoints.
- Proof: `intent-solver@59e87dc packages/solver-arkade/src/arkade/unilateralExit.ts:366-379`.
- Decision: representative recourse estimate plus a fee reserve, then check the real outpoint.

### C4 Check #7 is policy, not a runtime check
severity: minor · Antigravity
- Claim: "no public discovery" cannot be enforced by a private single-run script.
- Proof: v3 line 29.
- Decision: kept as a rule in v4, not as a check in the driver.

## Additions both reviewers required

### A1 v3/v6 isolation must be explicit
severity: blocker · Antigravity
- Claim: everything in this repo is v3 (`abi.encodePacked`); the pinned solver is v6 (`abi.encode`).
  Reusing `src/evm-htlc.mjs` or `proofs/erc20swap-deploy.json` on the v6 leg computes a key that
  does not exist on chain.
- Proof: `contracts/ERC20Swap.sol:12,230`; `src/evm-htlc.mjs:69`; `proofs/erc20swap-deploy.json:14`;
  `intent-solver@59e87dc packages/solver-rails-evm/src/evm/erc20Swap.ts:105-108`.
- Why: a lock that funds and cannot be found is a lost lock.
- Decision: v4 step 1 forbids it in writing and requires the v6 vector before approval.
- Where: v4 step 1.

### A2 Trace-capable RPC, or direct claims only
severity: blocker · both (Codex named it the most likely first failure)
- Claim: the solver calls `assertClaimTraceSupport` at quote admission and refuses the quote when
  `debug_traceTransaction` (`callTracer`, `withLog: true`) is unavailable.
- Proof: `intent-solver@59e87dc packages/solver-corridors-evm/src/send/evmOrchestrator.ts:796`,
  `packages/solver-rails-evm/src/evm/claimTraceProbe.ts:159-162`.
- Why: the first quote is refused before any funds move; a stranger would read that as a broken venue.
- Decision: v4 step 2 uses `directClaimsOnly: true` with owner EOAs and records why.
- Where: v4 step 2.

### A3 Bind the intent before funding, and budget both clocks at dispatch
severity: major · Codex
- Claim: before the client funds, bind RFQ id, payment hash, roles, destinations, amounts, chain,
  contract and expiry to the local request and derived covenant; verify the Arkade outpoint is
  spendable and survives the refund horizon; recheck the Base window immediately before the first
  RPC that can expose the secret; reject a canonical claim that is below the finality threshold too.
- Proof: `intent-solver@59e87dc packages/solver-corridors-evm/src/wire/evmPayloads.ts:138-183`,
  `packages/solver-corridors-evm/src/send/evmOrchestrator.ts:548-597`,
  `packages/solver-rails-evm/src/evm/claimEvidence.ts:149-167`.
- Why: the upstream E2E client funds the solver's address directly, so the E2E cannot stand in for
  our local derivation and window checks.
- Decision: v4 steps 4 and 5.
- Where: v4.

### A4 Recovery must return both principals
severity: major · Codex
- Claim: kill the driver after a broadcast and before acknowledgement, reconcile by persisted
  transaction identity or exact outpoint, and show the Base refund and the Arkade refund to their
  intended wallets. The upstream no-claim test ends after the EVM refund.
- Proof: `intent-solver@59e87dc test/e2e/evmSendSwap.e2e.test.ts:341-364`,
  `packages/solver-corridors-evm/src/db/evmSendSwaps.sql.ts:89-96`.
- Why: a rehearsal that recovers one leg proves half of the safety claim.
- Decision: v4 step 5; proof output stores receipt hashes, not the raw `Claim` log, which carries
  the preimage.
- Where: v4.

### A5 Live cadence and the timelock clock
severity: major · Antigravity
- Claim: measure `secondsPerBlock` on the live chain, probe `block.number` against
  `eth_blockNumber`, and include the signing endpoint in tip sampling.
- Proof: `scripts/prove-swap.mjs:118-124`; `intent-solver@59e87dc
  packages/solver-rails-evm/src/evm/timelockClock.ts:11-39`.
- Why: a mismatched height or a stale cadence corrupts every wall-clock deadline.
- Decision: v4 step 2. The signing-endpoint gap in the legacy script was fixed in `a0e7edc`.

## Correctness of the last fixes

### F1 claimWindowOk is sound; the tests had gaps
severity: minor · both
- Proof: `src/evm-htlc.mjs:51-60`; `test/evm-htlc.test.mjs:54-65`.
- Decision: added `minSeconds: Infinity`, `NaN` and negative-cadence assertions (`8fd640e`).

### F2 Claim-time tip sampling omitted the signing endpoint
severity: major · both
- Proof: `scripts/prove-swap.mjs:449-453` (old).
- Decision: fixed in `a0e7edc` (signing endpoint included). Provider timeouts, `.destroy()` and a
  post-startup speedup below 0.2 s are parked (P12, P13).

### F3 The 1200 s slack floor had a hollow test
severity: major · Antigravity
- Claim: on a Bitcoin taker chain `2 * takerSeconds` is already 1200 s, so deleting the floor left
  every test green.
- Proof: `test/swap.test.mjs:42-56` (old).
- Why: a guard whose test cannot fail protects nothing (CONTRIBUTING rule 2).
- Decision: fixed in `8fd640e` with a fast-to-fast pair (Ethereum maker, Base taker) where the floor
  is the only thing left, plus a one-block boundary case.
- Where: `test/swap.test.mjs`.

### F4 Refund-mode accounting assumed two nominal fees
severity: major · both
- Claim: sub-dust change is dropped into the miner fee, so the wallet delta is not `2 * fee`.
- Proof: `scripts/prove-swap.mjs:319` and the refund assertion (old).
- Decision: fixed in `a0e7edc`; the expected delta is computed from the actual funding and refund
  transactions.
- Where: `scripts/prove-swap.mjs`.

### F5 Minimum claim window was "positive"
severity: minor · Codex
- Decision: 60 s floor in `a0e7edc`. A `takerDeadline` minimum window is parked (P14).

## Direction

Both confirmed send first, with proof: `intent-solver@59e87dc
packages/solver-core/src/core/evmReceivePlan.ts:50-63` (`EVM_RECEIVE_FUND_LANDING_BLOCKS = 20`,
`EVM_RECEIVE_CLAIM_LANDING_BLOCKS = 40`, margin 60 blocks, comment assumes 2 s Base blocks) and
`:143-155` (expiry checked before depth and age). At 0.2 s, 60 blocks is 12 s. Send has no such
cutoff and funds USDC only after eligible Arkade collateral.

## Verdict

v4 implements the cuts and the additions. Nothing is built. The next action is the owner's review
of `docs/arkade-steps.md` v4, then step 1.
