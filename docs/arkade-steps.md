# Arkade ↔ EVM: one proof, one owner, no modules (v4)

Supersedes v3. Both blind reviews of v3 converged on the same cut: one owner, one integrated
rehearsal gate, no repo-elegance work, one proof, one direction. The ledger:
`docs/reviews/2026-12-30-over-engineering-review.md` plus the two blind verdicts.

## What v4 is

One private on-chain proof: **arkade:BTC → USDC on Base**, dust. No reusable client, no second
direction, no board bridge, no public discovery.

## The owner does, in order, and no reviewer sign-off can replace any step

1. Pin the v6 contract. Verify a deployed v6 ERC20Swap has `version() === 6`, `chainId === 8453`,
   the recorded runtime hash and `hashValues` equal to the vector from the pinned source. If none
   is available, build v6 in a temporary directory outside this repo (never in `contracts/` — v3
   lives there and the profiles collide) with solc 0.8.33, deploy it, assert the same checks, and
   record the address, version and codehash in `proofs/erc20swap-v6-deploy.json`. Never reuse
   `src/evm-htlc.mjs` (v3, `encodePacked`) or `proofs/erc20swap-deploy.json` (v3) for the v6 leg.
2. Check the Base RPC. `debug_traceTransaction` with `callTracer` is only needed upstream for nested
   claims; our claims are direct EOAs, so set the corridor's `directClaimsOnly: true` and write the
   reason here. Also probe `block.number` against `eth_blockNumber` (`timelockClock`) and record
   the measured cadence. Refuse to proceed on a mismatch.
3. Read the live operator facts here, in the run log: the enforced delay ladder, co-signer and
   emulator keys, VTXO expiry and operator minimum. Write them into the run log, not into the repo
   as a permanent doc. Only after this: one representative recourse estimate plus a fee reserve,
   and boarding with `MAX_SATS` and a gas check for claim and refund.
4. `scripts/arkade-proof.mjs` (dry by default), the single driver. The recovery note must hold
   enough to refund both legs offline: the preimage, the Arkade covenant script and terms, the EVM
   lock tuple, both deadlines, both addresses, every transaction identity so far, and key
   references — nothing less. Before anything moves: bind the
   intent (RFQ id, payment hash, roles, destinations, amounts, chain, contract, expiry) to the local
   request; derive the Arkade covenant locally and compare byte-for-byte with
   `profile.lockup_address`; write the recovery note atomically (temp file + rename, mode 0600)
   before the first broadcast and before any reveal; write no preimage to `proofs/`.
5. Rehearsal on the fork. One success, one no-claim recovery with a restart after a broadcast, both
   refund paths to their intended wallets, Claim-event and hash checks, and refusals for: a stale
   cadence, a wrong contract, a below-threshold final claim.
6. Mainnet dust. Same checks, live RPC, `MAX_USDC_UNITS` enforced in code, owner-controlled
   dedicated wallets, owner executes it. Proof output stores receipt hashes, not the raw `Claim` log.

## Safety checks that stay

1. Contract identity: chain, address, version, runtime hash, key vector, before approval.
2. Covenant derived and byte-compared before the first lock.
3. Wall-clock window with the conservative cadence edge; no reveal at or past the timelock; tip
   from every endpoint including the signing endpoint; a minimum 60 s floor.
4. Claim evidence: successful canonical receipt at the swap address, `Claim` event, exact tuple,
   `sha256(preimage) === expectedHash`, finality threshold met — before the Arkade spend.
5. Atomic recovery note before broadcast, before reveal, and no preimage in `proofs/`.
6. Caps in code: sats, USDC units, gas for claim and refund, exit-cost sanity.
7. No public discovery, no stranger-funded locks, no relay until the proof exists.

## Cut, hard

- No second owner, no workstreams. One owner, sequential steps.
- No reusable RFQ client, no `src/` modules for Arkade, no `settle: "arkade-rfq-1"`.
- No vendored v6 inside this repo, no dual Foundry profile, no constants entry, no runbook doc.
- No second direction, no failure matrix, no board bridge, no version-1 card, no SCHEMA change.
- No boarding without `MAX_SATS` and an exit-cost sanity check.

## Gates

- Gate B (fork): rehearsal green. Gate C (mainnet): proof written and owner-reviewed.
- Upstream E2E is a diagnostic, not a gate. It must run with zero skips when Gate B fails for
  unclear reasons.

## Unverified

- No v6 deployment on Base exists yet. If one appears, pin it instead of building ours.
- The enforced mainnet covenant delay ladder and exit cost (step 3) are measured at the time of the
  run, not fixed in this document.
- Whether any free Base RPC supports `debug_traceTransaction`. Direct claims make it unnecessary
  for this proof; Gate B refuses anything else.
- `npm test -- <name>` runs every test; use `node --test test/<file>.test.mjs`.
