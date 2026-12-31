# Audit B · Arkade clients, quotes and recovery

**2026-12-31 · Hold new funding.** At Base block **77,675,186**, three matured
v6 locks totaling **0.600000 USDC** still matched local receive notes. No
refund was sent. The most urgent work is to reconcile those locks and give
each first funder a tested way to recover.

## Scope and evidence

The supplied checkout was `da7abc7`. This report is based on `main@eaa3d8b`
so the diff contains only this document. The three wallet and settlement scripts
and all five reviewed `src/` modules are identical between those revisions.
References to **D1** use [1e86fc6](https://github.com/eminogrande/nuri-p2p/commit/1e86fc6417473d99e4eb58a8158088b35587ff11)
for the updated template, receive proof and swap guide. **N4** uses
[8d0beff](https://github.com/eminogrande/nuri-p2p/commit/8d0beffffa3a341b5eb0ce6091b71fcd9808963b)
for the open driver. Neither change is in the PR base.

- `send`, `receive`, `wallets` and `open` below mean the files in `scripts/`
  named `arkade-client.mjs`, `arkade-receive.mjs`, `arkade-wallets.mjs` and
  `arkade-open-rfq.mjs`, respectively. `swaps/` refers to the private
  directory under `/root/nuri-p2p`. No file from it belongs in a PR.
- `U/` means [arkade-os/intent-solver@59e87dc](https://github.com/arkade-os/intent-solver/tree/59e87dc080f0d9209e68dc65925e2411ed829353/packages)
  under `packages/`. `SDK/` means the installed `@arkade-os/swap@0.1.22/dist/`.
  The upstream checkout had that HEAD and no tracked changes. The six copied
  entry points were untracked. Build reproducibility is **unverified**.
- `ps` and `ss -ltnp` showed the two existing Node servers on loopback ports
  8899 and 8898, both running from `/root/arkade-solver`. No solver was started,
  stopped or queried for a quote. No wallet was opened, transaction signed or
  broadcast, or private input sent to an RPC. On-chain checks used public
  deployments, published vectors and event data. Local comparisons returned
  counts or booleans only.

### Checks run

The following focused command works on the PR base. It passed **45/45**.

```sh
node --test --test-concurrency=1 test/arkade-{quote,rfq-nostr,open-rfq}.test.mjs test/evm-htlc.test.mjs test/swap.test.mjs
```

On the supplied checkout, `npm run check` passed, `npm test` passed **137/137**
including the N4 local stub and read-only Base tests, and `npm run test:contracts`
passed **10/10** against the vendored **v3** contract. On the PR base,
`npm run check` passed and `npm test` passed **135/135**. The two page suites
bundled with the installed esbuild and skipped for lack of Chrome. No live
claim, refund, crash recovery, signer rotation or unilateral exit was tested.

### Base and swap-key cross-check

Read-only JSON-RPC on `https://mainnet.base.org` returned `eth_chainId = 8453`.
For each address I used `eth_getCode`, hashed the returned runtime bytes, and
called `version()` and `hashValues(...)` by `eth_call`. Both runtimes match
`proofs/erc20swap-deploy.json:3-14` and `proofs/erc20swap-v6-deploy.json:3-21`.
The shared test vector is the latter file's `keyVector.inputs`, in order
**preimageHash, amount, token, claim, refund, timelock**.

| Read | v3 | v6 |
|---|---|---|
| Address | `0x04A35BFc582e6E1Ecd7388d526f4A9495430Dc14` | `0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B` |
| Version / bytes | 3 / 6,157 | 6 / 8,535 |
| Runtime Keccak-256 | `0x340707a93e2edcd226d9512cf1b045db5376936be48c5caa40887cfff1003441` | `0x30bcd827d141bc50fdd776967379a184dc1eb44bb94cfafdab59de90524901b9` |
| Contract `hashValues` | `0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4` | `0x968afdaaef2e75c40e54079c69c8f1613bb94af6fc95ca4272211a6c96dac895` |
| Local match | Packed 156 bytes, `src/evm-htlc.mjs:67-74` | Six 32-byte words, both Arkade scripts and installed solver |

All four endpoints in `src/constants.mjs:35-40` agreed on the v6 runtime,
version, vector, chain and six USDC decimals. At mainnet.base.org tip
77,674,288, the preceding 6,000 heights spanned 1,200 seconds, consistent
with [Base's 200 ms block interval](https://docs.base.org/specifications/reference/configuration).
This is a point-in-time check. No client's future RPC responses are guaranteed.

To reproduce the two contract reads and the shared helper result with
public inputs only, run this from the repository root.

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import { Contract, JsonRpcProvider, dataLength, keccak256 } from 'ethers'
import { ERC20SWAP_ABI, swapKey } from './src/evm-htlc.mjs'
const proof = name => JSON.parse(readFileSync('proofs/' + name + '.json', 'utf8'))
const v6 = proof('erc20swap-v6-deploy')
const x = v6.keyVector.inputs
const rpc = new JsonRpcProvider('https://mainnet.base.org', 8453, { batchMaxCount: 1 })
for (const { address } of [proof('erc20swap-deploy'), v6]) {
  const c = new Contract(address, [...ERC20SWAP_ABI, 'function version() view returns (uint8)'], rpc)
  const code = await rpc.getCode(address)
  const key = await c.hashValues(x.preimageHash, x.amount, x.token, x.claim, x.refund, x.timelock)
  console.log(address, await c.version(), dataLength(code), keccak256(code), key)
}
console.log('shared', swapKey({ ...x, claimAddress: x.claim, refundAddress: x.refund }))
rpc.destroy()
JS
```

### Quote mutation ledger

`src/arkade-quote.mjs:11-34` runs for HTTP and directed Nostr sends. Its
baseline passed. These are the observed one-field refusals from
`test/arkade-quote.test.mjs:8-94`. There are **11 fields, 10 reasons**.
`p` means `quote.profile`. The client supplies the expectations, including
the exact directional pair with the Base USDC address.

| Field | Predicate | One change | Result |
|---|---|---|---|
| `type` | Exactly `rfq_quote` | `rfq_offer` | reject `rfq_id` |
| `rfq_id` | Exact requested ID | Different 32-byte ID | reject `rfq_id` |
| `pair` | Exact requested string | Replace USDC with zero address | reject `pair` |
| `from_amount` | Equal after Number conversion | 500 → 501 | reject `from_amount` |
| `to_amount` | Digits after coercion, BigInt > 0 | `"0"` | reject `to_amount` |
| `p.payment_hash` | Exact requested hash | Different 32-byte hash | reject `payment_hash` |
| `p.evm_chain_id` | Numeric equality | 8453 → 1 | reject `chain_id` |
| `p.evm_contract_address` | Normalize optional `0x` and case, compare with v6 | Zero address | reject `contract` |
| `p.evm_timeout_block` | Integer strictly between 0 and 100,000,000 | Unix timestamp | reject `evm_timeout_block` |
| `refund_locktime` | Safe integer > now | now | reject `refund_locktime` |
| `valid_until` | Safe integer > now | now − 1 | reject `valid_until` |

The exception path returns `malformed_quote`. I also used a synthetic
version-1 send quote shaped like `U/solver-corridors-evm/src/wire/evmPayloads.ts:139-184`,
deleted each field separately, and reran the pure verifier. The 11 deletions
above failed with the same reasons. The following **passed**. A pass here
does not imply that a later covenant or wallet operation would succeed.

| Omitted field | What happens downstream |
|---|---|
| `v` | Send never checks the envelope version. |
| `solver_pubkey` | The builder decodes the supplied key. There is no comparison with an approved settlement key. |
| `p.receiver_pk_script` | The builder decodes it into a covenant leaf. |
| `p.lockup_address` | The local address comparison refuses a mismatch before funding. |
| `p.evm_refund_address` | First normalized by `evmKey` **after** funding. |
| `p.min_confirmations` | Copied into the note, unused by the send gate. |
| `p.min_age_seconds` | Same. |

No separate asset or decimals field exists on this wire format. The pair
and chain bind the token. Decimals are a local asset check. A one-unit
reduction from the test bid passed the shared verifier and failed
`quoteMatchesBid` with `worse_than_bid` (`test/arkade-open-rfq.test.mjs:113-130`).

## Findings (annotated)

### B1 · Three matured USDC locks still need recovery — blocker

**Claim** Neither client offers an independent refund path for its first
lock. The receive gap affects real funds.

**Proof** I queried Base PublicNode for v6 `Lockup` events from deployment
77,227,870 through 77,675,186 inclusive, in ranges of at most 45,000 blocks.
For each of six events I recomputed both keys from the six public fields
and read `swaps(bytes32)` for the v6 key at the ending block. For each
mature open USDC lock I repeated the read with the packed key and checked
the v6 key against a second endpoint. I then compared the results with
local notes offline.

```text
Lockup events                                     6
live v6 keys at or beyond timelock                3
USDC atomic units in those locks             600000
same locks present under packed v3 keys           0
independent latest read at mainnet.base.org       3 still open
receive notes matching events                     4 of 5
mature open locks matching receive notes          3 of 3
```

D1 `docs/arkade-swap.md:179-196,206` describes manual funding and five
earlier attempts. That history cannot establish today's outstanding balance.
The unmatched note's outcome is **unverified**. A note can precede a lock.

| First funder | Client path checked | What the pinned solver can do |
|---|---|---|
| Client sends sats | `send:102-114,177-204` only waits for and claims USDC on resume. The note omits the original receiver script, emulator key and delay ladder used at lines 165-168. | `U/solver-corridors-evm/src/send/evmOrchestrator.ts:623-638,1094-1125` refunds solver USDC and can push a courtesy Arkade refund for eligible refused rows. This needs the solver. |
| Client sends USDC | `receive:78-84,98-127` writes terms before lock, omits the lock transaction hash, mapping key, token and deployment from the note, and exits after 180 unsuccessful polls. No resume, refund or stale-lock sweep. | `U/solver-core/src/core/evmReceivePlan.ts:139-174` can refuse an expired quote, waits in `funding_arkade` and can refund solver sats. `U/solver-corridors-evm/src/receive/evmOrchestrator.ts:310-318` implements that refund. It does not recover client USDC. |

**Why** A timeout makes a refund eligible. It does not transfer funds. The
solver may stall or disappear, and a crash can leave only an incomplete note.

**Decision / where** Prioritize operator reconciliation of the three locks
before another swap. Add a read-only inventory and explicit, resumable
recovery in both clients. Persist the verified deployment, role, terms,
full covenant reconstruction inputs and transaction references. Reconcile
receipts and spends before retries. Test crash points, absent counterparty,
early refusal, successful mature refund, already claimed/refunded and swept
outputs. Include an Arkade exit drill without the solver. Actual recovery
and any change to live funds require separate authorization.

### B2 · The shared key helper is v3-only — major, blocking v6 recovery reuse

**Claim** Current Arkade lookups use the correct v6 key. The shared helper
cannot be reused for v6. The existing private recovery tool is a fixed v3
operation with no Arkade input mode.

**Proof** The vector above reproduces both deployed results.
`contracts/ERC20Swap.sol:12,222-230` and `src/evm-htlc.mjs:62-74` use packed
encoding. [Boltz v6 hashValues](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L498-L516)
hashes six full words. `U/solver-rails-evm/src/evm/erc20Swap.ts:83-110` does
likewise. Its installed function matched the v6 vector. There is no extra
domain parameter in that hash.

| Reader or writer | Verified behavior |
|---|---|
| `send:44-52,87-95`, `receive:105-110,137-141` | Each inlines standard ABI encoding. Installed equivalents are `nuri-swap.mjs:56-64,99-107` and `nuri-receive.mjs:114-119,146-150`. Both write `evmSwapKey` in the proof. Neither persists it in the recovery note. |
| `proofs/arkade-swap-d4352cb6a710.json:15-24` and D1 `proofs/arkade-receive-de675ba3f6c8.json:3-11` | Both persisted keys matched the v6 event-derived key and corresponding note terms. Neither matched packed encoding. `proofs/arkade-swap-45978f9d14ab.json:13-20` records the deployment and events without that key field. |
| `scripts/prove-swap.mjs:33-36,88-101,198-206,283,362-369,384` | Defaults to the v3 proof. An address-only override still uses packed encoding. Pointing it at v6 would persist the wrong note key and fail the post-lock check after a successful lock. The key in `proofs/swap-6534763c7ae1.json:8-36` matched the packed helper. |
| `swaps/recover.mjs:6,9-24` (local only) | Reads one fixed `swaps/swap-d8ab216bc5d6.json`. Both legacy notes matched v3 and recomputed packed keys. There is no argument parser. An extra filename would be ignored and the original operation could run. **Do not use it to inspect a note.** |
| `src/fill.mjs:192-239`, `test/evm-htlc.test.mjs:8-28` | The former handles receipts and nonces. The latter asserts the v3 vector. A source search found no other tracked caller of the shared key helper. |

All eight Arkade notes lacked the nested HTLC, taker key and EVM object
required by `swaps/recover.mjs:11,14-16`. Substituting one directly would fail
before the lookup. Even with the legacy schema, a real v6 key would trip
the explicit mismatch at line 17. Only an **internally consistent but
wrong packed key** for a v6 deployment could pass that check and reach the
false/skip branch at lines 19-24. This was static analysis, with no recovery
execution. `src/evm-htlc.mjs:87-110` encodes transaction arguments separately.
The five-argument refund does not itself take this mapping key.

**Why** The three false packed lookups in B1 demonstrate the consequence of
choosing the wrong version. There is no evidence this helper caused the
three outstanding locks.

**Decision / where** Keep v3 packed behavior. Select the key encoding in
`src/evm-htlc.mjs` by a verified deployment version (B4), use it in both
clients and recovery, and refuse unknown versions or conflicting notes.
Assert both exact vectors above, the existing v3 Forge vector unchanged,
each version's lock → read → refund, and rejection of the other version's
key **before** signing. Migrating old notes or replacing the local recovery
tool needs an owner decision. Never rewrite a live note to fit the tool.

### B3 · Installed identity selection can diverge from the saved claimant — blocker

**Claim** The runtime selects a signer independently of the note on resume.
The repository's fresh send also assumes a fixed address belongs to its key.

**Proof** `diff -q` against every installed entry point and `cmp` between
each pair of aliases produced the following results. Hashes are SHA-256
prefixes over source files only.

| Repository file | Installed under `/root/arkade-solver/` | Repo → installed | Result |
|---|---|---|---|
| `scripts/arkade-client.mjs` | `nuri-swap.mjs`, `arkade-client.mjs` | `54cd1a118c38` → `4e12ac4816cb` | Both differ, aliases identical |
| `scripts/arkade-receive.mjs` | `nuri-receive.mjs`, `arkade-receive.mjs` | `e9d6597e3333` → `bb6b3b9c28e4` | Both differ, aliases identical |
| `scripts/arkade-wallets.mjs` | `nuri-arkade.mjs`, `arkade-wallets.mjs` | `2a19812628ce` → same | Both identical |

There was no installed open driver. N4 `open:44-56` runs from the repo.
The three absolute `src/arkade-*.mjs` counterparts, `fill.mjs` and
`constants.mjs` in `/root/nuri-p2p` matched the reviewed sources.

`nuri-swap.mjs:37-46,72-77,114-120,128-129,150,189-198` and
`nuri-receive.mjs:20-34,87-89,148` add `--agent` / `NURI_AGENT`, defaulting
to Alice. They change wallet role, EVM key, argument parsing and proof
metadata. Send derives the fresh claim address and Nostr identity from the
selected agent. Receive saves the agent. Send saves key references, then
resumes with the current selection. The lookup uses the note's claimant,
while the five-argument [v6 claim](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L130-L135)
uses the transaction sender. Repo `send:29,59-65,102-108,130` instead pairs
a constant claim address with the maker key without checking equality.

**Why** A lock can exist for the saved address while a different signer
broadcasts the preimage in a reverting claim. No actual wrong-signer
broadcast was established.

**Decision / where** Reconcile and pin the entry points, check them at
installation, and retain a tested agent mapping. Before funding or resuming,
verify the selected wallet, refund script, EVM claimant, network, deployment
and hash of the saved preimage against the original terms. A cross-agent
resume test must stop before any broadcast.

### B4 · Deployment identity is assumed when funds move — blocker

**Claim** The scripts pin addresses and compare quote metadata, but never
verify the connected chain, deployed runtime, `version() == 6` or token
decimals before committing funds.

**Proof** `send:27-34,153-157,165-191` and `receive:15-23,44-55,86-109`
select USDC and v6 locally, load an ABI from `/tmp/v6proj/out/ERC20Swap.sol/ERC20Swap.json`
and configure a static 8453 provider. [Ethers staticNetwork](https://docs.ethers.org/v6/api/providers/jsonrpc/)
skips network validation. The receipt and mapping checks on receive follow
approval and lock. `send:92` writes a literal version. The Base cross-check
above was performed independently during this review.

**Why** Agreement between a quote and local constants does not establish
which code answers the selected RPC. A misleading lock read is especially
consequential when the next operation reveals the secret.

**Decision / where** Before either funding step, approval or recovery,
check the actual chain ID, expected address, runtime hash and version
against the deployment proof, plus USDC address, code and decimals. Pin
the ABI. Verify the local key vector against the deployment and require
independent corroboration of critical state before disclosure. Fail closed
on disagreement or unavailable evidence.

### B5 · A positive output is the only price floor — blocker

**Claim** The funding paths authenticate parts of the deal but accept any
positive payout. Some send terms are first validated after money moves.

**Proof** `send:125-131,151-168,177-196` asks the SDK for an exact-input
request and checks the ledger above. The client funds without an authorized
minimum USDC amount or a selected bid. Even `QUOTE_ONLY` exits before the
covenant comparison. Another invocation creates a fresh RFQ. The send
verifier accepts numeric token amounts (`test/arkade-quote.test.mjs:105-111`),
does no uint256 bound check, and converts sats with Number. A bad refund
address or oversized token amount can first fail ABI construction in
`send:44-50`, after `wallet.send`.

`receive:37-55,86-116` uses `SDK/advanced.js:378-439,463-483,504-574`.
The SDK constructs the token pair and sends the client's timeout, refund
address, payout address and key. Its reader checks v1, type, ID, pair, hash,
chain, contract shape, solver/lockup strings, refund script hex, claim address,
positive timestamps, confirmation/age types, exact canonical uint256 input
and positive safe-integer sats. The script additionally pins v6 and checks
Arkade refund time. It compares outputs with the solver's own proposed
amount. The receive quote has no timeout echo
(`U/solver-corridors-evm/src/wire/evmPayloads.ts:187-220`). The lock uses
the locally chosen height.

**Why** Correct asset and input checks still allow less output than the
client intended. The solver's configured price and limits do not establish
client authorization.

**Decision / where** In both clients require a locally authorized minimum
output in atomic units, enforce input limits and dust, and validate v1,
exact asset/direction, canonical units, key and address shapes and every
ABI argument before funds move. Test reduced output, invalid refund
address and out-of-range amounts with zero wallet calls.

### B6 · Expiry, refund order and time to claim are separate checks — blocker

**Claim** Neither client enforces the two refund windows together. Receive
does not check quote freshness, and both can reveal without a fresh safety
margin.

**Proof** `src/arkade-quote.mjs:23-29` accepts a height without a tip and
two independently future timestamps. `test/arkade-quote.test.mjs:113-124`
accepts one second remaining. `send:153-165,188-201` never refreshes timing
before funding or after waiting. `receive:30-39,48-55,91-124` checks only
the future Arkade refund deadline. An offline v1 receive fixture with
`valid_until = now - 1` and otherwise valid terms passed
`readEvmReceiveQuote`. `SDK/advanced.js:550-552` tests positivity.
`U/solver-core/src/core/evmReceivePlan.ts:139-156` can then refuse the late
lock. Neither client compares the two clocks.

| Leg | First lock and later refund | Required order using D1's 7,200 s margin |
|---|---|---|
| Send | Client Arkade | Latest plausible solver Base refund + 7,200 s ≤ client Arkade refund |
| Receive | Client USDC | Solver Arkade refund + 7,200 s ≤ earliest plausible client Base refund |

Use seconds from a fresh observation. Base time left is the block
difference times cadence. Use **0.25** for the latest and **0.2** for the
earliest under the configured bounds. Arkade time left is the absolute
refund timestamp minus now. With no elapsed blocks, receive's 100,000
blocks buy 20,000 seconds (5 h 33 m 20 s) at 0.2. The latest in-policy
Arkade refund is then 12,800 seconds away. Send must also leave enough
time at the **fast** cadence for the client's own claim.

The solver sizes send using the slower bound and receive using the faster
one. Its minimum claim window is 1,800 s and the receive horizon is 24 h
(`U/solver-rails-evm/src/evm/blockTime.ts:86-111`,
`U/solver-core/src/core/evmSend.ts:28-31,141-174`,
`U/solver-core/src/core/evmReceive.ts:94-133`). Its late receive funding
cutoff of 20 + 40 blocks is only **12 seconds** on Base
(`U/solver-core/src/core/evmReceivePlan.ts:50-63`). The 7,200 s margin
assumes cooperative Arkade service. Unilateral exit coverage is **unverified**.

The generic BTC/Base mapping in `src/settle-htlc.mjs:20-36,54-74,83-102,125-135`
requires maker time ≥ taker time + 4,800 s. Its proposed taker deadline
reserves at least another 1,200 s and floors to whole blocks. It expects
heights on both chains and returns `no_adapter_yet` from the parser. Neither
Arkade script calls it or `src/evm-htlc.mjs:38-60`'s claim window check.

**Why** A still-positive quote can put a claim within the competing refund
window or leave the solver too little time after disclosure. In v6 the
[refund opens at the timelock](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L435-L446)
and [claim checks a live lock](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/contracts/ERC20Swap.sol#L581-L600).
The deadline alone does not close the claim path.

**Decision / where** Validate bounded deadlines and minimum claim time from
fresh clocks before accepting and again before committing, including after
approval. Leave enough quote validity for observation, depth and age. Recheck
the actual lock and claim margin before any reveal or resume. After funding,
continue recovery even if the original price quote expires. Test boundary
equality, stale tips, reversed order, an expired quote and elapsed approval
time in both directions.

### B7 · The 151-confirmation change does not protect send disclosure — blocker

**Claim** Send releases the preimage on the first positive latest-state
read. The configured depth and age govern the solver.

**Proof** `send:49-72,102-108,184-201` stores both minima but never reads
them back. RPC errors become “no lock”. `docs/arkade-swap.md:30-33` promises
depth and age. From the public locks in B1 and the two send proof claim
blocks (`proofs/arkade-swap-45978f9d14ab.json:18-19` and
`proofs/arkade-swap-d4352cb6a710.json:21-24`), inclusive depths at claim
were **55 and 22**. These historical swaps predate D1.

`U/solver-rails-evm/src/evm/lockDepth.ts:66-88` checks present state and
state at `tip - confirmations + 1`, then subtracts the probe timestamp from
the observer's time. At 0.2 s, 151 confirmations span **150 intervals =
30.0 s**, while 3 span **0.4 s**. The probe advances with the tip, so
waiting longer may never satisfy the age test at a depth of 3. The 151 setting
aligns nominal depth with 30 s. Timing jitter, clock error or a failed
historical read can still delay it. D1's recorded 33 s is consistent
with the gate (`proofs/arkade-receive-de675ba3f6c8.json:50-56`,
`U/solver-corridors-evm/src/receive/evmOrchestrator.ts:222-243`).

`solver/base.example.json:19-27,48-63` on the PR base has 3 confirmations
and send only. D1 lines 19-29 and 48-72 set 151 and enable both directions.
A local comparison of both private configs against D1 passed the chain,
deployment, confirmation, age, cadence, margin, validity, USDC address and
decimals, both corridors and RFQ versions. The RPC, gas limit and relay
shape differ. Effective in-memory policy is **unverified**.

**Why** A single stale or wrong response, a reorganization or failed claim
can expose the preimage without an irrevocable payout. The signed claim
already contains it when submitted.

**Decision / where** Enforce independent local minimum depth **and** age,
current presence, exact terms, claim time and signer before send disclosure.
Treat missing history as unproven. Test immediately below and at the policy
boundaries with clock skew, disappearing locks and a failed read. Carry the
D1 configuration forward with the corresponding test.

### B8 · Claim submission and errors can expose the secret before success — major

**Claim** The RFQs keep the preimage out of the request. Submission exposes
it to the respective provider, and an uncaught EVM error can include the
signed transaction in logs.

**Proof** `send:116-150,177-186` and `receive:18,30-42,78-84` generate
independent 32-byte preimages and RFQ IDs with Web Crypto, and send SHA-256
hashes. `SDK/advanced.js:398-439` builds the two payloads. Normal proof
writers omit the preimage (`send:87-98`, `receive:137-142`). I found no
secret argument in the reviewed CLI paths. They accept amounts, a note
path, agent, wallet command, role or destination. Both server argument
vectors matched a binary/flags-only allowlist. A targeted count for these
entry points or a preimage flag in the available root Bash history was
zero. Past invocations, other shells, process captures and retained logs
remain **unverified**.

| Observer | Visible data and boundary |
|---|---|
| HTTP solver | Plain request, amounts, addresses, public keys and hash. Default loopback, configurable URL (`send:30,146-150`, `receive:17,37-42`). No client check authenticates an arbitrary HTTP origin. |
| Directed relay | Kind 24859, stable wallet-derived author, recipient and timing. NIP-44 seals the payload. `src/arkade-rfq-nostr.mjs:18-48,62-95` checks the signing key, expected author, first recipient, signature, decryption, ID and reply type. `send:134-140` checks the BIP86 identity against the wallet (`U/solver-transport/src/relay/nostr.ts:49-61`). |
| Open relay and proof reader | N4 `open:20-25,59-64,95-104,141-155` uses a fresh key. Pair, amount, side, open ID and deadline are public. The proof republishes decrypted bid terms and cards. There is no swap secret in the open request. |
| EVM RPC | Both default to public Base PublicNode. A custom `BASE_RPC` still leaves receipt polling and receive nonce reads on public defaults (`src/constants.mjs:35-40`, `src/fill.mjs:192-239`). RPCs see addresses, calls and transaction hashes. The submitting endpoint sees the signed transaction, including send claim calldata. Local signing keeps the EVM private key out of normal RPC requests. |
| Arkade operator, indexer and emulator | `wallets:16-24`, `send:125`, `receive:29,114-125` use hosted services. The client trusts server and emulator identity information. The indexer sees queried scripts. The operator receives the preimage-bearing claim through `U/solver-arkade/src/arkade/wallet.ts:723-727,775-792`. |

`send:59-70,106-108,201` has no redaction around submission. Ethers 6.17.0
`lib.esm/providers/abstract-signer.js:194-199` signs locally, and
`provider-jsonrpc.js:614-615,714-745` can attach signed bytes to errors.
An offline `getRpcError` check with a dummy marker and an insufficient-funds
response returned **marker in transaction = true, marker in message = true**.
No real error or secret was used. Full endpoint strings also reach logs or
proofs (`send:140,147`, N4 `open:78,144`).

**Why** A failed submission may already have disclosed the secret. Operators
also cannot assume a private RPC override makes all reads private.

**Decision / where** Complete B3–B7 before handing over a claim. Use
allowlisted error fields, redact URLs and signed payloads, and keep a
durable pending-claim record for reconciliation. Document which providers
see which requests and make public fallback an explicit choice. Verify
with dummy secrets on failing paths.

### B9 · Wallet and recovery writes can lose or duplicate secrets — major

**Claim** Current permissions protect the observed files. The write and
setup paths do not preserve those guarantees reliably.

**Proof** `stat` found `/root/nuri-p2p/swaps` at 0700 and `keys.json`,
`arkade.json`, `solver-alice.config.json`, `solver-bob.config.json`, all
eight Arkade notes and three residual send `.json.tmp` files at 0600,
root-owned. Both configs parsed and had the expected credential field
types. `git check-ignore -v` matched `.gitignore:7`. `git ls-files -- swaps/`
and a reachable-history path check returned zero entries. The role SQLite
files were 0644 inside the 0700 directory. Their contents are **unverified**.

- `wallets:8-19,27-35` creates a missing role from 128 bits of mnemonic
  entropy, including during ordinary reads. Every open rewrites the entire
  store in place. The parent directory uses default permissions. A custom
  `NURI_ARKADE_FILE` can place that store outside the ignored tree.
- `send:36-41` writes plaintext twice and leaves the temp copy. Both it and
  `receive:81-84,126-127` overwrite the final note in place. Passing a mode
  on creation does not repair existing files. The source entry points read
  EVM keys locally and the Arkade notes save key references or addresses.
  The separate legacy `scripts/prove-swap.mjs:260-284` copies four raw
  signing keys into its private note and logs an already disclosed
  preimage at line 485.
- `docs/arkade-swap.md:56-61` directs operators to populate a file inside
  the upstream Git checkout. `git -C /root/arkade-solver status --short --
  base.config.json` returned `?? base.config.json`. Its mode was 0600.
  Its contents and use by any daemon are **unverified**. This path has
  no protection from nuri's ignore rules.

**Why** An interrupted rewrite, concurrent role creation or a mistaken
path can lose the identity needed for recovery. Extra copies and unignored
setup files increase the chance of accidental disclosure. No leak was proven.

**Decision / where** Separate explicit wallet initialization from opening,
refuse missing roles, validate owner and modes, serialize updates and
atomically replace private files in a private directory. Keep secrets
outside tracked trees. Retain the only recovery copy until settlement is
proven and backups verified. Decide legacy key migration separately.

### B10 · The proof writers can misclassify incomplete settlement — major

**Claim** A polling timeout or disappearance can be reported as a successful
second-leg claim.

**Proof** `receive:112-145` filters individual outputs equal to the quote,
accepts any nonempty result, submits the claim, then writes a success proof
and exits zero even if all 120 EVM polls still show a lock. A cleared flag
alone cannot distinguish claim from refund (v6 lines 589-600 and 611-618).
`send:75-98` treats one empty spendable set as a solver claim.
`U/solver-arkade/src/arkade/wallet.ts:471-522` distinguishes spendable and
swept-but-unspent outputs. Its claim helper spends the supplied inputs
and returns a transaction ID (lines 730-792). D1's separate evidence
records a solver claim and explicitly leaves final Arkade settlement
unverified (`proofs/arkade-receive-de675ba3f6c8.json:40-56,76-78`).

**Why** An operator can stop monitoring too early. Split or repeated
same-value outputs also defeat the assumption of one exact payout.

**Decision / where** Verify aggregate eligible inputs and the actual payout.
Track the original outpoints and distinguish a claim, refund, sweep and
unknown status. Require a matching successful receipt and event on Base,
and verified spending evidence on Arkade. Persist a pending result on
timeout. Never retire recovery material from an empty read.

### B11 · Open RFQ preview and directed close do not compose yet — major

**Claim** The preview is read-only. Its proof is insufficient for solver
selection, and the close helper's directed amount fails the pinned schema.

**Proof** N4 `open:30-33,79-88,106-155` checks event signature, recipient,
open-event reference, decryption, terms, expiry and the SDK parse, but
labels cards unverified. It trusts SDK ranking and emits camelCase fields.
`SDK/chunk-4NHYDKQ4.js:172-195,473-519` requires a card object without
checking its signature or discovery-key equality. Compare
`arkade-os/intent-solver@59e87dc:docs/rfq-protocol.md:585-586,754-765,802-810`.

`src/arkade-open-rfq.mjs:41-52,68-102,107-142` expects the wire bid,
checks the card key only if supplied, tests token inclusion within a pair
and checks bid expiry at selection. It requires a different RFQ ID.
`quoteMatchesBid` reruns the shared verifier, compares input as Number and
output as BigInt, and relies on the transport for signer continuity.
An isolated change of `quote.solver_pubkey` still passed. The protocol
says the settlement key **should** equal the signer. Any different binding
needs explicit verification. The signer check in directed Nostr is real.
Neither funding script calls the two open helpers.

The fixture at `test/arkade-open-rfq.test.mjs:18-42,65-80` asserts a string.
I passed the equivalent synthetic request to the installed schema offline.

```text
selectAndClose(...).request     typeof amount = string   safeParse = false   path = amount
SDK evmSendRequest(...)         typeof amount = number   safeParse = true
```

See `SDK/advanced.js:398-414`,
`U/solver-corridors-evm/src/wire/evmPayloads.ts:67-87` and
`U/solver-corridors-evm/src/corridors/evmRfq.ts:31-40`. The latter returns
`unsupported_payload` on parse failure.

**Why** Passing the pure fixture and collecting a stub bid do not prove a
usable close or establish the selected solver's settlement identity.

**Decision / where** Keep previews unfunded. Before enabling close, verify
the signed card, network, exact market, direction, transport and signer.
Carry the original request and verified signer through selection. Convert
only safe sats to the pinned numeric format. Test a real schema round trip,
changed signer, missing card, worse price and a fresh clock on quote arrival.

### B12 · The address comparison shares the solver's covenant code — major

**Claim** The client reconstructs each destination locally. Agreement
does not independently validate the spending conditions or recovery path.

**Proof** `send:13-17,117-130,165-174` supplies its hash, refund key,
destination script, delays, server and emulator. The provider key and
receiver script come from the quote. The client and solver use the same
builder (`U/solver-arkade/src/arkade/quoteLockup.ts:38-59` and
`U/solver-corridors-evm/src/send/evmOrchestrator.ts:865-879`).
`receive:25-33,57-76` sets its own receiver and payout, using the solver's
refund key and script. Compare
`U/solver-corridors-evm/src/receive/evmOrchestrator.ts:433-452`.

Both ultimately rely on the same payment-hash conversion, delay encoding
and SDK VHTLC script (`U/solver-core/src/core/preimage.ts:30-35`,
`U/solver-arkade/src/arkade/covenant.ts:301-362,397-425`).
`U/solver-arkade/src/arkade/wallet.ts:286-305,350-398` passes the mnemonic
to the local identity implementation, checks the operator's reported
Bitcoin network and derives delays from operator information.
Lines 775-782 request server signature verification. Neither client uses
a solver status string as its settlement proof. Both still depend on the
indexer and SDK for the evidence discussed in B10.

**Why** Correct agreement catches a changed destination. A shared error
in a refund leaf, delay, role or signing rule can survive both derivations.

**Decision / where** Before expanding use, independently review fixed
vectors for both directions, including each leaf, destination, delay,
server/emulator binding, hash conversion, amount and spend result. Pin
the reviewed code and service identities and test key rotation. An
independent implementation or additional dependency is a separate
decision. No upstream defect is inferred from shared code alone.

## Must-haves

1. **Recoverability (B1–B3).** Reconcile pending locks with the operator,
   preserve the evidence, and prove v3 and v6 recovery separately. Require
   the original signer and a reproducible installation.
2. **Before funding or revealing (B4–B7).** Authenticate the deployment,
   enforce an authorized price and timing policy, and require verified
   lock depth, age and enough remaining claim time.
3. **Before unattended operation (B8–B10, B12).** Protect the identity and
   notes across failures, limit disclosure, verify covenant semantics and
   require evidence of both outcomes.
4. **Before any open bid can fund (B11).** Verify selection, signed card
   and settlement identity, and prove interoperability with the pinned schema.

## Parked

| ID | Claim and proof | Why and decision |
|---|---|---|
| P1 · minor | `src/arkade-quote.mjs:15` reports a wrong message type as `rfq_id` (`test/arkade-quote.test.mjs:83-87`). | Both are rejected. Split diagnostics when updating the verifier tests. |
| P2 · minor | `src/settle-htlc.mjs:23-28` still calls the measured 0.2 s cadence “250 ms” and Flashblocks. [Base retired Flashblocks](https://docs.base.org/upgrades/denim/migrate-from-flashblocks). | The numeric constant is correct. Refresh the comment with the timing tests. |
| P3 · minor | `src/arkade-quote.mjs:23-25` rejects heights from 100,000,000 while `src/evm-htlc.mjs:32-35` caps at 500,000,000. | Send fails closed. Replace the fixed ceiling with chain-relative bounds in B6 before quoted heights reach that limit. |

## Verdict

**Hold further mainnet funding.** Three mature USDC locks were still live
at the snapshot. Their recovery is the immediate priority. The current
Arkade paths derive the right v6 keys, but neither a successful live swap
nor the v3 test suite proves recovery. The review made no operational
changes. Final payment, refund and exit outcomes remain unverified.
