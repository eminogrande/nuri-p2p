# Human wallet review for Arkade BTC ↔ Base USDC

**An attended pilot is feasible with two signers and a recoverable swap client. Hold a public rollout.**
A MetaMask or Rabby user can keep their EVM key. They also need an Arkade wallet that can
derive, fund and spend the covenant. The client must retain the secret, verify both legs and
guide the person back to a safe claim or refund after they close the app. No wallet key belongs
at the solver. No unattended signer is required.

| Direction from the client | Arkade wallet authorizes | Base account authorizes | If the second lock never arrives |
|---|---|---|---|
| Send BTC, get USDC | Fund the derived covenant | Direct v6 claim, with ETH for gas | Recover the Arkade sats |
| Send USDC, receive BTC | Claim the exact payout | Allowance if needed, then v6 lock | Refund USDC at the chosen Base height, with ETH for gas |

## Evidence map · 2026-12-31

All paths below are relative to the following immutable revisions. Line numbers refer to source
unless marked `D/` for the installed dependency. The two script names are shortened to
`S` and `B` in citations.

- `N/` = `eminogrande/nuri-p2p@da7abc70a3295c924d7952b5eaa25d446b731cd8` in `/root/nuri-p2p`.
  `S` = `N/scripts/arkade-client.mjs`, `B` = `N/scripts/arkade-receive.mjs`.
  The cited scripts and shared helpers match the PR base `eaa3d8b`. The
  [151-confirmation config](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/solver/base.example.json#L13-L39)
  and [receive proof](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/proofs/arkade-receive-de675ba3f6c8.json#L14-L72)
  come from `1e86fc6`, present locally but absent from that PR base. The earlier attempts
  in F4 are also documented at `1e86fc6:docs/arkade-swap.md:166-168`.
- `U/` = [arkade-os/intent-solver@59e87dc080f0d9209e68dc65925e2411ed829353](https://github.com/arkade-os/intent-solver/tree/59e87dc080f0d9209e68dc65925e2411ed829353)
  in `/root/arkade-solver`. `U/package.json:4` says `0.9.0`. `git ls-remote --tags origin 'v0.9.0*'`
  there returned the peeled tag commit `d964f9fe5b6446a50a5c97b86d4d51edc71d3654`.
  Reproduce with the SHA above.
- `C/` = `U/packages/solver-core/src/core/`, `E/` = `U/packages/solver-corridors-evm/src/`,
  `A/` = `U/packages/solver-arkade/src/arkade/`, `R/` = `U/packages/solver-rails-evm/src/evm/`,
  `T/` = `U/packages/solver-transport/src/`.
- `D/` = `U/node_modules/@arkade-os/swap/dist/`, version `0.1.22` per `U/pnpm-lock.yaml:84-86,466-468`
  and installed `@arkade-os/swap/package.json:1-3`. `U/packages/solver-arkade/package.json:28-31`
  pins SDK `0.5.20`. `V6` = [BoltzExchange/boltz-core@a932d49c:contracts/ERC20Swap.sol](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol)
  per `N/proofs/erc20swap-v6-deploy.json:2-6`.

## Who does what

**Both directions.** Connect the chosen Base account and Arkade identity, check the networks
and reserve gas. Generate a fresh random 32-byte secret `P` and independent random RFQ ID per
attempt. Send only `H = SHA256(P)` as `payment_hash`. The covenant commits to `RIPEMD160(H)`.
Use the operator's network, server key, trusted co-signer and derived delay ladder. Preserve
their exact values across restarts. See `S:116-130`, `B:25-39`, `C/preimage.ts:17-35`,
`A/wallet.ts:346-359,389-396` and `C/timelocks.ts:190-228`.

Both requests are exact-input `v: 1`, `amount_side: "from"`. Use `POST /v1/swap` to an
authenticated solver or a directed encrypted RFQ with a verified reply. The solver dispatches
only enabled pairs. A quote specifies terms. The client's first lock accepts them. Do all
preflight checks below and persist the recovery record **before** committing funds.
See `T/http/server.ts:79-96`, `U/packages/solver-app/src/ops/corridorSet.ts:165-176`,
`E/corridors/evmRfq.ts:31-66,70-103`, `N/src/arkade-rfq-nostr.mjs:31-45`, `S:131-157` and `B:37-55`.

### Send · client locks sats first

| Step | Client and wallet | Pinned solver | Proof |
|---|---|---|---|
| 1. Quote | Request `arkade:BTC->ethereum:<lowercase USDC>` with integer sats, H, the connected EVM claimant, own Arkade refund address and x-only refund key. | Checks market, fees, address, co-signer and time limits. Chooses Base timeout and its own EVM refund address. Returns USDC units, Arkade refund time, receiver script and lockup address. | `S:125-158`, `E/send/evmOrchestrator.ts:768-806,870-919`, `E/wire/evmPayloads.ts:67-87,138-184` |
| 2. Derive and fund | Rebuild `clientFundedLockupScript`. Solver is receiver. Use its `receiver_pk_script`, local refund script and key, H, deadlines, server, emulator and all three delays. Compare the encoded address, retain the derived pkScript and send exactly the agreed sats there. | Derives the same script. Finds eligible, distinct, asset-free outputs and requires enough coverage through the refund horizon. | `A/quoteLockup.ts:38-59`, `S:165-193`, `E/send/evmArkadeDeps.ts:69-81`, `E/send/evmOrchestrator.ts:331-337,418-420` |
| 3. Observe | Poll Base for the exact v6 tuple below. Verify present state, depth, age and time left before disclosing P. | Rechecks coverage and expiry, approves USDC if necessary, locks tokens, then tracks the lock's depth and age. | `E/send/evmOrchestrator.ts:548-598`, `C/evmSendPlan.ts:134-168`, `R/backend.ts:251-261`, `S:44-56` |
| 4. Claim | From the original claimant, authorize `claim(P, units, USDC, solverRefund, timeoutBlock)` directly on v6. Verify successful canonical receipt, event and payment. | Validates the claim transaction, event, H, depth and age, saves P, then claims the Arkade collateral before the refund deadline. | `S:59-72`, `V6:130-135,385-397`, `R/claimEvidence.ts:20-37,80-167`, `E/send/evmOrchestrator.ts:386-399,611-620`, `C/evmSendPlan.ts:103-116` |
| 5. No claim | Keep tracking the actual sats. If still unspent at maturity use the client's refund path below. | Can push a covenant refund on refused rows. On an unclaimed Base lock it refunds its own USDC at timeout. These are separate operations. | `E/db/evmSendSwaps.sql.ts:91-93`, `E/send/evmOrchestrator.ts:623-638,1108-1127`, `C/evmSendPlan.ts:158-195`, `A/wallet.ts:1105-1158` |

### Receive · client locks USDC first

| Step | Client and wallet | Pinned solver | Proof |
|---|---|---|---|
| 1. Quote | Request `ethereum:<lowercase USDC>->arkade:BTC` with H, decimal-string `profile.evm_amount`, own Base timeout height and refund account, Arkade payout address and x-only payout key. | Checks bounds, pricing, dust and deadline order. Returns net sats, its EVM claimant, Arkade refund script and earlier refund time. | `B:25-55`, `E/wire/evmPayloads.ts:101-128,187-220`, `E/receive/evmOrchestrator.ts:340-366,393-430` |
| 2. Derive | Rebuild `CovenantSwapScript` with roles reversed. Receiver is the wallet's payout key and script. The covenant's `client` is the solver, using `solver_pubkey` and `solver_refund_pk_script`. Compare the full address before approving anything. | Builds the matching covenant with the client's payout, H, server, co-signer and delay ladder. | `B:57-84`, `E/receive/evmOrchestrator.ts:433-452`, `A/covenant.ts:353-362,397-416` |
| 3. Approve and lock | Approve only the required amount to v6 on USDC. Verify allowance and recheck time. Authorize `lock(H, units, USDC, solverClaim, timeoutBlock)` on v6. The sender becomes refund address. Check receipt, `Lockup` fields and `swaps(key)`. | Probes the exact lock at the tip and a historical block. Checks quote validity, depth, age and remaining blocks, then attempts to fund the Arkade payout. | `B:86-110`, `V6:117-120,350-374`, `E/receive/evmOrchestrator.ts:205-236,268-283`, `C/evmReceivePlan.ts:125-163` |
| 4. Claim | Find spendable sats at the derived pkScript. Check the actual selected inputs cover the full net payout, expiry and destination. Claim to the wallet with `claimSwapScript` while safe. This exposes P on Arkade. | Reads P from the spend, checks H, persists P and claims USDC. Marks paid after mining. | `B:112-127`, `A/wallet.ts:730-792`, `E/receive/evmArkadeDeps.ts:81-113`, `E/receive/evmOrchestrator.ts:290-307`, `C/evmReceivePlan.ts:104-121` |
| 5. No claim | If the payout fails or becomes unsafe, withhold P. Once Base reaches the chosen height and the exact lock is still live, request `refund(H, units, USDC, solverClaim, timeoutBlock)` from the original account. Verify return of USDC. | Can recover its own funded sats after Arkade maturity. The wallet owns the USDC recovery. | `V6:269-272,435-447,603-629`, `R/erc20Swap.ts:159-176`, `C/evmReceivePlan.ts:165-174`, `E/receive/evmArkadeDeps.ts:48-63` |

## Findings with evidence and decisions

### F1 · Blocker · The shared swap key silently misses real v6 locks

**Claim.** `N/src/evm-htlc.mjs:63-81` implements the packed v3 key from
`N/contracts/ERC20Swap.sol:12,222-230`. Changing its target address as suggested in
`N/docs/arkade-plan.md:72-73` leaves that encoding intact. Both working clients instead hash
six full ABI words (`S:44-47`, `B:105-109`), matching `R/erc20Swap.ts:83-116` and
`V6:498-515`. The clients pin addresses but the transaction paths in `S:27-34,59-65,153-191`
and `B:15-23,44-55,86-109` do not authenticate the runtime.

**Proof.** Read-only Base RPC at block 77,674,720, chain 8453. Both contracts received the
same public vector from `N/proofs/erc20swap-v6-deploy.json:12-21`. Local ABI and packed
calculations matched the respective `hashValues` results. Deployment records are
`N/proofs/erc20swap-v6-deploy.json:2-11` and `N/proofs/erc20swap-deploy.json:2-14`.

| Read | Arkade rail | Older deployment |
|---|---|---|
| Address | `0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B` | `0x04A35BFc582e6E1Ecd7388d526f4A9495430Dc14` |
| `version()`, runtime bytes | 6, 8,535 | 3, 6,157 |
| `keccak256(eth_getCode)` | `0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9` | `0x340707a93e2edcd226d9512cf1b045db5376936be48c5caa40887cfff1003441` |
| Vector key | `0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895` | `0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4` |

I also decoded the two public v6 `Lockup` receipts (`V6:68-78`) and called `swaps(bytes32)`
at their historical heights on `https://mainnet.base.org`. The flags below are in the order
**ABI key at lock, packed key at lock, ABI key at claim**. Both pairs of receipts had status
1, matched the canonical block hashes at read time and carried matching payment hashes.

| Source | Lock → claim blocks | Flags |
|---|---|---|
| `N/proofs/arkade-swap-45978f9d14ab.json:16-20` | 77,234,677 → 77,234,731 | true, false, false |
| `N/proofs/arkade-receive-de675ba3f6c8.json:22-45` | 77,349,235 → 77,350,654 | true, false, false |

**Why.** A wrong key makes a funded lock look absent. A wallet can skip a claim or refund and
leave money locked. Trusting a substituted contract for approvals or secret disclosure can cost principal.

**Decision.** Support one explicit deployment. Pin Base 8453, USDC
`0x833589fcd6edb6e08f4c7c32d4f71b54bda02913` (6 decimals, `N/solver/base.example.json:13-17,33-38`),
the v6 address and its runtime hash. Check live chain ID, nonempty code, hash and `version() == 6`
through a trusted RPC before deriving any key. A solver-supplied version or a matching version
alone is insufficient. Reject drift. Do not auto-select v3.

1. Assemble `K = keccak256(abi.encode(H, units, USDC, claimAddress, refundAddress, timeoutBlock))`
   locally using `bytes32,uint256,address,address,address,uint256`. Bind the roles from the
   original request and validated reply (`E/evm/lockFromRow.ts:33-71`). Use integer atomic units.
2. **After quote verification, before the first financial signature** (including approval or
   Arkade funding), require `K == v6.hashValues(...same fields)` by `eth_call`. The six public
   inputs include H and keep P private. One view call per distinct tuple suffices in an unchanged verified session.
   This checks encoding. It cannot validate bad terms or prove funding.
3. On restore or network, signer, deployment or tuple change, revalidate from the original terms.
   Reject a differing account or stored key. Read live lock state again before any claim or refund.
   Never use a key supplied by a note or solver as sole authority.

<details>
<summary>Reproduce the deployment and vector reads from the repo root with Bash, jq and Foundry</summary>

```bash
set -euo pipefail
export ETH_RPC_URL=https://mainnet.base.org
block=77674720
sig='hashValues(bytes32,uint256,address,address,address,uint256)(bytes32)'
mapfile -t args < <(jq -r '.keyVector.inputs | .preimageHash,.amount,.token,.claim,.refund,.timelock' proofs/erc20swap-v6-deploy.json)
cast chain-id
for file in proofs/erc20swap{,-v6}-deploy.json
do
  addr=$(jq -r .address "$file")
  code=$(cast code "$addr" --block "$block")
  echo "$addr $(( (${#code}-2)/2 )) bytes"
  cast keccak "$code"
  cast call "$addr" 'version()(uint8)' --block "$block"
  cast call "$addr" "$sig" "${args[@]}" --block "$block"
done
```

</details>

### F2 · Blocker · Negotiation leaves the signing decision to the client

**Claim and proof.** `D/advanced.js:398-484,535-574` builds requests and checks reply shape
and exact input. `D/advanced.d.ts:111-129` limits the reader's guarantee. The separate
`assertFundable` gate in `D/chunk-WGYQUWN7.js:2806-2817` rejects either `ethereum:` leg.
I called that installed gate with each builder's pair and got `evm_funding_unavailable` twice.
The advanced readers themselves can succeed. The solver has working quote and tick handlers for
both (`E/corridors/evmCorridors.ts:217-248`). Its optional `EvmPayoutFundingAdapter` manages
the solver's send-side payout (`U/packages/solver-core/src/ports/evmPayoutFunding.ts:52-66`,
`E/send/evmOrchestrator.ts:559-578`).

**Why.** A positive output can still be a terrible price. The receive reader accepted a synthetic
`valid_until: 1` after prefix normalization. Of the two Unix times, `B:44-55` checks
only that the refund time is still ahead.
`N/src/arkade-quote.mjs:11-30` checks send expiry but accepts any positive token payout
and a positive height below 100 million without consulting the tip. `S:27-32,59-65,130`
also separates the hard-coded claimant from the signing account.

**Decision.** Keep the SDK refusal intact. Verify the selected solver and transport, v1 reply
type, RFQ ID, exact direction and token, H, chain and deployment, input, minimum net output,
fees, payout/refund ownership, valid keys and scripts, finality policy and both windows. Reject
refusals, stale or malformed replies. Show actual amounts, gas, deadline and recovery destination
before consent. For a selected bid also enforce its floor (`N/src/arkade-open-rfq.mjs:130-143`).
Check the expected Arkade receiver and refund keys independently of the relay signer.
Keep request-only fields locally. The send response omits the client's EVM claimant and receive
omits the client's timeout and refund account (`E/wire/evmPayloads.ts:142-184,191-220`).

Three compatibility details affect negotiation.

- **Bare address.** `U/packages/solver-app/src/ops/services.ts:1495-1504,1522-1530` emits
  bare contract hex through `E/wire/evmPayloads.ts:179,214`. `D/advanced.js:498-502,561-564`
  requires `0x`. I reproduced that rejection. Accept exactly 20 bytes with one optional prefix,
  normalize before either reader, then compare to the pinned address (`B:44-54`).
- **Co-signer.** The builders omit `emulator_pubkey`. Contrary to `N/docs/arkade-plan.md:68-70`,
  `C/rfqProtocol.ts:32-37` makes it optional. `A/cosignerKey.ts:22-29` selects the default
  when absent. A key mismatch changes the address. Always compare local derivation.
- **Amount type.** A string bid amount passes straight through `N/src/arkade-open-rfq.mjs:87-100`
  and `N/test/arkade-open-rfq.test.mjs:24-25,76`. `E/wire/evmPayloads.ts:67-75` requires a
  JSON number for directed send. `EvmSendRfqRequest.safeParse` accepted `500` and rejected
  `"500"` at `amount`. Use the send builder with range-checked integer sats. Keep receive
  token input a decimal string on the wire (`D/advanced.js:416-438`).

### F3 · Blocker · Check all three deadlines before disclosure

**Claim and proof.** Quote expiry and Arkade refund are Unix seconds. The v6 refund opens at
`block.number >= timeoutBlock`. A claim can still win after that height until refund clears
the flag (`V6:435-447,575-600,628-629`). [Base's native blocks](https://docs.base.org/upgrades/denim/migrate-from-flashblocks)
are 200 ms. `eth_getBlockByNumber` on `mainnet.base.org` at 77,673,977 and 6,000 blocks
earlier gave 1,200 seconds, also observed at 77,673,979 on `base-rpc.publicnode.com`.
`R/blockTime.ts:24-29` still says about two seconds. Actual conversions are configurable
(`R/blockTime.ts:80-96,107-112`).

**Why.** The receive planner's last-minute 20 + 40 block cutoff is **12 seconds** on Base
(`C/evmReceivePlan.ts:50-63`, `E/receive/evmOrchestrator.ts:268-282`). It protects the
solver at funding. It cannot cover a person reading a prompt. `S:49-72,102-111` will
send the secret after the first positive latest read, including on resume. The historical
send in F1 had a height difference of 54 blocks and 10 seconds between lock and claim.
That falls below the reviewed 151 confirmations and 30 seconds. `B:112-125` likewise goes from a matching value
straight to revealing P.

**Decision.** Sample fresh time and tip together, check the contract clock, and reject
stale, inconsistent or unavailable evidence. Let `d = timeoutBlock - tip > 0`,
`early = now + floor(d × 0.20)` and `late = now + ceil(d × 0.25)`. These are policy
estimates under the reviewed cadence bounds, never guarantees against stalls. Let `A` be
`refund_locktime`. Use the reviewed 7,200 s order margin and budget separately for consent,
inclusion, observation, recovery and clock error (`N/solver/base.example.json:19-29`,
`R/timelockClock.ts:7-20`).

| Gate | Wallet rule and evidence |
|---|---|
| Send | Require `late + 7200 <= A` and sufficient time to finish the USDC claim **before early**. Check again after waiting for the lock. The solver sizes the nominal window as `max(unilateralClaimDelay, 1800)` seconds and divides by the slow cadence. The shortest case yields 7,200 blocks, just 1,440 s at 0.2 s, even before human delay. `C/evmSend.ts:28-31,155-174`, `E/send/evmOrchestrator.ts:794-806`, `R/blockTime.ts:107-112`. |
| Receive | Require `A + 7200 <= early` and enough time to finish Arkade claim **before A**. Bound the user's worst expected wait to refund using `late`. The solver checks a 1,800 s minimum claim window and 24 h maximum converted timeout. At the example `tip + 100000`, early is 20,000 s out and the nominal Arkade refund is 12,800 s out. `B:30-31`, `C/evmReceive.ts:44,80-117,130-133`, `E/receive/evmOrchestrator.ts:406-430`. |
| Both | Before each funding prompt, require the remaining `valid_until` budget to cover prompts, mining or Arkade acceptance and solver observation, including receive depth and age. Recheck after approval. Requote only while unfunded. After funding, track the original locks through recovery even if the quote expires. `C/evmSendPlan.ts:119-149`, `C/evmReceivePlan.ts:125-156`. |

**Disclosure starts when P leaves trusted storage.** Even an [RPC gas estimate](https://docs.base.org/base-chain/api-reference/ethereum-json-rpc-api/eth_estimateGas)
can transmit claim calldata. `R/erc20Swap.ts:136-143` and `A/wallet.ts:770-782` show where
P enters the claim. Check the original account, gas, full live lock, payout and remaining
window before handing P to the wallet, simulator or Arkade signer. Never log P. Treat a
rejected prompt, revert or dropped claim after disclosure as potentially exposed. Reconcile
immediately. A party that learns P could take the other leg even if the user's claim fails.
The pinned solver itself verifies evidence (`R/claimEvidence.ts:20-37,80-167`). I found
no evidence of theft. The risk arises if the counterparty uses leaked data outside that flow.

### F4 · Blocker · Issue #449 still applies to receive

**Claim and proof.** [Issue #449](https://github.com/arkade-os/intent-solver/issues/449)
was open at review. `R/lockDepth.ts:66-88` requires the lock now and at
`probe = tip - minConfirmations + 1`. The reported age is `now - timestamp(probe)`.
The probe moves with the tip. `C/evmReceivePlan.ts:139-156` refuses at `now >= validUntil`
**before** testing depth and age. A timely mined lock can still miss the quote.

| Settings | Expected probe age at 0.2 s | Observed planner result with a present lock and ample timeout |
|---|---|---|
| PR base `eaa3d8b:solver/base.example.json:19-27`, 3 confirmations, 30 s age | 2 intervals ≈ 0.4 s | `wait`, then `refuse` at expiry |
| Reviewed `N/solver/base.example.json:19-27`, 151 confirmations, 30 s age | 150 intervals = 30 s | `fund_arkade` before expiry, `refuse` at expiry |

I ran the installed `provenDepth` and `planEvmReceive` with simulated 0.2 s timestamps,
tip 1,000, now 200, validity 201, then now 201. The actual receive record shows the gate
passing **33 s after quote** (`N/proofs/arkade-receive-de675ba3f6c8.json:14-18,48-56`).
The 30 s figure has no extra interval of slack. Real timestamp rounding, polling and RPC lag matter.

**Why.** Waiting longer under the 3/30 policy usually leaves the sampled age near zero.
A refused swap ties up the client's USDC until refund. The checkout reports five such prior
refusals (`N/docs/arkade-swap.md:194-196`).

**Decision.** Require the reviewed 151 confirmations and 30 s age as local floors for this
pilot, check that the quoted pair of thresholds can actually work together and that the
900 s example budget still fits. Enforce both independently on the send lock before release
of P. On receive, ensure the solver can prove both before expiry. Require historical
`eth_call` support. Read errors mean unproven. This short policy leaves rollup reorg risk.
[Base distinguishes inclusion from L1 finality](https://docs.base.org/specifications/transactions/troubleshooting-transactions).
Set the acceptable exposure explicitly or require stronger settlement evidence and re-budget.

### F5 · Major · Receiving a quote does not reserve spendable Arkade sats

**Claim and proof.** `E/receive/evmOrchestrator.ts:277-283` records `funding_arkade` before
the spend. `C/evmReceivePlan.ts:159-174` then waits for funding to appear. In the recorded
0.17 USDC swap the solver held 330 sats against 351 due. The spend failed with
`insufficient_unreserved_balance`. A manual payment from the solver wallet to the same
covenant let the swap complete (`N/proofs/arkade-receive-de675ba3f6c8.json:30-45,50-56,65-72`).
The Base receipts in F1 corroborate the two EVM transactions only.

**Why.** A client can be locked for hours after all timing checks pass. Blindly repeating
a spend risks double funding after a lost response (`E/receive/evmArkadeDeps.ts:65-87`).

**Decision.** For a pilot, require funded solver inventory, operator escalation and an
independent refund path. Show “waiting for Arkade funding” until verified. Never ask the
user to send more USDC. Before public receive, require the operator to demonstrate safe
reconciliation after a failed or ambiguous spend, including a restart.

### F6 · Blocker · Status and script completion checks can mislead

**Claim and proof.** `U/docs/rfq-protocol.md:1552-1566` describes EVM status, but both
readers use `statusFor: async () => null` (`E/corridors/evmCorridors.ts:158-162,196-204`).
With no other match or reader fault, `T/ingress/rfq.ts:183-214` produces `unknown`.
`GET /v1/rfq/:rfqId` returns 404 `not_found`, and the relay sends an `rfq_refusal` with
`unsupported_payload` (`T/http/server.ts:117-137`, `T/ingress/relay.ts:128-132`).
`S:75-85` infers an Arkade claim from an empty spendable list. `B:129-143` infers a USDC
claim from a cleared flag and can write a proof after the poll limit even without that change.

**Why.** A live swap can produce a 404. Lag or a swept output can look like a spend, and
both v6 claim and refund clear the same bit (`A/wallet.ts:488-497,681-710`, `V6:589-618`).
A false success can hide a recoverable lock.

**Decision.** Poll both rails by original tuple and outpoints. Require canonical transaction,
correct contract, calldata, event, destination and value on Base. Verify the actual Arkade
spend and payout. Separate “I was paid”, “other leg settled”, “refunded” and “unknown”.
On uncertainty keep the record and retry reads. A transport error never authorizes a new lock.

### F7 · Blocker · Neither script provides complete wallet recovery

**Claim and proof.** `S:36-42,102-113,177-204` saves a note and retries claim only.
`B:78-84,98-127` saves before approval but lacks a resume/refund path. Neither note
independently captures all covenant inputs. `E/corridors/evmCorridors.ts:233` and
`E/db/evmSendSwaps.sql.ts:91-93` restrict the send refund sweep to refused rows.

**Why.** Losing P can prevent a claim. Losing the original signer, script or timeout can prevent recovery. A solver
USDC refund after send timeout does not return the user's sats.

**Decision.** Atomically persist an encrypted, recoverable record before the first spend
and journal each pending action before submission. Include P, H, ID, exact request and
reply, both identities and networks, deployment and key tuple, script/tree and derivation
inputs, payout/refund scripts, delay units and deadlines, policy, selected outpoints,
transaction hashes, replacements and disclosure state. On restart recompute and compare,
recover receipts and spent/unspent history first. Avoid duplicate funding or signing.

- **Send recovery.** Verify any immediate solver-assisted refund to the pinned destination.
  Otherwise use `refundWithoutReceiverSwapScript` as the funder with the Arkade server when
  chain-tip time permits. The caller must enforce its own refund destination. The exported
  `refundSwapScript` needs the receiver. Server loss requires planning the separate CSV
  unilateral exit with fees and the correct relative delay. Swept outputs need separate
  handling (`A/wallet.ts:960-975,1105-1158`, `A/covenant.ts:69-74`,
  `A/unilateralExit.ts:252-288`, `A/sweptRefund.ts:281-300`).
- **Receive recovery.** Preserve the original sender and exact timeout. At maturity check
  state, claim history and any pending spend before requesting the v6 refund. Track its
  receipt and transfer, including when a third party submitted a refund for that address
  (`R/backend.ts:185-213`, `V6:435-447,603-618`). Reconcile exposed secrets urgently.

### F8 · Major · Direct calls, gas and spendable inputs constrain the pilot

**Claim and proof.** `N/solver/base.example.json:29` enables `directClaimsOnly`. It skips
the trace capability probe (`U/packages/solver-app/src/ops/services.ts:1476-1478`).
Nested claims can still need `debug_traceTransaction` (`R/claimEvidence.ts:128-148,186-195`).
Without that setting, a failed probe can refuse a send quote (`E/send/evmOrchestrator.ts:794-817`,
`C/rfqProtocol.ts:293-295`). The default lock builder sends ordinary lock calldata
(`R/backend.ts:251-261`). Gas prepayment is only a recommendation in `U/docs/rfq-protocol.md:1637-1643`.

**Why.** A user with no Base ETH may be unable to claim or refund. A routed claim may leave
the solver unable to collect. On Arkade, generic `wallet.send` (`S:191`) can select short-lived
coins. The solver rejects collateral with unknown expiry or too little life
(`A/lockupFunding.ts:4-13`, `E/send/evmArkadeDeps.ts:69-80`, `A/wallet.ts:601-614`).

**Decision.** Start with a direct externally owned account, explicit gas reserves, and
no batching or forwarding. Require send inputs whose inherited expiry clears the Arkade
refund time by more than five minutes. On receive, reject unknown or near-expiry outputs,
asset carriers and any selection that will shrink below the payout when the claim helper
filters inputs (`A/wallet.ts:630-643,739-766`). Fail closed if the wallet cannot control
or verify this selection.

## Minimal wallet functions

These proposed names describe responsibilities for the client. The injected EVM wallet handles account access and explicit
transaction approval. The swap client coordinates the rest with the user's Arkade wallet.
The upstream backend returns unsigned calls (`R/backend.ts:1-18,88-99`).
`U/packages/solver-app/src/index.ts:28-43,59-64` exports the common Arkade helpers.
The deeper Arkade and EVM modules expose built subpaths (`U/packages/solver-arkade/package.json:13-18`,
`U/packages/solver-rails-evm/package.json:13-18`). Browser compatibility is unverified.

| Proposed function | What to implement or reuse |
|---|---|
| `connect()`, `sendCall(from, to, data)` | Use [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193) account and chain requests, `eth_sendTransaction` and change events. Invalidate pending prompts on identity changes, reconcile rejections and replacements. Validate each decoded target, sender, method, arguments, zero native value and fee cap. Replace the local signers at `S:59-65`, `B:19-23,87-104`. |
| `newSwap()`, `saveSwap()`, `resumeSwap(id)` | Fresh secret and durable record per F7. Reuse the ordering in `S:125-130,177-193`, `B:30-39,78-86`. |
| `requestQuote(intent)`, `verifyQuote(request, reply)` | `evmSendRequest`, `evmReceiveRequest`, `readEvmSendQuote`, `readEvmReceiveQuote` plus F2. Use `requestRfqQuote` for directed Nostr. `D/advanced.js:398-484`, `N/src/arkade-rfq-nostr.mjs:54-95`. |
| `verifyDeployment()`, `deriveAndCheckKey(terms)` | Own RPC code, version and `hashValues` checks from F1. Reuse `swapKey` in `R/erc20Swap.ts:83-110`. |
| `checkWindows(terms, phase)`, `observeEvm(lock)` | `createEvmHtlcBackend` with injected RPC, `currentBlock`, `timelockClock`, `isLocked`, `isLockedAt`, `blockTimestampAt`, `provenDepth` and F3–F4. `U/packages/solver-core/src/ports/evm.ts:86-124`, `R/backend.ts:169,215-224`, `R/lockDepth.ts:66-88`. |
| `deriveCovenant(terms)`, `fundArkade(script, sats)` | Use the wallet's Arkade context, `clientFundedLockupScript` or `CovenantSwapScript`, `scriptHashFromPaymentHash` and `deriveUnilateralDelays`. Verify input selection before authorizing. `A/quoteLockup.ts:38-59`, `A/lockupFunding.ts:160-199`, `S:165-193`, `B:57-75`. |
| `observeArkade(script)`, `claimArkade()`, `refundArkade()` | `findLockups`, `findSweptLockups`, `findLockupOutpoints`, `lockupSpendEvidence`, `claimSwapScriptDetailed`, `refundWithoutReceiverSwapScript`. `A/wallet.ts:488-498,662-710,730-792,1132-1158`. |
| `approveAndLock(lock)` | `allowance`, `approvalStepFor`, `lockCalls`. Skip an exact allowance, set from zero, or reset a differing nonzero allowance before exact approval. Confirm each step. Upstream encodes six lock arguments, so explicitly bind the refund account. The script's five-argument lock implies sender. `R/erc20Token.ts:102-108`, `R/backend.ts:245-261`, `R/erc20Swap.ts:112-116`, `B:91-109`. |
| `claimEvm(lock, P)`, `refundEvm(lock)`, `reconcile(id)` | `claimCall`, `refundCall`, `transactionOutcome`, `findClaimPreimage` with explicit finality policy and `findRefund`, plus F6 receipt and payout checks. `R/backend.ts:171-213,226-235,264-266`. |

## Must-haves in priority order

1. **Protect principal** (F1–F3). Authenticate the deployment and terms, prove the exact key
   and covenant, and enforce live payout and time checks before any secret disclosure.
2. **Make failure recoverable** (F6–F7). Demonstrate restart, lost responses, rejection,
   exposed claim, timeout and both refunds with correct recipients and no duplicate funding.
3. **Prove the selected route is usable** (F4–F5, F8). Verify the solver's actual policy,
   historical RPC, direct account, gas, eligible sats and operator float. Test late approvals,
   insufficient inventory and ambiguous funding before increasing exposure.

## Parked

- **Native EVM status.** Useful for progress messages, but verified rail evidence remains
  necessary even if `statusFor` ships. Revisit when both payload builders exist (F6).
- **Issued assets.** [Solver PR #44](https://github.com/arkade-os/intent-solver/pull/44)
  was open, conflicting and 354 commits behind at head `452abad0` per the GitHub PR read.
  It concerns an Arkade-issued asset, outside the two BTC pair patterns in
  `C/corridorPolicy.ts:42-64`. Revisit for an issued-asset market.
- **Smart accounts and gas sponsorship.** Require evidence for nested claims or gas funding
  before widening the direct-account pilot (F8).

## Verdict

**Yes for an attended integration with the safeguards above. No for a general wallet
connecting to the pinned solver alone.** The send receipts show real settlement. The
receive record shows a real round trip with operator intervention. Neither establishes safe
human signing, cancellation or recovery. A solver change is unnecessary for the happy path.
Reliable receive funding and a tested recovery path are prerequisites for public use.

**Unverified.** No MetaMask or Rabby session, browser build, new swap, timeout refund,
unilateral exit, restart drill or reorg test was run. I checked public Base evidence and
reviewed the recorded Arkade leg. I did not independently replay Arkade history, audit live
configuration or verify current balances. No funds moved.
