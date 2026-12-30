# Review ledger: `arkade-steps.md` v1

Date 2026-12-29/30. Two independent read-only reviews of the v1 step plan and of the sensitive
code: Codex (`gpt-6.2-sol`, xhigh) and Antigravity (`gemini-helium`, high). Both verdicts:
**do not proceed as written**.

Sources: this repo at `ee2fa0c`; `arkade-os/intent-solver` @ `59e87dc`; `arkade-os/ts-sdk` @
`8de87f0`; `BoltzExchange/boltz-core` @ `a932d49`. The raw research reports that fed the plan were
in `/tmp` and are gone with the VPS restart; the review threads hold the full text:
[Codex review](t3-thread://v2/31438fc6-9fe2-4e5a-ab2d-d43c0de71a7d/thread:delegated-task:command%3Amcp%3A7a1dea65-9c70-4cc2-971b-ece99187254c%3Adelegate-task%3A5288620f-b5f6-4737-9b9b-1403ef5d830e),
[Antigravity review](t3-thread://v2/31438fc6-9fe2-4e5a-ab2d-d43c0de71a7d/thread:delegated-task:command%3Amcp%3A7a1dea65-9c70-4cc2-971b-ece99187254c%3Adelegate-task%3Acb3f5fd7-8f7f-404d-94a5-97bb0c4960d7).

Format per finding: claim, proof, why, decision, where.

## Blockers

### B1 Deadline inequalities were written by corridor name
severity: blocker · reviewers: Codex B1, Antigravity B1
- Claim: v1 S9 wrote `evm_timeout + margin <= refund_locktime` "for receive, the reverse for send",
  which can invert which leg must refund first.
- Proof: v1 `docs/arkade-steps.md:95`; Codex cites `intent-solver@59e87dc docs/rfq-protocol.md`
  L1568–1627 and `src/settle-htlc.mjs:38`; Antigravity cites `spec/tla/EvmSend.tla`,
  `spec/tla/EvmReceive.tla`, `src/quote.mjs:91-104`.
- Why: the client holds the secret and claims first in both directions, so the first locker's refund
  must open after the second locker's. Getting it backwards lets one side refund and still claim.
  Arkade's Arkade-side refund window is days, so the sizes are not comparable by eye.
- Decision: not fixed in code. v2 makes it pre-gate P0: one truth table by asset direction, in
  wall-clock seconds, cross-checked against the TLA specs, plus a test that each direction refuses
  the other's ordering.
- Where: `docs/arkade-steps.md` P0.

### B2 The solver's funding cutoff is 12 seconds on Base
severity: blocker · reviewer: Codex B2
- Claim: the pinned receive planner hardcodes 20 blocks for funding plus 40 for claiming and
  rechecks at broadcast; it also checks quote expiry before depth and age.
- Proof: `intent-solver@59e87dc packages/solver-core/src/core/evmReceivePlan.ts:50-63`,
  `packages/solver-rails-evm/src/evm/config.ts:252-271`; Base documents 200 ms blocks since Denim
  (`docs.base.org/upgrades/denim/migrate-from-flashblocks`); our own measurement: 6000 blocks in
  1200 s.
- Why: 60 blocks is 12 s of wall clock, which cannot hold observation, inclusion, retries and
  recovery. A quote can be refused after a client already committed.
- Decision: v2 P3 requires `[fastest, slowest]` cadence bounds and a gate that the quote lifetime
  admits the finality policy; v2 S6 proves whether their config can satisfy it at all. Whether their
  code must be patched is deliberately left open until S6.
- Where: `docs/arkade-steps.md` P3, S6.

### B3 v6 build and contract identity were specified wrongly
severity: blocker · reviewers: Codex B3, Antigravity B2 + B4
- Claim: v6 needs solc `^0.8.33` while the repo pins 0.8.28; v6 has five- and six-argument `lock` and
  `refund` overloads; a runtime-codehash guard is not portable because `DOMAIN_SEPARATOR` is immutable
  and embeds chain id and address; v1 sequenced the guard (S3) before the deploy (S4).
- Proof: `foundry.toml:6`; `boltz-core@a932d49 contracts/ERC20Swap.sol` (`VERSION = 6`, overloads);
  `intent-solver@59e87dc packages/solver-rails-evm/src/evm/erc20Swap.ts:112-176`;
  `contracts/ERC20Swap.sol:14,38-46`.
- Why: a wrong compiler pin or a guessed encoding produces a contract that locks and then cannot be
  found. A codehash check that is expected to be equal across deployments is a check that never
  passes, so it would be disabled by whoever hits it first.
- Decision: v2 P1 (separate Foundry profile and solc pin, no renamed vendored files), v2 P2 (explicit
  allowlist of `{chainId, address, version, runtimeCodehash}`, one entry per deployment, tested with
  an anvil fixture so it ships before mainnet), v2 S2 resolves arity, selectors and the full key
  vector from the vendored source.
- Where: `docs/arkade-steps.md` P1, P2, S1–S3.

### B4 Mainnet spend and public discovery were scheduled before the client and recovery existed
severity: blocker · reviewer: Codex B4
- Claim: v1 S4 deployed to Base mainnet in Phase 0; v1 S7/S8 enabled corridors and published a card
  while zero Arkade float existed, which cannot stop a stranger from funding a quoted lock.
- Proof: v1 steps S4, S7, S8; `intent-solver@59e87dc packages/solver-app/src/admin/routes/card.ts:128-140`;
  `ts-sdk@8de87f0 packages/solver-discovery/src/signedCardDiscovery.ts:37-59`.
- Why: an advertised, quotable corridor with no tested client invites real deposits into an untested
  path. The money is then the stranger's problem, and ours.
- Decision: v2 splits the deploy (local S4, mainnet S14), keeps S7 private with funding unreachable,
  and moves public card publication to S17, after both dust directions clear.
- Where: `docs/arkade-steps.md` S4, S7, S14, S17; protocol rule 9.

### B5 No recovery ledger step before mainnet
severity: blocker · reviewer: Antigravity B3
- Claim: plan issue #9 (durable preimage and recovery material) had no step in v1.
- Proof: v1 `docs/arkade-steps.md` Phase 3 steps S13–S15; `docs/arkade-plan.md:112`; the pattern
  exists in `scripts/prove-swap.mjs:251-277`.
- Why: a crash between funding and claiming without a durable note is a lost preimage, which is a
  lost lock.
- Decision: v2 P4 (atomic note before first broadcast and before revealing, crash-resume test) as a
  hard gate before Phase 3.
- Where: `docs/arkade-steps.md` P4.

### B6 Foundry artifact collision
severity: blocker · reviewer: Antigravity B4
- Claim: vendoring v6 into `contracts/v6/` under the current profile collides, because both versions
  define `contract ERC20Swap` and `library TransferHelper`.
- Proof: `foundry.toml:2` (`src = "contracts"`); `contracts/ERC20Swap.sol`; `boltz-core@a932d49`
  same names.
- Why: artifacts keyed by file and contract name overwrite each other, so a build could pass against
  the wrong bytecode.
- Decision: v2 P1, separate profile with `src = "contracts/v6"` and `out = "contracts/out-v6"`.
- Where: `docs/arkade-steps.md` P1.

## Majors

### M1 Wire details were assumed
severity: major · reviewer: Codex M1
- Claim: at the pinned revision `emulator_pubkey` is optional and defaults to the solver's key, the
  EVM quote carries no `contract_version`, and which side supplies the timeout and refund address
  differs by direction.
- Proof: `intent-solver@59e87dc packages/solver-corridors-evm/src/wire/evmPayloads.ts:67-220`,
  `packages/solver-core/src/core/rfqProtocol.ts:32-37`.
- Why: a request built from the wrong assumption is refused, or a quote is accepted that does not
  belong to this solver and this swap.
- Conflict: Antigravity M10 states the solver schema *requires* `profile.emulator_pubkey` and that the
  SDK builders omit it. The two reviews disagree; the pinned source cited by Codex is the one v2 S9a
  reads, and the disagreement is recorded here rather than silently resolved.
- Decision: v2 S9a builds direction-specific fixtures from the pinned source and binds each quote to
  the authenticated solver, `rfq_id`, pair, amounts, payment hash and contract profile.
- Where: `docs/arkade-steps.md` S9a.

### M2 A claim one block before the deadline races the refund
severity: major · reviewers: Codex M3, Antigravity M14 + M15
- Claim: `lock()` accepts an elapsed timelock, neither `claim` overload checks the deadline, and
  `refund` opens at `block.number >= timelock`. Checking `tip < timelock` is true at
  `tip == timelock - 1`, which on a 0.2 s chain is one block from a refund.
- Proof: `contracts/ERC20Swap.sol:76,135,192`; `src/evm-htlc.mjs:38`; the v1 claim gate in
  `scripts/prove-swap.mjs`.
- Why: the reveal can land in the same block as, or after, the counterparty's refund. The maker would
  have shown the secret and lost the leg.
- Decision: fixed now. `claimWindowOk(timelock, tip, { secondsPerBlock, minSeconds })` in
  `src/evm-htlc.mjs`; `prove-swap.mjs` refuses to reveal with under `CLAIM_MIN_SECONDS` (default 300)
  of measured wall clock left. Tests cover the 0.2 s case, the 12 s case, and zero or negative inputs.
- Where: commit with this ledger.

### M3 Cadence was a point estimate, and the guard was too loose
severity: major · reviewers: Codex M4, Antigravity M6
- Claim: the proof script measures a 6000-block Base mean and then still computes with the constant
  `0.2`; a 2x guard admits 0.38 s; `takerDeadline` subtracted two Bitcoin blocks regardless of
  `giveChain`; one log line still multiplied by 2.
- Proof: `src/settle-htlc.mjs:20,88` (before the fix); `scripts/prove-swap.mjs:113,389,396`.
- Why: a deadline sized for 0.2 s that lands at 0.38 s eats a third of the 4800 s gap. A hardcoded
  Bitcoin slack is the wrong size on any other give chain.
- Decision: partly fixed now: slack scales with `makerSeconds`; the stale log uses `measuredBase`;
  `claimWindowOk` uses the measurement. The interval treatment (`[fastest, slowest]`, slowest for
  the earlier deadline) is v2 P3, not improvised here.
- Where: this commit; `docs/arkade-steps.md` P3.

### M4 Refund mode did not bind the outpoint
severity: major · reviewers: Codex M5, Antigravity M13
- Claim: the claim path filtered the funded outpoint, the refund path took any sole confirmed output
  at the address.
- Proof: `scripts/prove-swap.mjs:406` versus `:463` before the fix.
- Why: an address can be reused once its script is public; a third-party deposit to the same script
  could be swept, or trip the "expected exactly one" check.
- Decision: fixed now. Both paths use `isFundingUtxo` (txid, vout, value, confirmed).
- Where: this commit.

### M5 Preimage extraction is not bound to a verified claim
severity: major · reviewers: Codex M2, Antigravity M8
- Claim: `preimageFromClaimTx` parses five-word calldata, does not check `tx.to`, receipt status, or
  `sha256(preimage)`, and throws on six-argument or relayed claims.
- Proof: `src/evm-htlc.mjs:92-109`; `contracts/ERC20Swap.sol:33,94-121`.
- Why: a reverted or foreign transaction with the right selector yields bytes that are not a reveal.
- Decision: not fixed now (it touches the Arkade leg, which does not exist yet). v2 S3 reads the
  `Claim` event from a successful canonical receipt at the swap address and checks the hash; calldata
  parsing stays as a checked fallback.
- Where: `docs/arkade-steps.md` S3.

### M6 Mainnet risk budget was not executable
severity: major · reviewer: Codex M6
- Claim: v1's example `0.05 USDC ↔ 10,000 sats` implies 500 USDC/BTC, and a one-USDC ceiling fits
  10,000 sats only below 10,000 USDC/BTC before fees; caps did not cover EURC; gas for refund and an
  affordable exit were not required; `src/fill.mjs` hardcodes Base RPCs and static network.
- Proof: v1 steps S13–S15; `src/fill.mjs:23,192`.
- Why: a smoke test priced in the wrong direction, or a refund that cannot pay its gas, is a lost
  lock.
- Decision: v2 S15 requires caps for BTC, USDC and EURC, a correctly directed feed, gas for claim
  and refund, an aggregate exposure cap, and chain-scoped verified RPCs with restart-safe tracking.
- Where: `docs/arkade-steps.md` S15.

### M7 Trust class and board wiring
severity: major · reviewers: Codex M7, Antigravity M11 + M16
- Claim: `SCHEMA.md` and `src/settle.mjs` state "any taker, no operator", while Arkade needs an
  operator to cosign every spend; the board hardcodes schema v2; `fetchIntents` passes no heights, so
  deadline-class `parse()` answers `need_chain_heights`; `board.mjs` imports only `settle-seaport.mjs`;
  the quote verifier does not require the signer to equal the quoted refund address; an open-RFQ bid
  is indicative, not binding.
- Proof: `SCHEMA.md:25-27`; `src/settle.mjs:10-12`; `src/board.mjs:9,38,127`; `src/quote.mjs:84`.
- Why: a method that needs an operator must not sit under a rule that promises none, and a selection
  made on an indicative bid has no settlement to enforce.
- Decision: v2 P5 (you decide the trust class before S16), S18 states the import point and the signer
  binding, S19 selects by directed close.
- Where: `docs/arkade-steps.md` P5, S18, S19.

### M8 v1 broke its own review protocol
severity: major · reviewer: Antigravity M9
- Claim: rule 5 (no mainnet before Phase 3) conflicted with S4; red runs were required for one guard
  only; S11, S12 and S17 exceeded one sitting; several steps had no safe-to-rerun command; caps were
  missing for boarding and for EURC.
- Proof: v1 steps and protocol section.
- Why: a protocol that the plan itself breaks is not a protocol.
- Decision: v2 protocol rules 5, 8 and 9; S11 split into S11a/S11b; S12 split into S12a/S12b; every
  guard gets a red run; caps on every mainnet step.
- Where: `docs/arkade-steps.md` protocol and Phase 2/3.

### M9 Unspecified solver-side inputs
severity: major · reviewer: Antigravity M10
- Claim: no price-feed source, staleness limit, spread bound or depeg guard; no concrete
  `minConfirmations`/`minAgeSeconds`; no check that `intent-solver` accepts fractional seconds per
  block without truncating margins to zero; no provenance for `emulator_pubkey`; no rule for Nostr
  keys used with NIP-44; a card published with zero float.
- Proof: v1 steps S6–S8; `src/board.mjs:109` (throwaway keys today).
- Why: a solver quoting from a stale or wrong feed is a solver that pays for its own mistake.
- Decision: v2 S6 writes feed source, staleness, bounds and finality down, and checks the sub-second
  handling; S17 stays private until Gate 3.
- Where: `docs/arkade-steps.md` S6, S17.

### M10 The gap constant was documented as 4200
severity: major · reviewer: Antigravity M7
- Claim: `MIN_GAP_SECONDS` is `2 * 600 + 3600` = 4800 s; `SCHEMA.md` and the plan said 4200.
- Proof: `src/settle-htlc.mjs:36`; `SCHEMA.md:46,54`; `docs/arkade-plan.md`.
- Why: a reader sizing a deadline from the docs would be 600 s short of the enforced rule.
- Decision: fixed now in `SCHEMA.md` and the plan. My earlier spoken answer of "70 minutes" was wrong;
  it is 80 minutes.
- Where: this commit.

## Parked (small, see `docs/parked.md`)

- P1 `src/btc.mjs`: `readScript` does not re-validate hash and pubkey lengths or timeout bounds;
  `claimTx` does not enforce a 32-byte preimage; `spend()` has no dust floor, max-fee sanity, or
  unconfirmed-UTXO filter; `preimageFromWitness` does not verify the hash.
- P2 `src/evm-htlc.mjs`: `Number.isSafeInteger(amount)` excludes 18-decimal tokens; `claimTx` and
  `refundTx` do not check `amount > 0`; `lockTx` does not check `timelock > tip`; `isLocked` takes
  no block tag. v2 S3 covers the parts the Arkade leg needs.
- P3 Contract caveats that stay as they are: no fee-on-transfer support, `TransferHelper` accepts
  empty return data, direct token transfers to the contract are stuck, `lockPrepayMinerfee` forwards
  all gas. v2 S10 restricts the rail to USDC and EURC and verifies actual funding.
- P4 Whether `mainnet.base.org` supports `debug_traceTransaction` with `callTracer`. v2 S6 uses
  `directClaimsOnly: true`, which removes the need.
- P5 Arkade-issued assets ↔ EVM: no corridor upstream, out of scope.

## Verdict

Both reviewers: do not proceed until the plan is corrected. v2 corrects the plan; nothing in Phase 0
has started. The next action is your review of `docs/arkade-steps.md` v2, then P0.
