# Parked findings

Small findings that are real but not must-haves. Each one has a reason and a trigger for revisiting.
Parking is not dropping: nothing here is fixed without Emin's approval.

| id | where | what | why parked | revisit when |
|---|---|---|---|---|
| P1 | `src/btc.mjs` | `readScript` does not re-validate hash/pubkey lengths or timeout bounds; `claimTx` does not enforce a 32-byte preimage; `spend()` has no dust floor, max-fee sanity, or unconfirmed-UTXO filter; `preimageFromWitness` does not verify the hash | the Bitcoin leg is proven on mainnet and every caller already checks the hash; adding guards now touches the proven path without a failing case in hand | before any second Bitcoin integration, or the first time a peer reports a rejected spend |
| P2 | `src/evm-htlc.mjs` | `Number.isSafeInteger(amount)` excludes 18-decimal tokens; `claimTx`/`refundTx` do not check `amount > 0`; `lockTx` does not check `timelock > tip`; `isLocked` takes no block tag | v2 S3 covers what the Arkade leg needs; the rest is a small hardening pass | during v2 S3 |
| P3 | `contracts/ERC20Swap.sol` | no fee-on-transfer support; `TransferHelper` accepts empty return data; direct token transfers to the contract are stuck; `lockPrepayMinerfee` forwards all gas | upstream Boltz code is never modified; v2 S10 restricts the rail to USDC and EURC and verifies actual funding | if a token other than USDC/EURC is ever added |
| P4 | solver config | whether `mainnet.base.org` supports `debug_traceTransaction` with `callTracer` | v2 S6 uses `directClaimsOnly: true`, which removes the need | if we ever claim through a contract wallet |
| P5 | scope | Arkade-issued assets ↔ EVM | no corridor exists upstream; asset → Arkade BTC → ERC-20 is two contracts, not atomic | when `intent-solver` PR #44 lands or a direct asset corridor is specified |
| P7 | `scripts/prove-swap.mjs` | the address-wide `htlcLeft` check counts every confirmed output at the lock address, so a stranger's dust can print MISMATCH after a correct spend; no unit test for `isFundingUtxo` | the funded outpoint is already bound for the spend itself; only the verdict is noisy | before relying on another legacy `--refund` proof |
| P8 | `src/settle-htlc.mjs` | stale comments: "minus two Bitcoin blocks", and the Base timing note still says Flashblocks rather than Denim | comments only | next edit of that file |
| P9 | docs | numbering drift in the earlier step versions | superseded by v3 | never |
| P10 | `scripts/deploy-erc20swap.mjs` | it always reads the v3 artifact; a `--v6` flag must select the v6 artifact from the isolated profile | the flag does not exist yet | workstream A |
| P12 | `scripts/prove-swap.mjs` | claim-time tip sampling creates temporary providers with no timeout and no `.destroy()`; a hung endpoint stalls the check while the window burns | the legacy script is not the Arkade driver | when the Arkade driver exists |
| P13 | `scripts/prove-swap.mjs` | `claimCadence = min(measured, 0.2)` does not protect against Base speeding up below 0.2 s after the measurement | dust only; the 60 s floor and the pre-reveal recheck cover the observed band | if a claim window ever comes back short |
| P14 | `src/settle-htlc.mjs` | no minimum claim window inside `takerDeadline` for callers with a tight maker deadline | legacy helper; the Arkade driver does its own window math | before any caller uses a tight deadline |
| P15 | USDC on Base | whether `approve` needs a zero-reset for the proxy | unverified; exact-amount approval is used | first USDC lock on a fresh wallet |
| P16 | `scripts/arkade-proof.mjs` (planned) | the upstream E2E runs on empty anvil (31337) with WETH9, not Base with USDC, so it proves the flow, not Base behaviour | Gate B is the Base rehearsal | never |
| P11 | `package.json` | `npm test -- <name>` runs every test instead of filtering | reviewers waste a minute | next edit of the test script |
| P6 | `src/board.mjs` | throwaway Nostr keys per publish | fine for the board; NIP-44 with Arkade needs a persistent key | v2 S9a, when the RFQ client exists |

Decisions about these are recorded here, with the date, so a later session does not re-open them
without a new reason.
