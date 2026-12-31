# Audit A · Which ERC20Swap does Arkade use?

**Keep the existing Base v6 address pinned. Reserve the repository build for the legacy rail.**
Both deployments reproduce exactly. A fresh build of the pinned Boltz revision produces
the Arkade runtime. The four Solidity files in this repository reproduce the legacy v3
source tree, as the original [Arkade plan](../arkade-steps.md#L14-L19) intended.

Reviewed 2026-12-31 at `eaa3d8b594ef4d5efeeaa682453546c4184b4a80` on `main`.
This review covers provenance, deployment evidence, configuration and contract
semantics. It gives no general security clearance for live swaps. I did not sign or
broadcast any live transaction.

## Deployment evidence

I fetched [BoltzExchange/boltz-core at a932d49c4daaeae3d7940dc1519bf77ef92e6dc1](https://github.com/BoltzExchange/boltz-core/tree/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts)
and [v2.1.3 at b59e9e59771d015843db3e31cf16b1db5184f174](https://github.com/BoltzExchange/boltz-core/tree/b59e9e59771d015843db3e31cf16b1db5184f174/contracts)
into an empty Git repository. All v6 file references below use the first revision’s
`contracts/` directory. I compiled the freshly fetched source
independently of any pre-existing temporary artifact.

| Base mainnet, chain 8453 | Legacy v3 | Arkade v6 |
|---|---|---|
| Proof | [erc20swap-deploy.json, lines 2–14](../../proofs/erc20swap-deploy.json#L2-L14) | [erc20swap-v6-deploy.json, lines 2–23](../../proofs/erc20swap-v6-deploy.json#L2-L23) |
| Contract | `0x04A35BFc582e6E1Ecd7388d526f4A9495430Dc14` | `0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B` |
| Creation transaction | [0x0a04790d…f7b6](https://basescan.org/tx/0x0a04790d59b92df55584b47b699ca6be723a451694db31b79cd00d4c37c2f7b6) | [0xa32a7eb7…28da](https://basescan.org/tx/0xa32a7eb7ce8c582e541059fde4c167b22cb800e82a211d4bf25bc6af002328da) |
| Receipt block / status | 76,400,590 / 1 | 77,227,870 / 1 |
| Build input | repository `contracts/ERC20Swap.sol` | v6 `ERC20Swap.sol` and `TransferHelper.sol` under `src/` |
| solc / EVM | 0.8.28+commit.7893614a / Prague | 0.8.33+commit.64118f21 / Osaka |
| Creation / runtime bytes | 6,607 / 6,157 | 8,942 / 8,535 |
| Runtime Keccak-256 | `0x340707a93e2edcd226d9512cf1b045db5376936be48c5caa40887cfff1003441` | `0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9` |
| `version()` / `swaps(0)` | 3 / false | 6 / false |
| `hashValues` for the [same vector](../../proofs/erc20swap-v6-deploy.json#L12-L22) | `0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4` | `0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895` |

Both `mainnet.base.org` and `base-rpc.publicnode.com` returned matching creation
input, receipt sender, address and block. Each compiled creation input matched the
entire transaction input. Each reconstructed runtime matched **every byte** of
`eth_getCode` at creation and again at block **77,674,267**. Both endpoints also
agreed on the four view calls in the check below. The v3 proof's `bytecodeHash`
is a runtime hash, as shown by `scripts/deploy-erc20swap.mjs:63–65,81–82`.

I used Forge 1.11.0 with the optimizer and IR pipeline off and IPFS metadata retained.
Solidity writes [immutable values](https://docs.soliditylang.org/en/latest/contracts.html#immutable)
during construction. I derived them from source, chain and address without copying
bytes from the chain. For v3 the domain starts at offsets 635 and 1510 and the
refund type hash at 1146 and 1543 (`contracts/ERC20Swap.sol:38–51`). For v6 the
domain starts at 1400, 1966, 2517 and 2989 ([v6 ERC20Swap.sol, lines 36–44](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L36-L44)).
Using the v6 address in the **repository** constructor calculation still gives
6,157 bytes and `0x3ee827f629d14e14590a5dbfca183c17b2a6046e16bee2116aff128d4187d897`.
The address alone cannot explain the difference.

<details>
<summary>Repeat the source comparison, builds and read-only Base checks</summary>

Run the Bash block from the repository root with its submodules initialized, the
locked Node dependencies installed, Node 22, Forge 1.11.0 on PATH and both solc
versions cached. It uses a fresh temporary directory each time, downloads only
public upstream source, and makes read-only RPC calls. Four `cmp` differences
against v6 are expected. Any mismatch against v2.1.3 or either deployment fails
the check. To cross-check, substitute `mainnet.base.org` for the RPC hostname.

```bash
set -euo pipefail
d=$(mktemp -d)
trap 'rm -rf -- "$d"' EXIT
pin=a932d49c4daaeae3d7940dc1519bf77ef92e6dc1
git init -q "$d/up"
up() { git -C "$d/up" "$@"; }
up fetch -q --no-tags --depth=1 https://github.com/BoltzExchange/boltz-core.git \
  "$pin" refs/tags/v2.1.3:refs/tags/v2.1.3
test "$(up rev-parse 'v2.1.3^{commit}')" = b59e9e59771d015843db3e31cf16b1db5184f174
mkdir -p "$d/v6/src"
for name in ERC20Swap EtherSwap TransferHelper TestERC20; do
  f="contracts/$name.sol"
  up show "v2.1.3:$f" | cmp - "$f"
  up show "$pin:$f" > "$d/$name.sol"
  rc=0
  cmp "$f" "$d/$name.sol" || rc=$?
  test "$rc" = 1
done
cp "$d/ERC20Swap.sol" "$d/TransferHelper.sol" "$d/v6/src/"
printf '[profile.default]\nsolc_version="0.8.33"\n' > "$d/v6/foundry.toml"
forge build -q --offline --no-cache --out "$d/v3/out" contracts/ERC20Swap.sol
forge build -q --offline --root "$d/v6"
node --input-type=module - "$d" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AbiCoder, Interface, TypedDataEncoder, ZeroHash, id, keccak256, solidityPacked } from 'ethers'
const read = f => JSON.parse(readFileSync(f))
const v6 = read('proofs/erc20swap-v6-deploy.json')
const x = v6.keyVector.inputs
const args = [x.preimageHash, x.amount, x.token, x.claim, x.refund, x.timelock]
const types = ['bytes32','uint256','address','address','address','uint256']
async function rpc(method, ...params) {
  const r = await fetch('https://base-rpc.publicnode.com', {
    method:'POST', headers:{'content-type':'application/json'}, signal:AbortSignal.timeout(20000),
    body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})
  })
  const {result,error} = await r.json()
  assert.ok(result, error?.message || method)
  return result
}
assert.equal(Number(await rpc('eth_chainId')), 8453)
for (const [v,p] of [[3,read('proofs/erc20swap-deploy.json')],[6,v6]]) {
  assert.equal(p.chainId,8453)
  assert.equal(p.version ?? p.readBack.version,v)
  const a = read(process.argv[2]+'/v'+v+'/out/ERC20Swap.sol/ERC20Swap.json')
  const abi = new Interface(a.abi), to = p.address, height = '0x'+p.block.toString(16)
  const tx = await rpc('eth_getTransactionByHash',p.txHash)
  const rc = await rpc('eth_getTransactionReceipt',p.txHash)
  assert.equal(rc.transactionHash,p.txHash)
  assert.equal(rc.blockNumber,height)
  assert.equal(rc.contractAddress,to.toLowerCase())
  assert.equal(rc.from,p.deployer.toLowerCase())
  assert.equal(rc.status,'0x1')
  assert.equal(tx.hash,p.txHash)
  assert.equal(tx.blockHash,rc.blockHash)
  assert.equal(tx.to,null)
  assert.equal(tx.input,a.bytecode.object)
  const key = keccak256(v===3 ? solidityPacked(types,args) : AbiCoder.defaultAbiCoder().encode(types,args))
  assert.equal(key,v===6 ? v6.keyVector.hashValues :
    '0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4')
  function runtime(address) {
    const domain = TypedDataEncoder.hashDomain({name:'ERC20Swap',version:String(v),chainId:8453,verifyingContract:address})
    const refund = id('Refund(bytes32 preimageHash,uint256 amount,address tokenAddress,address claimAddress,uint256 timeout)')
    const code = Buffer.from(a.deployedBytecode.object.slice(2),'hex')
    for (const {start,length} of Object.values(a.deployedBytecode.immutableReferences).flat()) {
      assert.equal(length,32)
      const word = v===3 && [1146,1543].includes(start) ? refund : domain
      Buffer.from(word.slice(2),'hex').copy(code,start)
    }
    return {domain,code:'0x'+code.toString('hex')}
  }
  const {domain,code} = runtime(to)
  if (v===6) assert.equal(p.runtimeCodehash,
    '0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9')
  assert.equal(code.length/2-1,p.deployedBytes)
  assert.equal(keccak256(code),p.runtimeCodehash ?? p.bytecodeHash)
  if (v===3) {
    const candidate = keccak256(runtime(v6.address).code)
    assert.notEqual(candidate,v6.runtimeCodehash)
    console.log('repository build at v6 address',candidate)
  }
  for (const block of [height,'0x'+(77674267).toString(16)]) {
    assert.ok(await rpc('eth_getCode',to,block) === code,'runtime mismatch')
    for (const [fn,params,expected] of [['version',[],BigInt(v)],['DOMAIN_SEPARATOR',[],domain],
      ['hashValues',args,key],['swaps',[ZeroHash],false]]) {
      const data = abi.encodeFunctionData(fn,params)
      const out = await rpc('eth_call',{to,data},block)
      assert.equal(abi.decodeFunctionResult(fn,out)[0],expected)
    }
  }
  console.log(v, p.block, to, p.deployedBytes, keccak256(code), key)
}
JS
```

</details>

## Contract behavior checked

- **Swap identity.** Both versions hash the payment hash, raw amount, token, claim
  address, refund address and block height, in that order. v3 packs the fixed-width
  fields into 156 bytes (`contracts/ERC20Swap.sol:222–231`). v6 writes six 32-byte
  words in assembly, equivalent here to `abi.encode` ([v6 ERC20Swap.sol, lines 498–516](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L498-L516)).
  The measured keys differ. A lock on v3 alone cannot be claimed on v6 or vice
  versa. Each contract reads its own `swaps` mapping (v3 lines 20, 110–118,
  255–256 and v6 lines 49, 589–597, 624–625). Neither key includes chain,
  deployment address or version. The vector proves interoperability for those
  inputs only. Always scope a local key to its chain, contract and version.
- **Claim and refund.** Ordinary claims recompute SHA-256 over the 32-byte
  preimage. The five-argument claim uses the sender as beneficiary. The explicit
  six-argument form pays the named claimant regardless of who submits it.
  The normal claim path requires a live entry and has no expiry test. Ordinary
  refunds open at the stated block, including equality. v3 binds the refund to
  the sender. v6 also supports an explicit refund recipient bound into the key.
  A cooperative refund takes the claim address's authorization in place of waiting.
  These are contract rules. Cross-chain timing margins remain a wallet responsibility.
  See v3 `ERC20Swap.sol:83–124,135–141,155–179,235–249` and v6
  `ERC20Swap.sol:130–136,269–273,286–336,385–397,435–447,575–630`.
- **Signatures and disclosure.** Both [EIP-712](https://eips.ethereum.org/EIPS/eip-712#definition-of-domainseparator)
  domains include name, version, chain ID and verifying address. Both on-chain
  `DOMAIN_SEPARATOR()` values matched those inputs. The v3 refund type names
  the last field `timeout`. The v6 type uses `timelock` (v3 lines 38–50, v6 lines 26–44).
  The signed claim binds its destination to the caller. The commitment path
  checks the refund address’s authorization and batches aggregate payouts
  (v6 lines 152–180, 190–259, 409–424, 460–488, 533–565). The ordinary claim
  publishes the preimage in calldata and a claim event. A successful finalized
  receipt for the expected contract and tuple is the relevant settlement evidence
  (`scripts/arkade-client.mjs:59–70`, v6 lines 77, 584–600, `docs/arkade-steps.md:46–49`).
- **Transfers and amounts.** A five-argument v6 lock defaults the refund to the
  sender. The explicit form names both recipients and charges the sender. Both
  versions set the entry before `transferFrom` and delete it before ordinary
  payouts. The helpers check call success and empty or true return data.
  Amounts are positive integer token units, with no division, rounding or fee
  adjustment in the ordinary lock. The helper does not measure a balance delta.
  See v3 `ERC20Swap.sol:118–124,192–211,245–249`, `TransferHelper.sol:25–47`,
  v6 `ERC20Swap.sol:117–121,350–375,393–396,597–618` and
  [v6 TransferHelper.sol, lines 29–46](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/TransferHelper.sol#L29-L46).
  Keep exact-transfer assets as the scope and verify actual funding.
- **Observed USDC settlement.** The token in `scripts/arkade-client.mjs:27` and
  `scripts/arkade-receive.mjs:15` matches [Circle's Base listing](https://developers.circle.com/stablecoins/usdc-contract-addresses).
  `decimals()` returned 6 at block 77,674,267. For the [recorded swap](../../proofs/arkade-swap-45978f9d14ab.json#L13-L19),
  `eth_getTransactionReceipt` returned status 1 for both transactions. The USDC
  logs showed 242,655 units into v6 at 77,234,677 and 242,655 to the specified
  claimant at 77,234,731. That observation covers one payment.
- **Deployment permissions.** The script checks for the exact `--execute`
  argument. The dry path builds, displays a placeholder and exits before the
  JavaScript key read or wallet creation. With an empty environment apart from
  HOME and PATH, `npm run deploy:erc20swap` printed 6,607 creation bytes,
  6,157 deployed bytes and the dry-run exit message. The execution path checks
  key syntax and receipt success. I found no explicit print of the secret value.
  Subprocesses inherit the environment, and child output can reach the console.
  Keep signing credentials out of build and verification subprocesses.
  See `scripts/deploy-erc20swap.mjs:15–24,35–60,80,88–96` and `src/fill.mjs:216–239`.

**Unverified.** This review did not perform adversarial testing of reentrancy,
transaction ordering, front-running, nuisance locks, signature malleability or
replay, fee-charging tokens, dust griefing or cross-chain timing. Forge emitted
`ecrecover` warnings at v6 lines 162, 321 and 471. No exploitability conclusion
follows from those diagnostics. No independent upstream audit is attested here.
I did not exercise the signing path, establish third-party logging behavior,
confirm what a running solver loaded or verify explorer publication.

## Findings (annotated)

### A1 · The repository build targets v3 · blocker for a v6 release

**Claim.** All four local Solidity files differ from v6. Every one matches
Boltz v2.1.3 byte for byte. The checked-in deploy script builds the legacy
contract even though Arkade uses v6.

**Proof.** Fresh Git blobs compared with `cmp` produced the following results.
Positions count from one. The local README has no v6 counterpart
(`git ls-tree a932d49c -- contracts/README.md` returned no entries).

| File under `contracts/` | Local / v6 bytes | First difference | Meaning |
|---|---:|---|---|
| ERC20Swap.sol | 11,733 / 27,842 | byte 55, line 3 | Local line 12 generates `version() = 3`. v6 lines 24, 84–86 return 6. |
| EtherSwap.sol | 10,808 / 25,468 | byte 55, line 3 | Local lines 12, 183–190 use v3 and packed fields. v6 lines 24, 429–443 use v6 and five words. |
| TransferHelper.sol | 2,848 / 2,819 | byte 203, line 6 | Local lines 16, 28–30, 44–47 use revert strings. v6 lines 9–11, 20, 32, 46 use custom errors. |
| TestERC20.sol | 516 / 529 | byte 55, line 3 | Lines 3 and 5 change compiler constraint and import form. Both mint initial supply in the constructor at line 14. |

`contracts/README.md:3–12` names v2.1.3 correctly. `docs/arkade-steps.md:14–19,58`
explicitly separates the v6 build. `foundry.toml:2–7` selects `contracts/` and
solc 0.8.28. `scripts/deploy-erc20swap.mjs:18–29,62–86` reads that artifact,
checks for code and an empty mapping entry, records the observed version and
writes the v3 proof path. There is no expected-version or runtime comparison.
The ten passing Forge tests import that tree (`test/contracts/ERC20Swap.t.sol:4–5`,
`test/contracts/ERC20SwapKey.t.sol:4,12–19`). The fixed vector in that suite matches
the v3 column above. Only the fresh v6 build matched the 8,535-byte v6 runtime.

**Why.** Following the repository deployment path would spend gas on another v3
contract and replace the legacy proof. A successful local test run gives no v6
behavioral coverage.

**Decision.** Preserve the legacy files. Label this deploy path v3-only and
require the separate pinned v6 build and full runtime comparison for any v6
release. The source difference supplies no reason to replace the live v6 instance.

### A2 · Selecting v6 and verifying its identity are separate steps · major

**Claim.** Both Arkade clients select v6. They check quoted chain and address,
but the pre-funding identity checks specified in the plan are incomplete.
The legacy driver still selects v3 by default.

**Proof.**

- `scripts/arkade-client.mjs:27–33,44–52,153–157,191–201`,
  `src/arkade-quote.mjs:19–25` and `scripts/arkade-receive.mjs:15–21,48–54,86–109`
  select the v6 address and use the six-word key. The providers are configured
  with a static network. Neither script calls `version()`, `getCode()` or
  `hashValues()` before funding or approving. Compare `docs/arkade-steps.md:44`.
  Both load an ABI from `/tmp/v6proj/out/ERC20Swap.sol/ERC20Swap.json`.
  A read-only comparison after the independent build returned
  `ABI equal = true, creation bytecode equal = true` on this machine.
- `solver/base.example.json:15–17` selects Base v6. A local equality check
  against the public proofs for `/root/arkade-solver/base.config.json` returned
  `Base chain matches = true, HTLC matches v6 = true, contains v3 = false`.
- `scripts/prove-swap.mjs:88–101,198–206` defaults to the v3 proof.
  `NURI_ERC20SWAP` changes the address only. The shared helper remains packed
  (`src/evm-htlc.mjs:63–74`). The legacy [swap proof](../../proofs/swap-6534763c7ae1.json#L8)
  and `README.md:48–56` accurately distinguish the historical route.

**Why.** A wallet using the v3 helper on v6 asks for a different mapping entry,
as the two measured keys show. It can miss a funded lock and delay recovery.

**Decision.** Before first funding or approval, require the signing RPC's
`eth_chainId`, pinned address, version, runtime hash and key vector to agree
with the intended proof. Reject mismatches and unavailable checks. Keep the
legacy driver bound to v3. Rebuild the ABI from the pinned input on each host.

### A3 · The verification path cannot substantiate the Basescan claim · major

**Claim.** A successful deploy proof can exist without successful source
verification. The command generated by this checkout fails local argument parsing.

**Proof.** `contracts/README.md:17–19` asserts verification. The script writes
the proof first, makes submission conditional on an API key, and only logs a
nonzero verification result (`scripts/deploy-erc20swap.mjs:32–33,72–101`).
The parser-only check `forge verify-contract --chain 8453 --verifier-url https://api.basescan.org/api --env-key ETHERSCAN_API_KEY --help`
returned `error: unexpected argument '--env-key' found` with Forge 1.11.0.
The URL also uses the [retired V1 API](https://docs.etherscan.io/v2-migration).
Both explorer pages returned HTTP 403 here and the keyless V2 lookup returned
`Missing/Invalid API Key`. Publication may have occurred separately.

**Why.** The proof demonstrates a deployment. Operators relying on the README
cannot establish that Basescan published the corresponding source from this evidence.

**Decision.** Treat both explorer statuses as **unverified**. Use the supported
chain-aware verifier, check the final response and retain a separate per-address
verification result before claiming publication.

## Must-haves

1. **A2 before new funding.** Verify the complete v6 identity at the point of use,
   and refuse to apply the legacy key helper to v6.
2. **A1 before rebuilding or deploying.** Keep the two source revisions, build
   inputs, expected hashes and deployment records separate.
3. **A3 before claiming explorer verification.** Require independent evidence
   of publication for each exact deployment.

## Parked

- **A4 · minor.** `contracts/README.md:3–5` describes MIT while
  `contracts/TransferHelper.sol:1` declares GPL-3.0-or-later. Preserve the upstream
  header and clarify attribution at the next documentation pass.
- **A5 · minor.** `docs/arkade-steps.md:68–70` predates the v6 receipt in
  `proofs/erc20swap-v6-deploy.json:5–10`. Mark the planning note historical when
  updating the plan so readers can find the deployed address.
- **A6 · minor.** `test/contracts/ERC20Swap.t.sol:18–19,33–36,75–80` changes the preimage
  without setting the intended claimant. Isolate that variable when revisiting
  the legacy suite so the assertion proves the stated condition.

## Verdict

**Retain the pinned v6 deployment. Withhold approval for new funding based on this
review alone.** Both creation and runtime bytes match the pinned upstream revision.
The deliberate presence of v3 in the repository does not invalidate v6. Enforce
the identity checks before relying on the clients and obtain separate assurance
for the unverified behaviors above. No redeployment is indicated by the evidence.
