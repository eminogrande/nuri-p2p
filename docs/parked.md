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
| P6 | `src/board.mjs` | throwaway Nostr keys per publish | fine for the board; NIP-44 with Arkade needs a persistent key | v2 S9a, when the RFQ client exists |

Decisions about these are recorded here, with the date, so a later session does not re-open them
without a new reason.
