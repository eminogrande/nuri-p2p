# Arkade ↔ EVM: plan, blockers, issues

Investigated 2026-12-29 against `arkade-os/intent-solver` @ `59e87dc` (v0.9.0),
`arkade-os/ts-sdk` @ `8de87f0` (`@arkade-os/swap` 0.1.28), `arkade-os/solver-registry` @ `e3b46e0`,
`BoltzExchange/boltz-core` @ `a932d49`. Read-only. No funds moved.

## 0. Where we stand

| claim | state |
|---|---|
| nuri ERC-20 ↔ ERC-20 on Base, one transaction (Seaport) | proven on mainnet |
| nuri BTC ↔ USDC, two locks one secret (Bitcoin HTLC + Boltz v3) | proven on mainnet |
| Arkade solver code for `arkade:BTC ↔ ethereum:<token>` | implemented, E2E on regtest + anvil only |
| Arkade EVM client (SDK funds, locks, claims) | does not exist; SDK refuses EVM funding |
| Any Arkade card advertising a Base ERC-20 market | none exists |
| Arkade-issued asset ↔ ERC-20 corridor | PR #44, open, stale, no E2E |

So: **arkade:BTC ↔ USDC/EURC on Base is the only reachable Arkade/EVM pair.**
Arkade assets (USDA etc.) have no EVM leg at all.

## 1. Architecture

```mermaid
flowchart LR
  A[nuri agent<br/>has arkade BTC] -->|rfq_open 24860<br/>or nuri intent 38384| B[(Arkade Nostr relay<br/>nostr.arkade.sh)]
  C[nuri agent<br/>has USDC on Base] -->|rfq_open 24860| B
  B -->|rfq_bid 24859<br/>sealed quotes| A
  B -->|rfq_bid 24859<br/>sealed quotes| C
  B --> D[Arkade intent-solver<br/>the solver]
  D -->|erc20 swap 5-arg lock<br/>ERC20Swap on Base| E[(Base)]
  D -->|arkade VHTLC<br/>client-funded covenant| F[(Arkade operator<br/>arkd)]
  style D fill:#ddffdd
  style F fill:#ddddff
```

Two ways to use it, and we need only one at first:

1. **nuri runs the Arkade solver** (config only, no code). `rails.evm.base` points at our
   `ERC20Swap`, `assets."USDC@base"`, corridors both ways. We are the liquidity. This is the
   shortest path to a live arkade:BTC ↔ USDC market.
2. **nuri is a client of Arkade solvers.** Needs the EVM client half we would write ourselves
   (`src/evm-htlc.mjs` is 80% of it) plus the Arkade VHTLC derivation the current SDK dropped.
   Nothing on the other side to trade with today.

Recommendation: **1 first, 2 second.** One machine, one solver, both legs ours, and every
failure is ours to debug.

## 2. Blockers

### B1 — Contract version mismatch (hard)

| | nuri Base deployment | Arkade solver expects |
|---|---|---|
| contract | Boltz `ERC20Swap` v2.1.3 | Boltz `ERC20Swap` v6 |
| `version()` | 3 | 6 |
| key | `keccak256(abi.encodePacked(...))` 156 bytes | `keccak256(abi.encode(...))` 192 bytes |
| `lock` | 5 args, `0x91644b2b` | 6 args, `0xe64fafcc` |
| `refund` | 5 args, `0x36504721` | 6 args, `0x0e5bbd59` |

Same six fields, different `swaps(bytes32)` key. A lock can be funded and then read as absent.
Arkade's backend never checks `version()` or the code hash, so misconfiguration is silent.

Fix: deploy Boltz v6 `ERC20Swap` on Base (one cent of gas) and point `rails.evm.base.htlcAddress`
at it. Keeps their rail untouched. The v3 contract stays as nuri's own proven rail.

### B2 — No EVM client exists

`@arkade-os/swap` 0.1.28: "Negotiation only; covenant derivation, deadline ordering and funding are
not here." `assertFundable` hard-fails any `ethereum:` leg with `evm_funding_unavailable`. The
request builders also omit `profile.emulator_pubkey`, which the solver schema requires.

Fix: nuri writes the client half. We already have `swapKey`, `lockTx`, `claimTx`, `refundTx`,
`preimageFromClaimTx`, `isLocked` in `src/evm-htlc.mjs` — pointed at v6 instead of v3.

### B3 — Delay ladder must match exactly

The client derives the Arkade covenant locally and compares byte-for-byte with
`profile.lockup_address`. If solver and client derive different ladders, the addresses differ and
the swap never starts. The EVM quote carries no claim/refund delays, so both sides must guess the
same ladder. Their runbook infers 259584 s where the operator advertises 605184 s.

Fix: the derived-address comparison is the real safety net, plus ask for the enforced floor.

### B4 — Base block time breaks their deadline math

Arkade assumes "~2 s on Base". Base is 0.2 s (measured, 6000 blocks in 1200 s). Their receive
margin of 60 blocks is therefore 12 s of wall clock, not two minutes — the same bug that killed our
first live swap. Their `orderMarginSeconds` minimum is 7200 s (2 h) and the claim window 30 min;
ours is 4200 s and 20 min.

Fix: every deadline in nuri is computed from a measured cadence, never a constant, and the code
refuses to quote when the measurement disagrees with the constant by more than 2x.

### B5 — Discovery drops EVM markets

A v1 EVM card validates, but the registry reducer and the reference card publisher drop markets
with no v0 asset id, and the reference publisher omits EVM by default. Only a local pin keeps the
canonical EVM market, and the high-level swap client still cannot route it.

Fix: we publish our own kind-38859 card that includes the EVM markets, or we keep nuri's board as
the only front and translate to Arkade RFQ internally.

### B6 — No Base solver exists

Nothing serves `eip155:8453/erc20:0x8335…2913` today. Registry: bitcoin 0 markets, signet 0,
regtest 0, mutinynet 5 markets / 1 solver (Lightning only).

Fix: we run it. Config, no code.

## 3. Issues

Ordered. `nuri` = we do it, `arkade` = ask Marco, `both`.

| # | issue | owner | blocked by | rough size |
|---|---|---|---|---|
| 1 | Deploy Boltz `ERC20Swap` v6 on Base; assert `version()==6`, code hash, `hashValues` vector, selectors | nuri | — | 1 h + 1 cent |
| 2 | `src/evm-htlc.mjs` serves both key encodings, selected by explicit version + code hash, never by name; boot refuses on mismatch | nuri | — | 2 h |
| 3 | Deploy a solver with `rails.evm.base` (USDC + EURC), price feeds, corridors, `evm-send-v1`/`evm-receive-v1`; publish a card with EVM markets | nuri | 1, 6 | 1 day |
| 4 | Measured chain cadence everywhere (`measuredBlockSeconds(chain)`), used by deadline math and refused on >2x mismatch | nuri | — | 2 h |
| 5 | `settle: "arkade-rfq-1"` method: RFQ v1 request/quote, NIP-44, kinds 24859/24860, `profile.emulator_pubkey`, local VHTLC derivation + byte compare, EVM lock/claim/refund on v6 | nuri | 1, 2 | 3 days |
| 6 | Get the enforced mainnet covenant delay ladder from the operator, or it lives in the quote | arkade | — | question |
| 7 | `settle: "arkade-solver-1"`: our solver answering nuri intents that name an Arkade leg | nuri | 3, 5 | 2 days |
| 8 | Bridge nuri board ↔ Arkade bus: publish `rfq_open` for nuri intents, ingest `rfq_bid`, answer as `rfq_quote`; one board, two buses | nuri | 5 | 2 days |
| 9 | Durable evidence ledger: order states, preimage persisted before revealing, recovery material, `swaps/` notes | nuri | — | 1 day |
| 10 | SCHEMA v3: method ids, legs `arkade:` and `eip155:`/erc20, trust table per method | nuri | 5, 7 | 0.5 day |
| 11 | Upstream: EVM client in the SDK, `emulator_pubkey` in request builders, EVM markets kept in discovery, `version()` guard in the rail | arkade | — | ask |

## 4. What we do not do yet

- Arkade-issued assets ↔ EVM: no corridor exists upstream, and asset → arkade BTC → ERC-20 is two
  contracts, not atomic. Not in scope.
- Running our own Arkade operator: the operator cosigns every spend. We use theirs.
- Replacing the Bitcoin L1 HTLC we already proved: it is serverless; Arkade needs a server.

## 5. Cost model for a $5 smoke test

- EVM side: ~0.00045 ETH for approve + lock + claim (measured, our mainnet proof).
- Arkade side: 200 sats onchain output fee, 0.2% offchain input fee while the VTXO has more than
  29 days left.
- Arkade refund window is days, not hours: the unilateral exit costs one on-chain tx per batch-tree
  level, paid from a separate wallet. A $5 VTXO can cost more to exit than it holds.
- So: a $5 test proves the happy path only. The unhappy path needs a bigger number than a
  smoke test.

## 6. Questions for Marco

1. Is a canonical Base deployment of Boltz `ERC20Swap` v6 planned? If not, we deploy it ourselves
   and point the solver at it. Does `intent-solver` plan a v3 (packed-key) rail mode?
2. Which delay is the enforced mainnet covenant floor — 259584 s or 605184 s? Will the EVM quote
   carry `claimDelay` / `refundDelay` / `refundWithoutReceiverDelay` so client and solver cannot
   derive different lockup addresses?
3. Why does the published client's EVM request omit `profile.emulator_pubkey` while the solver
   schema requires it, and is a funded EVM client planned? Which `@arkade-os/sdk` and
   `@arkade-os/swap` versions should we pin (`VHTLC.ScriptV2` was removed in swap 0.1.24)?
4. Is a Base solver deployment planned? Which `minConfirmations` / `minAgeSeconds` for Base, and
   `directClaimsOnly` (no `callTracer` needed) or trace-based claim detection?
5. Is there a published audit position on Boltz `ERC20Swap`, and what `_MAX_SATS` cap would Arkade
   accept for a mainnet Base corridor?
6. For arkade assets ↔ EVM: direct corridor planned, or asset → arkade BTC (§7.2) then BTC ↔ ERC-20
   as two non-atomic contracts?
7. Which of the two blockers do you want us to patch locally: the v3 contract encoder, or the
   missing `emulator_pubkey` / EVM funding path?
