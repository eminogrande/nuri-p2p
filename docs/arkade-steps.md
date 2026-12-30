# Arkade ↔ EVM in reviewable steps (v2, after two independent reviews)

Supersedes v1. v1 was reviewed by Codex and by Antigravity; both said **do not proceed as written**.
This version fixes what they found. Nothing here is built yet.

## What the reviews changed

| v1 problem | v2 fix |
|---|---|
| Deadline inequalities written by corridor name, sign ambiguous vs multi-day Arkade windows | P0: one truth table by asset direction, in wall-clock seconds, with a test that each direction rejects the other's ordering |
| `encodingFor(version, codehash)` impossible: immutable `DOMAIN_SEPARATOR` makes runtime hash unique per chain and address | P2: explicit allowlist of `{chainId, address, version, runtimeCodehash}`, one entry per deployment, checked by client and solver before approval or funding |
| v6 vendored into `contracts/v6/` under one Foundry profile: artifact collision, and repo pins solc 0.8.28 while v6 needs `^0.8.33` | P1: separate profile `[profile.v6]` with `src = "contracts/v6"`, `out = "contracts/out-v6"`, its own solc pin. No renaming of vendored files |
| v6 `lock`/`refund` arity asserted, then called unverified | S2 resolves arity, selectors and the full key vector from the vendored source, with a forge test. No "unverified until later" |
| S4 spent mainnet gas in Phase 0; S7/S8 could invite deposits before the client existed | S4 split: local deploy first, mainnet deploy after the regtest gates. S7/S8 private until both dust directions clear |
| No recovery-ledger step before mainnet | P4: atomic recovery note before the first broadcast, crash-resume test, hard gate |
| Covenant byte-compare after the first lock | S11b: derive and compare **before** either first lock |
| Solver's 20+40 block cutoff is 12 s on Base; cadence treated as a point | P3: `[fastest, slowest]` seconds-per-block bounds; gate that quote lifetime admits the finality policy; reject configs that cannot |
| `MIN_GAP_SECONDS` documented as 4200 | Code is `2*600+3600` = **4800**. Fixed in `SCHEMA.md`, plan, and in code: `takerDeadline` slack now scales with the maker's chain, claim needs real seconds left, refund filters the funded outpoint |
| Indicative open-RFQ bid treated as binding in S17 | S17: selection goes through directed close into the tested adapter |
| Arkade's operator cosigning vs `SCHEMA.md`'s "no operator" rule | P5: decide the trust class before S16 |

## Review protocol (unchanged, plus two rules)

1. One PR per step. Diff, the test command, at most three bullets on what to check.
2. Every guard ships with a test that goes red when the guard is deleted. The PR pastes the red run.
3. You run the test command yourself before merging.
4. Upstream code is never improved; the PR shows the empty diff against the pinned upstream.
5. Mainnet **value** moves only in Phase 3, dust, under caps the code enforces. Mainnet **gas** for a
   contract deploy is the one earlier exception, and only in the step that says so.
6. Anything not verified is written as **unverified** in the PR.
7. A step that finds a surprise stops; the surprise becomes its own step.
8. Every step states a reviewer command that is safe to run twice (dry or idempotent).
9. No step publishes to a public relay while real funds are at stake in an untested path.

## Pre-gates (write these before any implementation step)

### P0 Direction truth table
- For both directions: who holds `P`, who locks first, which leg's refund opens first, in wall-clock
  seconds, and which side's claim window must survive the other's reveal.
- Cross-check against `intent-solver` @ `59e87dc`: `spec/tla/EvmSend.tla`, `spec/tla/EvmReceive.tla`,
  `docs/rfq-protocol.md` L1568–1627.
- Ship as `docs/arkade-ordering.md` plus a test that each direction refuses the other's ordering.
- Reviewer command: `npm test -- ordering`. Size: 3 h.

### P1 Toolchain for v6
- `[profile.v6]` in `foundry.toml`: `src = "contracts/v6"`, `out = "contracts/out-v6"`, solc `0.8.33`.
- Reviewer command: `forge build --profile v6` with v3 build still green.
- Size: 1 h.

### P2 Contract identity
- `contractFacts(provider, address)` → `{ chainId, address, version, runtimeCodehash }`.
- `src/contracts.mjs`: allowlist of known deployments. `requireKnownContract(facts)` throws otherwise.
- Tested with a local anvil deployment fixture, so it ships before the mainnet deploy.
- Reviewer command: `npm test -- contracts`. Size: 2 h.

### P3 Cadence and finality as intervals
- `measuredBlockSeconds(provider, { sample = 6000 })` → `{ fastest, slowest, mean }`.
- Deadline math takes the bounds: slowest for the earlier deadline, fastest for the later one.
- Separate finality policy (`minConfirmations`, `minAgeSeconds`) from cadence.
- Gate: the configured quote lifetime must admit the finality policy; refuse configs that cannot.
- Note: the solver's own 20+40 block cutoff is 12 s on Base. That is their code; P3 states the
  requirement, S6 proves whether their config can meet it.
- Reviewer command: `npm test -- cadence`. Size: 3 h.

### P4 Recovery ledger
- `src/recovery.mjs`: atomic write (temp file + rename, mode 0600) of preimage, terms, addresses,
  tx hashes, before the first broadcast and again before revealing `P`.
- `resume()` re-reads the note and continues; a test kills the process mid-run and resumes.
- Hard gate before Phase 3.
- Reviewer command: `npm test -- recovery`. Size: 4 h.

### P5 Trust class decision
- Decide and write: Arkade methods are a separate trust class (operator cosigns every spend,
  unilateral exit after a delay). `SCHEMA.md` must say so before S16, not after.
- Size: 30 min, you decide.

## Phase 0 — the contract, locally

### S1 Vendor Boltz v6, build in its own profile
- Copy `ERC20Swap.sol` + `TransferHelper.sol` from `boltz-core` @ `a932d49` into `contracts/v6/`.
- Reviewer command: `diff` against the clone (empty), `forge build --profile v6`.
- Size: 30 min.

### S2 Resolve v6 ABI and key vector from source
- From the vendored source: `lock` and `refund` overload arities, `claim` overloads, selectors,
  `hashValues` argument order, `VERSION`.
- `test/contracts/ERC20SwapKeyV6.t.sol`: fixed six inputs → assert `hashValues == <vector>` and
  `swaps(key)` after `lock`. The vector's six inputs are written in the test, not elided.
- Reviewer command: `forge test --profile v6`. Size: 1 h.

### S3 `src/evm-htlc.mjs` serves both encodings, explicitly
- `swapKey(sw, { encoding })`, no default; `encoding` comes from `requireKnownContract` facts.
- `isLocked(provider, key, swap, { blockTag })` optional tag; a wrong-contract read throws.
- `preimageFromClaimTx` reads the `Claim` log from a successful canonical receipt at `swap` and
  checks `sha256(preimage) === expectedHash`; calldata parsing stays only as a checked fallback.
- Bigint amounts supported (18-decimal tokens exceed `Number.isSafeInteger`).
- Reviewer command: `npm test -- evm-htlc`, with red runs pasted for each removed guard.
- Size: 1 day.

## Phase 1 — their solver, our machine, nothing public, no money

### S4 Local v6 deployment (anvil)
- Deploy v6 to anvil; add the allowlist entry; assert facts and the key vector on chain.
- Reviewer command: `node scripts/deploy-erc20swap.mjs --v6 --anvil` (idempotent, no mainnet).
- Size: 1 h. **Mainnet deploy moves to S16.**

### S5 Their EVM end-to-end suite green here, unmodified
- Clone at `59e87dc`, run the `evm` e2e group on their stack.
- Reviewer command: the runbook line in `docs/arkade-runbook.md`, run twice.
- Size: 2 h.

### S6 Base config, corridors dark
- `solver/base.config.json`, no secrets: `rails.evm.base` pointing at the **anvil** address first,
  explicit cadence bounds, explicit `minConfirmations`/`minAgeSeconds`, `directClaimsOnly: true`.
- Price feed per asset: source URL, staleness limit, spread bound, depeg guard — written down.
- Sub-second `secondsPerBlock` handling in their config verified (does it truncate margins to 0?).
- Reviewer command: solver boots; a typo in any value is refused at boot.
- Size: 3 h.

### S7 Quote only, private, funding disabled
- Corridors enabled against anvil with caps; `rfq_request` from our minimal client (S9a) returns a
  quote. No funding path reachable: the solver has no float and the corridor's funding is disabled.
- Prove the quote's `evm_timeout_block` leaves the required wall-clock window at measured bounds.
- Reviewer command: `node scripts/arkade-quote.mjs --anvil` (dry).
- Size: 3 h.

## Phase 2 — our client, regtest loop, no money

### S9a Direction-specific wire fixtures and a minimal request client
- `src/arkade-rfq.mjs`: `rfqRequest` / `readQuote` per direction, from fixtures captured at
  `59e87dc`. At that revision `emulator_pubkey` is optional (defaults to the solver's key) and the
  EVM quote carries no `contract_version`: bind the quote instead to the authenticated solver,
  `rfq_id`, pair, amounts, payment hash and expected contract profile.
- Reviewer command: `npm test -- arkade-rfq`. Size: 1 day. **Before S7.**

### S10 EVM leg on anvil, with full evidence
- Approve, lock, `swaps(key)` at a pinned block, depth + age finality, claim, refund.
- Evidence required before advancing: known contract facts, exact swap tuple, successful canonical
  receipt at `swap`, `Claim` event, `sha256(preimage) == expectedHash`, configured depth and age.
- Token allowlist: only USDC and EURC; verify actual funding (`safeTransferTokenFrom` accepts empty
  return data, so an EOA "token" would lock nothing).
- Never reuse a `preimageHash`.
- Reviewer command: `npm test -- arkade-evm` plus one anvil run. Size: 1 day.

### S11a Pinned SDK and standalone covenant derivation
- Install `@arkade-os/sdk@0.5.20` + `@arkade-os/swap@0.1.22` (VHTLC.ScriptV2 was removed in 0.1.24).
- Standalone tests: derive the covenant from `(P, refund_locktime, solver_pubkey, receiver_pk_script,
  own keys, operator key, emulator key, delay ladder)`; one byte changed → different address.
- Reviewer command: `npm test -- vhtlc`. Size: 4 h.

### S11b Regtest loop, EVM → Arkade, claim path
- Order: request → verify quote → **derive covenant and byte-compare `profile.lockup_address` before
  either first lock** → lock on anvil → wait for the solver's Arkade funding → claim → confirm the
  solver claimed EVM.
- Reviewer command: `node scripts/prove-arkade.mjs --anvil`, twice. Size: 1 day.

### S12a Regtest loop, Arkade → EVM, claim path
- Same script, other direction. Size: 4 h.

### S12b Failure paths
- Refunds in both directions at the contract's deadline.
- Restart recovery (kill mid-run, resume from the note).
- Late funding, a reorg on the EVM side, and a secret exposed by a failed claim.
- Reviewer command: `npm test -- arkade-failures` plus the script's `--fail=<case>` runs.
- Size: 1 day.
- **Gate 2:** both directions and every failure path green on regtest.

## Phase 3 — mainnet, dust

### S13 Board sats, verify the real operator first
- Read the operator's enforced parameters (delay ladder, co-signer keys, VTXO expiry) and record them.
- Board ~10,000 sats under `MAX_SATS`; `UnilateralExit.estimate` read-only.
- Refuse if exit cost exceeds what the VTXO holds.
- Reviewer command: `node scripts/arkade-board.mjs` (dry first). Size: 2 h + one tx.

### S14 Mainnet v6 deploy
- Deploy v6 to Base; add the allowlist entry; assert facts, selectors and the key vector.
- Reviewer command: `node scripts/deploy-erc20swap.mjs --v6 --execute`. Size: 1 h, 1 cent.

### S15 Mainnet swap, EVM → Arkade
- Caps in code: `MAX_SATS`, `MAX_UNITS` for **both** USDC and EURC; refuse above.
- A quote that fits both asset bounds and the Arkade minimum after fees, priced from a correct
  directional feed. Gas budget for claim **and** refund. Aggregate exposure cap.
- Chain-scoped, verified RPCs; restart-safe transaction tracking (our `fill.mjs` hardcodes Base).
- Reviewer command: dry, then `--execute`. Size: 1 h + your review.

### S16 Mainnet swap, Arkade → EVM
- Same, other direction, with the boarded sats. Refund path stays on regtest: the Arkade window is days.
- **Gate 3:** one proof each direction.

## Phase 4 — public, then the board

### S17 Publish the version-1 card
- Only after Gate 3. Before that: local pin or inline bid for discovery tests.
- Markets `arkade:bitcoin/slip44:0` ↔ `eip155:8453/erc20:0x8335…2913` and the EURC one; our own
  publisher, since the pinned reference publisher drops EVM markets.
- Reviewer command: a discovery client resolves it; a v0-only reader rejects it whole.
- Size: 3 h.

### S18 `settle: "arkade-rfq-1"` on the board
- `src/settle-arkade.mjs` with `{ id, parse, describe }`; state the import point in `board.mjs`
  (today it imports only `settle-seaport.mjs`) and that `fetchIntents` passes no `heights`, so
  deadline-class `parse()` answers `need_chain_heights`.
- The quote verifier must require the signer to equal the quoted refund address.
- Size: 4 h.

### S19 Two buses, one board
- Publish nuri intents as `rfq_open` (24860); ingest `rfq_bid` (24859) as **indicative**; selection
  happens by directed close into the adapter tested in Phase 2/3.
- Reviewer command: `npm test -- board` plus one relay round trip. Size: 1 day.

### S20 SCHEMA v3 and the trust table
- Method ids, legs, per-method trust column: who cosigns, who can refund, what the deadline is.
- Size: 2 h.

## Order

P0–P5 → S1 → S2 → S3 → S4 → S5 → S9a → S6 → S7 → S10 → S11a → S11b → S12a → S12b → (Gate 2) →
S13 → S14 → S15 → S16 → (Gate 3) → S17 → S18 → S19 → S20.

| phase | our time | proves |
|---|---|---|
| pre-gates | 2 days | ordering, identity, cadence, recovery, trust class |
| 0–1 | 2 days | contract known, solver runs here, quotes privately |
| 2 | 5 days | our client completes both directions and every failure path on regtest |
| 3 | 1 day + waits | the same on mainnet, dust |
| 4 | 2 days | public discovery, then the nuri board |

## Still unverified

- Whether the solver's config can satisfy P3 on Base at all, or whether its 20+40 block cutoff must
  be patched. S6 finds out.
- The enforced mainnet covenant delay ladder. S13 reads it; Marco's answer would remove the risk.
- `intent-solver`'s e2e on Base specifically (only regtest + anvil today).
