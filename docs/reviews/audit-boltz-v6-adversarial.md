# Boltz ERC20Swap v6 under the Arkade settlement flow

**Hold further funding for the alternating run.** The local build matched the Base deployment and passed eight settlement tests. The clients need to enforce payout and timing limits before funding and before revealing a preimage. They also need to establish how both legs ended before starting another swap. The recorded reverse swap needed a manual funding step.

Reviewed 2026-12-31. This is a functional review of the eight questions left by [round one](https://github.com/eminogrande/nuri-p2p/pull/8). It covers source, isolated Foundry tests and historical Base reads. It provides no adversarial clearance for the deployment. No wallet files, live signing, broadcasts or daemon calls were needed.

## Evidence and scope

- Repository citations use [main at eaa3d8b](https://github.com/eminogrande/nuri-p2p/tree/eaa3d8b594ef4d5efeeaa682453546c4184b4a80). The client files and shared quote verifier match the local project at `da7abc70a3295c924d7952b5eaa25d446b731cd8`. The [reverse run](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/proofs/arkade-receive-de675ba3f6c8.json#L14-L18) is separate evidence from commit `1e86fc6`.
- **V** means [ERC20Swap.sol](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol) and **T** means [TransferHelper.sol](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/TransferHelper.sol) at BoltzExchange/boltz-core `a932d49c4daaeae3d7940dc1519bf77ef92e6dc1`. The repository's `contracts/` holds the v3 comparison.
- Solver paths use [arkade-os/intent-solver at 59e87dc](https://github.com/arkade-os/intent-solver/tree/59e87dc080f0d9209e68dc65925e2411ed829353/packages). Below, `core/` refers to `packages/solver-core/src/core/`, `evm/` to `packages/solver-rails-evm/src/evm/` and `send/` or `receive/` to the corresponding directory under `packages/solver-corridors-evm/src/`. SDK lines refer to the installed `@arkade-os/swap@0.1.22/dist/advanced.js`.
- The [reproduction block](#reproduction) fetched both V and T from the pin. At Base block **77,677,866** on chain 8453 the locally built runtime with its constructor domain matched all 8,535 bytes at `0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B`. The version, runtime hash and key matched the [deployment record](../../proofs/erc20swap-v6-deploy.json#L4-L22). The block-specific results below include the legacy deployment for comparison.

## Findings

### 1. State ordering and external calls

**Invariant — checked, no issue in the ordering reviewed.** An accepted lock must set its flag before pulling tokens. A payout must consume every participating flag before calling the token. On failure, the whole transition must revert.

| Path | State and call order in V |
|---|---|
| Five- and six-argument locks, prepaid fee | 117–121 and 96–106 delegate to 350–375. Amount and duplicate checks at 359–365 precede the write at 368, log at 371 and pull from the caller at 374. The prepaid form forwards ETH afterwards at 106 via T:18–20. |
| Direct and explicit claims | 130–136 supplies the caller as claimant. 385–396 prepares at 393 and pays that claimant at 396. Preparation verifies a live ordinary key at 584–592, deletes at 597 and emits at 600. |
| Signed claim | 152–180 uses the recovered claimant for the same preparation at 177, then pays the signed destination at 178. |
| Commitment claim | 409–424 calls 533–565. The code checks the zero-hash commitment at 545–548 and authorization at 551–557, then deletes the key at 561 before paying at 423. |
| Both batch forms | 190–213 prepares all ordinary entries before 212. At 219–259, each entry follows commitment or ordinary preparation at 229–250 before the single payment at 258. |
| Timed and cooperative refunds | 269–273, 435–447 and 286–336 converge on 603–619. All require a live key at 613 and delete at 614 before paying the bound refund address at 618. |

**Why and decision.** For USDC, the live-key check and deletion enforce single consumption. Exact credit is a separate condition, measured in section 5. `testDeclinedTransfersRollBack` checked that a declined pull leaves the flag false and a declined payout preserves the lock. Keep the rail restricted to the reviewed token and direct calls. Callback safety, nested execution and ETH prepayment were not tested.

### 2. Signature validation and the three Forge diagnostics

**Invariant — partially verified.** Every authorized payout should bind the intended role and destination. A lint warning alone cannot establish that an unauthorized payment is possible.

| Site | Authorization used in the code |
|---|---|
| V:162–180 | The claim digest includes `msg.sender` as destination. The recovered claimant enters the exact-key lookup at V:177 and V:589–592. The executor receives the payout. |
| V:321–335 | The cooperative refund requires a nonzero recovered signer equal to the claim address at V:333. It then uses the full refund key at V:611–618. |
| V:471–487 | The commitment check compares the recovered address with the refund address at V:487. Preparation requires the result at V:552–557. |

Forge 1.11.0 reported the same `ecrecover` warning at all three sites. The calls pass `v,r,s` directly. The surrounding Solidity does not apply an explicit low-`s` or `v` range check. Only V:333 spells out the nonzero recovery check. **Unverified.** The review did not establish the acceptance or consequences of high-`s`, out-of-range `v` or degenerate signatures. No malformed-signature, bypass or replay experiments were conducted.

**Why and decision.** The client scripts use the ordinary five-argument claim and lock (`scripts/arkade-client.mjs:59–65`, `scripts/arkade-receive.mjs:98–104`). Keep signed and commitment modes outside the supported flow pending an independent validation of signer, canonical encoding and authorization lifetime. Require nonzero, expected participants before funding. This client policy cannot disable public contract entry points.

### 3. Settlement order, disclosure and lock attribution

**Invariant — checked, no issue with single consumption.** For one funded instance of a key, only one successful terminal payout is possible. The timelock opens the ordinary refund at equality (V:445,628–630). V:575–601 places no upper height on an ordinary claim. Both require the same live flag at V:624–625.

| Local test at height H | Observed transition |
|---|---|
| `testExplicitPayeeAtHeight` | Lock sets true. Six-argument claim at H pays the named recipient and clears the flag. Refund then reverts with `SwapNotFound`. |
| `testRefundAtHeight` | Refund at H−1 reverts with `SwapNotTimedOut` and leaves true. Refund at H pays the refund address and clears the flag. Claim then reverts with `SwapNotFound`. |

Cooperative refunds rely on authorization at V:333–335 and do not require maturity. An explicit claim pays the claimant named in the tuple. A signed claim pays the destination in the signed message. Execution order determines which eligible terminal operation settles first. Treat equality as already within the refund window.

**Attribution and disclosure.** V:374 pulls the tokens from the caller. The six-argument lock accepts named beneficiaries (V:350–362), so a `Lockup` naming a wallet does not establish that wallet's participation. Match the local negotiation, complete tuple, token movement and chain before recognizing a payment. Ignore unsolicited entries. Nuisance-lock availability and costs remain unverified.

The preimage appears in claim calldata (V:130–135,385–393) and in a successful `Claim` log (V:77,600). Treat submission as disclosure even if execution never produces a success receipt. Require a fresh secret per swap and complete the checks in sections 6 and 7 before submission.

### 4. Domain separation and authorization lifetime

**Invariant — checked for the two recorded deployments.** A typed authorization must identify its operation, chain and verifying contract. V:26–44 and [v3 lines 38–51](../../contracts/ERC20Swap.sol#L38-L51) encode `ERC20Swap`, the version string (`6` or `3`), construction-time chain ID and contract address. V:162–175,321–332,471–486 and v3:165–176 use the typed-data prefix, separator and operation struct hash.

The refund fields match through `claimAddress`, then v3 names the last `uint256` field `timeout` and v6 names it `timelock`. The two measured `DOMAIN_SEPARATOR()` and `TYPEHASH_REFUND()` pairs differ. The resulting digests differ for the same inputs, so clients must treat v3 signatures as invalid for v6 and vice versa. A deployment initialized with a different chain ID or verifying address also has a different domain. The immutable construction-time value does not track later chain ID changes.

**Why and decision.** [EIP-712](https://eips.ethereum.org/EIPS/eip-712#abstract) defines typed messages without providing one-time use. Use fresh payment hashes, retain a settlement record scoped to chain and deployment, and keep authorizations single-purpose. Distinct-domain encoding was verified without signing. Same-domain reuse and forks sharing a domain remain unverified.

### 5. USDC, amount units and dust

**Invariant — checked on one historical swap and two local ledgers.** The amount encoded in the key must reach escrow and then the intended beneficiary in full. V:359,362,374,396,498–515,618 uses positive integer token units throughout. There is no decimal conversion or price rounding in these transfers.

- T:29–33,43–47 requires call success and either empty return data or a decoded true boolean. False or call failure reverts. Nonempty data has to decode as a boolean. `testOneUnitDirect`, `testZeroAmountRejected`, `testEmptyReturnExplicitRefund` and `testDeclinedTransfersRollBack` cover the ordinary, zero, empty and false cases. The ledgers omit allowances. Malformed data and callback behavior were not exercised.
- [The 500-sat swap](../../proofs/arkade-swap-45978f9d14ab.json#L13-L26) used Base USDC `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913` with six decimals. For each recorded transaction, the matching USDC `Transfer` and both parties' block-to-block balance changes agreed on **242,655 units**. The exact mapping key read false, true, false immediately before the lock, at the lock and at the claim. These are block-end balances, with transaction-specific logs as corroboration.
- The solver rounds down and checks output size at `send/evmOrchestrator.ts:824–849` and `receive/evmOrchestrator.ts:352–398`. The [reverse run, lines 65–72](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/proofs/arkade-receive-de675ba3f6c8.json#L65-L72) records rejection below that operator's 330-sat floor. That number is evidence from one run.

**Why and decision.** The helper checks call results without measuring balance changes. A transfer fee can make the credited amount differ from the key. Restrict funding to the pinned token, verify exact credits and require an operator-approved minimum net output after rounding, dust and fees. The sample supports USDC interoperability for those transfers only. Future token behavior, arbitrary assets and fee-charging tokens are outside this result.

### 6. Cross-chain timing and confirmation policy

**Invariant — blocker for unattended use.** The first funded leg must leave time to collect it after the other leg settles. Each side needs a current time budget for observation, confirmation, inclusion and recovery. No single contract enforces both clocks.

**Clock units.** The quoted Arkade `refund_locktime` here is an absolute **Unix timestamp**. The solver requires seconds at `core/timelocks.ts:233–237,252–269`, `core/evmSend.ts:76–77,164–166` and `core/evmReceive.ts:94–95,130–133`. Relative unilateral delays are separate. The clients pass the absolute value into their covenant derivations (`scripts/arkade-client.mjs:165–170` and `scripts/arkade-receive.mjs:55–72`). V:445,628–630 uses **Base block number**. The solver reads that clock at `evm/backend.ts:155–165`.

| Client direction | Required ordering and implementation |
|---|---|
| BTC → USDC | Base refund time estimate + margin ≤ Arkade refund time. `core/evmSend.ts:28–31,79–89,160–174` sizes the interval. `send/evmOrchestrator.ts:777–806` and `evm/blockTime.ts:107–112` floor duration divided by the slow block estimate. |
| USDC → BTC | Arkade refund time + margin ≤ earliest estimated Base refund time. `receive/evmOrchestrator.ts:406–431` and `evm/blockTime.ts:80–97` use the fast estimate. `core/evmReceive.ts:94–115,130–133` bounds the window. `core/evmReceivePlan.ts:50–63,143–156` and `receive/evmOrchestrator.ts:268–282` also check the remaining block count before funding. |

The example config has 0.20/0.25 seconds per block, a 7,200-second ordering margin and a 900-second quote validity period ([lines 19–29](../../solver/base.example.json#L19-L29)). These are model inputs. The receive client's `tip + 100_000` (`scripts/arkade-receive.mjs:30–31`) corresponds to 20,000 seconds at the fast estimate. The planner's separate 60-block funding cutoff corresponds to only 12 seconds at that cadence. Preserve the full time budget independently of this cutoff.

**What 151 means.** `evm/lockDepth.ts:66–88` requires presence at the tip and at `height − minConfirmations + 1`. Age is the solver's current time minus the probe block's timestamp. The probe moves with the tip. With 151 confirmations the span is **150 intervals**. The timestamps at blocks 77,234,677 and 77,234,827 differ by exactly 30 seconds, consistent with [Base's 200 ms blocks](https://docs.base.org/upgrades/denim/migrate-from-flashblocks). Depth and age are separate conditions. Neither gives a bound on future inclusion.

The [main example at review time](https://github.com/eminogrande/nuri-p2p/blob/eaa3d8b594ef4d5efeeaa682453546c4184b4a80/solver/base.example.json#L19-L29) sets 3 confirmations, spanning only two intervals. At 0.20 seconds per block that is about 0.4 seconds of chain progress, even for an old lock, because the probe moves. The [later example](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/solver/base.example.json#L19-L29) and reverse run specify 151 with 30 seconds. The older BTC → USDC proof records the claim **54 blocks and 10 seconds by block timestamp** after lock inclusion. This sample cannot demonstrate a 151-confirmation wait before disclosure. The solver checks its own lock at `core/evmSendPlan.ts:151–168` and the client's lock at `receive/evmOrchestrator.ts:222–243` and `core/evmReceivePlan.ts:139–156`. It separately checks claim evidence at `send/evmOrchestrator.ts:386–415` and `evm/claimEvidence.ts:149–167`.

**Why and decision.** A participant may have paid one leg while collection of the other is still uncertain. Both planners explicitly report unresolved outcomes when a collection deadline passes (`core/evmSendPlan.ts:107–116` and `core/evmReceivePlan.ts:104–121`). Confirm effective settings on both daemons and recompute remaining margins before funding and disclosure, including on resume. Stop if evidence is stale or a margin cannot be established. Exact production clock bounds, delays, outage recovery and any specific loss sequence remain unverified. The missing inputs are redacted effective configuration from both daemons and measured bounds on clock skew, RPC lag, transaction inclusion and Arkade settlement under degraded conditions.

### 7. Client and solver evidence at each decision

**Invariant — blocker for alternating runs.** Each new swap needs an acceptable quote, a verified counter-leg before disclosure and an attributable outcome for the previous swap. Polling success alone cannot establish all three.

| Checkpoint | Proof and decision |
|---|---|
| Deployment and participants | `scripts/arkade-client.mjs:26–34,44–52,59–65` and `scripts/arkade-receive.mjs:15–23,86–109` pin addresses and use a local ABI and static network setting. Neither performs the pre-funding version, runtime and `hashValues` checks. Verify the actual RPC chain, bytecode, ABI selectors, version and complete v6 key against the intended payer and recipients. Confirm the sender wallet controls its expected role. Keep `src/evm-htlc.mjs:64–71` on v3. Both scripts and `evm/erc20Swap.ts:83–116` use full words for v6. |
| Quote and covenant | `src/arkade-quote.mjs:11–30` checks request identity, pair, input, positive output, payment hash, chain, address, a height range and future timestamps. `src/arkade-rfq-nostr.mjs:34–45` authenticates directed replies. HTTP uses the configured endpoint. Both scripts derive the covenant and save a note before funding (`arkade-client.mjs:131–191`, `arkade-receive.mjs:37–86`). Bind the operator, roles, minimum payout and confirmation policy independently. Check available inventory and gas on both sides. |
| Freshness and approval | SDK:463–483,535–574 checks the reverse quote's identifiers and amounts and requires a positive `valid_until`. `scripts/arkade-receive.mjs:48–55` compares the refund time with now. The approval and lock follow at 86–104. A positive expiry alone cannot establish freshness. Require remaining time for the solver to observe funding, including after approval. Recheck both directions immediately before committing. Verify allowance and reconcile any unspent approval on abort. |
| BTC → USDC disclosure | `scripts/arkade-client.mjs:49–72,102–111,181–201` saves the policy but advances on a latest-state `swaps(key)` read, including on resume. Apply the agreed depth and age, check exact funding and fresh deadlines, and reconcile prior receipts before revealing. A stored threshold alone does not enforce a wait. |
| USDC → BTC disclosure | `scripts/arkade-receive.mjs:105–127` checks the Base flag after locking and filters covenant outputs by the quoted value before claiming. Require an unambiguous funded output set, current spendability, a still-live exact Base lock and sufficient remaining time on both legs at disclosure. |
| Completion and recovery | `scripts/arkade-client.mjs:75–100` treats no remaining lockups as spent. `scripts/arkade-receive.mjs:129–145` observes a cleared flag and can also reach the proof write after exhausting the loop. Both claim and refund clear the flag (section 1). Require the correct terminal event, transaction and payment delta on Base and an identified Arkade spend to the intended beneficiary. A timeout or missing evidence must remain pending and prevent the next swap. Exercise each refund and restart procedure locally before unattended use. |

**Solver cross-check.** `evm/backend.ts:257–266` uses the encoders at `evm/erc20Swap.ts:112–175` for explicit lock, direct claim and refunds. `packages/solver-app/src/ops/services.ts:1476–1478` uses `directClaimsOnly` to skip a quote-time trace probe. The evidence reader still verifies logs, successful receipt, transaction, five- or six-argument claim, age and canonical block (`evm/claimEvidence.ts:20–37,75–167`). Other execution can require traces (170–194). Keep the clients on the reviewed direct forms.

**Why and decision.** The [reverse run, lines 30–55 and 71–78](https://github.com/eminogrande/nuri-p2p/blob/1e86fc6417473d99e4eb58a8158088b35587ff11/proofs/arkade-receive-de675ba3f6c8.json#L30-L78) records an automatic funding failure and manual covenant funding. `receive/evmOrchestrator.ts:277–282` enters `funding_arkade` before spending, and `core/evmReceivePlan.ts:162–163` waits there for funded evidence. An unattended run needs a tested way to reconcile a pending spend and recover without paying twice. That proof also leaves Arkade settlement and sub-dust change unverified.

### 8. Compiler and arithmetic assumptions

**Invariant — checked on this build, with limits.** V:498–516 writes six words into temporary memory at the free pointer and hashes exactly 192 bytes in a `memory-safe` assembly block. It uses full address words without an explicit mask. The proof vector, independent `abi.encode` test keys and byte comparison support this compiler and ABI path. Repeat on any compiler, optimization or encoding change.

The loops at V:200–210,223–256 put increments and payout sums inside `unchecked`. For distinct, fully backed locks of one exact-transfer asset, a sum bounded by the escrow balance fits `uint256`. This argument depends on full backing and a representable aggregate balance. Both ordinary batch tests paid once and cleared both keys. They do not prove these assumptions for arbitrary token implementations or extreme inputs.

**Why and decision.** A runtime change or a token that violates the backing assumption invalidates this evidence. Keep the compiler settings pinned, retain the key-vector check and leave batch and commitment execution outside the alternating flow.

## Reproduction

Run from the repository root with Git, Bash, Forge 1.11.0 and cached solc 0.8.33. The default fetches the public source into fresh scratch space and runs Forge offline. For the optional historical checks, replace `| bash` below with `| READ_BASE=1 bash`. This run also needs Node 22, the repository's existing `ethers` installation and historical state from the public Base endpoint. It uses only `eth_call`, `eth_getCode` and `eth_getLogs`. The clock read returns block number, timestamp and chain ID. It sends no transaction.

```sh
file=docs/reviews/audit-boltz-v6-adversarial.md
awk '/^```bash$/{p=1;next} /^```$/{p=0} p' "$file" | bash
```

<details>
<summary>Full command, test source and optional historical checks</summary>

```bash
set -euo pipefail
export PATH="$HOME/.foundry/bin:$PATH"
d=$(mktemp -d /mnt/HC_Volume_107808644/scratch/boltz-review.XXXXXXXX)
trap 'rm -rf -- "$d"' EXIT
export TMPDIR="$d"
pin=a932d49c4daaeae3d7940dc1519bf77ef92e6dc1
git init -q "$d/up"
git -C "$d/up" fetch -q --no-tags --depth=1 https://github.com/BoltzExchange/boltz-core.git "$pin"
test "$(git -C "$d/up" rev-parse FETCH_HEAD)" = "$pin"
mkdir -p "$d/run/src" "$d/run/test"
for f in ERC20Swap TransferHelper; do
  git -C "$d/up" show "$pin:contracts/$f.sol" > "$d/run/src/$f.sol"
done
printf '[profile.default]\nsolc_version="0.8.33"\nevm_version="osaka"\n' > "$d/run/foundry.toml"
cat > "$d/run/test/Settlement.t.sol" <<'SOL'
// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;
import {ERC20Swap} from "../src/ERC20Swap.sol";
import {TransferHelper} from "../src/TransferHelper.sol";

interface Vm {
    function roll(uint256) external;
    function expectRevert(bytes4) external;
}

// Exact-unit ledger for these tests only. No allowance model.
contract Units {
    mapping(address => uint256) public balanceOf;
    bool public decline;
    uint256 public payments;
    constructor() { balanceOf[msg.sender] = 100; }
    function setDecline(bool next) external { decline = next; }
    function transferFrom(address from, address to, uint256 n) external returns (bool) {
        if (decline) return false;
        balanceOf[from] -= n;
        balanceOf[to] += n;
        return true;
    }
    function transfer(address to, uint256 n) external returns (bool) {
        if (decline) return false;
        balanceOf[msg.sender] -= n;
        balanceOf[to] += n;
        ++payments;
        return true;
    }
}

contract LegacyUnits {
    mapping(address => uint256) public balanceOf;
    constructor() { balanceOf[msg.sender] = 100; }
    function transferFrom(address from, address to, uint256 n) external {
        balanceOf[from] -= n;
        balanceOf[to] += n;
    }
    function transfer(address to, uint256 n) external {
        balanceOf[msg.sender] -= n;
        balanceOf[to] += n;
    }
}

contract SettlementTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    ERC20Swap s = new ERC20Swap();
    Units t = new Units();
    address me = address(this);
    address payee = address(0xBEEF);
    bytes32 constant P = bytes32(uint256(1));
    bytes32 paymentHash = digest(P);
    uint256 constant H = 800;

    function digest(bytes32 p) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(p));
    }
    function key(bytes32 p, uint256 n, address who) internal view returns (bytes32) {
        return keccak256(abi.encode(digest(p), n, address(t), who, me, H));
    }
    function testOneUnitDirect() public {
        bytes32 k = key(P, 1, me);
        s.lock(paymentHash, 1, address(t), me, H);
        assert(s.swaps(k) && t.balanceOf(address(s)) == 1);
        s.claim(P, 1, address(t), me, H);
        assert(!s.swaps(k) && t.balanceOf(me) == 100);
    }
    function testExplicitPayeeAtHeight() public {
        s.lock(paymentHash, 7, address(t), payee, me, H);
        vm.roll(H);
        s.claim(P, 7, address(t), payee, me, H);
        assert(!s.swaps(key(P, 7, payee)) && t.balanceOf(payee) == 7);
        vm.expectRevert(ERC20Swap.SwapNotFound.selector);
        s.refund(paymentHash, 7, address(t), payee, me, H);
    }
    function testRefundAtHeight() public {
        s.lock(paymentHash, 7, address(t), payee, H);
        vm.roll(H - 1);
        vm.expectRevert(ERC20Swap.SwapNotTimedOut.selector);
        s.refund(paymentHash, 7, address(t), payee, H);
        assert(s.swaps(key(P, 7, payee)));
        vm.roll(H);
        s.refund(paymentHash, 7, address(t), payee, H);
        assert(!s.swaps(key(P, 7, payee)) && t.balanceOf(me) == 100);
        vm.expectRevert(ERC20Swap.SwapNotFound.selector);
        s.claim(P, 7, address(t), payee, me, H);
    }
    function testDeclinedTransfersRollBack() public {
        bytes32 k = key(P, 9, me);
        t.setDecline(true);
        vm.expectRevert(TransferHelper.TokenTransferFromFailed.selector);
        s.lock(paymentHash, 9, address(t), me, H);
        assert(!s.swaps(k) && t.balanceOf(me) == 100);
        t.setDecline(false);
        s.lock(paymentHash, 9, address(t), me, H);
        t.setDecline(true);
        vm.expectRevert(TransferHelper.TokenTransferFailed.selector);
        s.claim(P, 9, address(t), me, H);
        assert(s.swaps(k) && t.balanceOf(address(s)) == 9);
    }
    function testOrdinaryBatch() public {
        ERC20Swap.BatchClaimEntry[] memory a = new ERC20Swap.BatchClaimEntry[](2);
        for (uint256 i; i < 2; ++i) {
            a[i] = ERC20Swap.BatchClaimEntry(bytes32(i+1), i+3, me, H, 0, 0, 0);
            s.lock(digest(a[i].preimage), i+3, address(t), me, H);
        }
        s.claimBatch(address(t), a);
        assert(!s.swaps(key(P, 3, me)) && !s.swaps(key(bytes32(uint256(2)), 4, me)));
        assert(t.payments() == 1 && t.balanceOf(me) == 100);
    }
    function testArrayBatch() public {
        bytes32[] memory ps = new bytes32[](2);
        address[] memory rs = new address[](2);
        uint256[] memory ns = new uint256[](2);
        uint256[] memory hs = new uint256[](2);
        for (uint256 i; i < 2; ++i) {
            (ps[i], rs[i], ns[i], hs[i]) = (bytes32(i+1), me, i+3, H);
            s.lock(digest(ps[i]), ns[i], address(t), me, H);
        }
        s.claimBatch(address(t), ps, ns, rs, hs);
        assert(!s.swaps(key(ps[0], 3, me)) && !s.swaps(key(ps[1], 4, me)));
        assert(t.payments() == 1 && t.balanceOf(me) == 100);
    }
    function testEmptyReturnExplicitRefund() public {
        LegacyUnits legacy = new LegacyUnits();
        bytes32 k = s.hashValues(paymentHash, 11, address(legacy), me, payee, H);
        s.lock(paymentHash, 11, address(legacy), me, payee, H);
        assert(s.swaps(k) && legacy.balanceOf(address(s)) == 11);
        vm.roll(H);
        s.refund(paymentHash, 11, address(legacy), me, payee, H);
        assert(!s.swaps(k) && legacy.balanceOf(payee) == 11);
    }
    function testZeroAmountRejected() public {
        vm.expectRevert(ERC20Swap.ZeroAmount.selector);
        s.lock(paymentHash, 0, address(t), me, H);
    }
}
SOL
(
  cd "$d/run"
  forge test --offline --color never
  forge lint --offline --color never --only-lint ecrecover -- src/ERC20Swap.sol 2>&1 |
    grep -E 'warning\[ecrecover\]|src/ERC20Swap.sol:[0-9]+'
)
if [[ "${READ_BASE:-0}" == 1 ]]; then
  node - "$d/run" <<'JS'
const assert = require('node:assert/strict')
const read = f => JSON.parse(require('node:fs').readFileSync(f))
const {Interface, TypedDataEncoder, id, keccak256, sha256, toQuantity, AbiCoder, solidityPacked} = require('ethers')
const v6 = read('proofs/erc20swap-v6-deploy.json'), old = read('proofs/erc20swap-deploy.json')
const proof = read('proofs/arkade-swap-45978f9d14ab.json')
const artifact = read(process.argv[2]+'/out/ERC20Swap.sol/ERC20Swap.json')
const abi = new Interface(artifact.abi)
const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const token = new Interface(['function decimals() view returns(uint8)', 'function balanceOf(address) view returns(uint256)',
                              'event Transfer(address indexed from,address indexed to,uint256 amount)'])
async function rpc(method,...params) {
  await new Promise(resolve=>setTimeout(resolve,300))
  const r = await fetch('https://base-rpc.publicnode.com',{
    method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(20000),
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  const {result,error} = await r.json()
  assert.ok(result, error?.message || method)
  return result
}
async function call(to, fn, args, block, iface=abi) {
  const data = iface.encodeFunctionData(fn,args)
  const out = await rpc('eth_call',{to,data},toQuantity(block))
  return iface.decodeFunctionResult(fn,out)[0]
}
async function clock(tag) {
  // NUMBER, TIMESTAMP, CHAINID returned as words by an eth_call with no state writes.
  const data = '0x43600052426020524660405260606000f3'
  const out = await rpc('eth_call',{data},tag)
  const [height,time,chain] = out.slice(2).match(/.{64}/g).map(x=>Number('0x'+x))
  assert.equal(chain,8453)
  assert.equal(height,Number(tag))
  return [height,time]
}
async function main() {
  const [tip] = await clock(toQuantity(77677866))
  const x = v6.keyVector.inputs
  const args = [x.preimageHash,x.amount,x.token,x.claim,x.refund,x.timelock]
  const types = ['bytes32','uint256','address','address','address','uint256']
  for (const [v,p,field] of [[3,old,'timeout'],[6,v6,'timelock']]) {
    const a = p.address, view = (name,values=[])=>call(a,name,values,tip)
    const domain = TypedDataEncoder.hashDomain({name:'ERC20Swap',version:String(v),chainId:8453,verifyingContract:a})
    const refund = id('Refund(bytes32 preimageHash,uint256 amount,address tokenAddress,address claimAddress,uint256 '+field+')')
    const key = keccak256(v===3 ? solidityPacked(types,args) : AbiCoder.defaultAbiCoder().encode(types,args))
    const code = await rpc('eth_getCode',a,toQuantity(tip))
    assert.equal(keccak256(code),p.runtimeCodehash ?? p.bytecodeHash)
    assert.equal(await view('version'), BigInt(v))
    assert.equal(await view('DOMAIN_SEPARATOR'),domain)
    assert.equal(await view('TYPEHASH_REFUND'),refund)
    assert.equal(await view('hashValues',args),key)
    if(v===6) {
      assert.equal(key,v6.keyVector.hashValues)
      const rt = Buffer.from(artifact.deployedBytecode.object.slice(2),'hex')
      for(const {start,length} of Object.values(artifact.deployedBytecode.immutableReferences).flat()) {
        assert.equal(length,32)
        Buffer.from(domain.slice(2),'hex').copy(rt,start)
      }
      assert.ok('0x'+rt.toString('hex')===code)
    }
    console.log(tip,v,(code.length-2)/2,keccak256(code),key)
    console.log('domain',domain,'refund',refund)
  }
  const {evmLockupEvent:l,evmClaimEvent:c} = proof.evidence
  const a = v6.address, payee = proof.agents.client.evmClaimAddress, payer = proof.agents.solver.evmRefundAddress
  const n = BigInt(proof.amounts.usdcUnits)
  assert.equal(await call(usdc,'decimals',[],tip,token),6n)
  assert.equal(l.preimageHash,'0x'+proof.rfq.paymentHash)
  for(const [e,name,from,to] of [[l,'Lockup',payer,a],[c,'Claim',a,payee]]) {
    const b = toQuantity(e.block)
    async function event(address,topics) {
      const logs = await rpc('eth_getLogs',{address,fromBlock:b,toBlock:b,topics})
      const match = logs.filter(x=>x.transactionHash===e.tx && !x.removed)
      assert.equal(match.length,1)
      return match[0]
    }
    const log = await event(a,[abi.getEvent(name).topicHash,l.preimageHash])
    if(name==='Claim') assert.ok(sha256(log.data)===l.preimageHash)
    if(name==='Lockup') {
      const locked = abi.parseLog(log).args
      assert.equal(locked.amount,n)
      assert.equal(locked.tokenAddress.toLowerCase(),usdc)
      assert.equal(locked.claimAddress.toLowerCase(),payee.toLowerCase())
      assert.equal(locked.refundAddress.toLowerCase(),payer.toLowerCase())
      const k = await call(a,'hashValues',[...locked],e.block)
      const states = []
      for (const h of [l.block-1,l.block,c.block]) states.push(await call(a,'swaps',[k],h))
      assert.deepEqual(states,[false,true,false])
      console.log('lock states',states.join('/'))
    }
    const tx = await event(usdc,token.encodeFilterTopics('Transfer',[from,to]))
    assert.equal(token.parseLog(tx).args.amount,n)
    const bal = (who,h)=>call(usdc,'balanceOf',[who],h,token)
    for (const [who,expected] of [[from,-n],[to,n]]) {
      const delta = await bal(who,e.block) - await bal(who,e.block-1)
      assert.equal(delta,expected)
    }
    console.log(name,...await clock(b),'unit deltas',String(-n),String(n))
  }
  console.log('sample +150',...await clock(toQuantity(l.block+150)))
}
main().catch(e=>{console.error(e.message.slice(0,160)); process.exitCode=1})
JS
fi
```

</details>

<details>
<summary>Captured output with READ_BASE=1</summary>

```text
Compiling 3 files with Solc 0.8.33
Solc 0.8.33 finished in 174.08ms
Compiler run successful!

Ran 8 tests for test/Settlement.t.sol:SettlementTest
[PASS] testArrayBatch() (gas: 301203)
[PASS] testDeclinedTransfersRollBack() (gas: 360738)
[PASS] testEmptyReturnExplicitRefund() (gas: 547342)
[PASS] testExplicitPayeeAtHeight() (gas: 250851)
[PASS] testOneUnitDirect() (gas: 201257)
[PASS] testOrdinaryBatch() (gas: 299524)
[PASS] testRefundAtHeight() (gas: 280719)
[PASS] testZeroAmountRejected() (gas: 40308)
Suite result: ok. 8 passed; 0 failed; 0 skipped; finished in 9.91ms (10.60ms CPU time)

Ran 1 test suite in 10.61ms (9.91ms CPU time): 8 tests passed, 0 failed, 0 skipped (8 total tests)
warning[ecrecover]: `ecrecover` call does not reject malleable signatures
    ╭▸ src/ERC20Swap.sol:162:36
warning[ecrecover]: `ecrecover` call does not reject malleable signatures
    ╭▸ src/ERC20Swap.sol:321:36
warning[ecrecover]: `ecrecover` call does not reject malleable signatures
    ╭▸ src/ERC20Swap.sol:471:36
77677866 3 6157 0x340707a93e2edcd226d9512cf1b045db5376936be48c5caa40887cfff1003441 0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4
domain 0x5c6cde8c109bf60b0d78776af39dd25a3f9e36557e0b477b7ac77995d0535ead refund 0x170d759fe7da17205d54afcd1ce01fa24c1e02f75ffb117e59c0b25a855a944f
77677866 6 8535 0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9 0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895
domain 0x4806ff2c6430a835176799267ca3193b181b493cb247af7e5487d28d28f70f23 refund 0xf06c1ed74d5a145979b4b0602a00298e700feb0c04a27a49be9b6f0e7a4349dd
lock states false/true/false
Lockup 77234677 1798637311 unit deltas -242655 242655
Claim 77234731 1798637321 unit deltas -242655 242655
sample +150 77234827 1798637341
```

</details>

## Must-haves before more funding

1. **Check the rail and each quote.** Verify chain, pinned runtime, exact key, parties, acceptable net output, available funds and gas, allowance and a fresh quote before committing (sections 5 and 7).
2. **Enforce the time budget at each irreversible step.** Confirm that both daemons use 151 confirmations, 30 seconds minimum age, 900 seconds quote validity and direct claims. Check the actual counter-leg, age, depth and both remaining windows before disclosure, including on resume (sections 3, 6 and 7).
3. **Prove completion or stop.** Record attributable settlement of both legs. Rehearse expired quotes, missed funding, restarts and refunds with no funds at risk. Keep ambiguous swaps pending and prevent a new round until reconciled (sections 6 and 7).
4. **Keep the supported path narrow.** Use only pinned USDC and ordinary direct calls with fresh payment hashes. Obtain independent assurance for the unresolved signature and callback questions before extending support or treating this as a full security assessment (sections 1–5 and 8).

## Parked

- The comments at V:187,401 describe token amounts as WEI. Clarify units when upstream comments are next updated. The active calls use integer token units.
- `src/arkade-quote.mjs:23–25` has a fixed 100,000,000 height ceiling. Revisit before Base approaches it to avoid rejecting otherwise current quotes.
- `core/evmReceivePlan.ts:54–58` mentions a roughly two-minute Base cutoff. Refresh that estimate when updating solver documentation. The implemented condition counts blocks.

## Verdict

**No clearance for further funding of unattended alternating swaps.** The pinned v6 runtime and ordinary USDC settlement behavior matched the evidence tested. The immediate blockers are client-side enforcement of the agreed terms and time windows, plus reliable completion and recovery in both directions. Keep the address pinned while those controls are verified. Cross-chain atomicity and the safety of all public entry points remain unverified.
