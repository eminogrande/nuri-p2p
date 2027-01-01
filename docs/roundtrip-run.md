# Arkade BTC ↔ Base USDC runbook

For signed bids, [ranking and eligibility](open-rfq.md#what-the-clients-check)
and the two-agent `--open` test, see [open requests](open-rfq.md).
For a fresh solver, follow [Carol's setup](stranger-guide.md#join-as-a-new-solver-on-an-existing-host)
and the [third solver drill](#third-solver-drill).
Both flows require an explicit [receive policy](arkade-swap.md#client-checks-and-limits).

## Mainnet evidence

On 2026-12-31 Alice and Bob completed [five unattended swaps](https://github.com/eminogrande/nuri-p2p/pull/17)
with the current clients and driver over loopback HTTP. Each acted as client and solver
in both directions. The first cycle below ran once, followed by another Alice send.
All five v6 locks cleared by claim. A separate HTTP 422 `exposure_cap` refusal stopped
before spending. No lock was stranded during the five rounds.

The [later direct round 8](../proofs/roundtrip-8-alice.json) left 164,337 USDC
units locked. Its [refund](https://basescan.org/tx/0xd36e18a41ec375292b1cba74e7109c9c1ac69e6662076d2efc49ce539fe195e4)
cleared the Base lock at block 77,851,891. Its old `funding_arkade` row still
counted 335 sats on Bob’s solver during the [concurrent runs](open-rfq.md#sizing-a-busy-solver).
Check both the contract and the solver before planning a new round.

The three older locks open at the [Audit B snapshot](reviews/audit-arkade-scripts.md)
were each refunded for 200,000 units on Base. The successful v6 refunds were at blocks
[77,735,516](https://basescan.org/tx/0xda70240a6cd0ff57090b2135850c127a0b77a463c2623b63b965ad4c0b74b925),
[77,735,631](https://basescan.org/tx/0x46831bd04219a71d88942523721f631b49d988dd0f25d8e19f1bfcc182bdb28d)
and [77,735,654](https://basescan.org/tx/0x75ece2801cb892135d80ae4196fab28f00b7843e2d06df2a64e2de2b21f772d2).
Immediately after the last refund the contract held zero USDC and Alice held 602,795
units (0.602795 USDC). These recoveries demonstrate the Base refund path. The clients
still need an operator for refunds.

Keep live tests small and private. [Two sends over a public relay](open-rfq.md#two-requests-at-once)
used pinned peers. Independent matching, operation at scale, Arkade refunds and
Bitcoin finality on the Arkade leg remain unverified.

## Third solver drill

Use the [Carol setup](stranger-guide.md#join-as-a-new-solver-on-an-existing-host)
through the HTTP health check first. These steps are for the existing private
Alice and Bob host. A friend only needs to provide public receiving addresses.
Keep the original files in place. Use a clean operator terminal with the
paths from the setup. Keep it open for the commands below. Check the original
wiring and balances before moving any funds. Require the modules imported
by the installed clients to match the tested checkout.

```bash
cd "$NURI"
for file in arkade-safety arkade-quote arkade-rfq-nostr fill
do
  cmp "src/$file.mjs" "/root/nuri-p2p/src/$file.mjs"
done
echo 'Requester safety, quote, Nostr and transaction modules match'
ROUNDS=0 node scripts/arkade-float-plan.mjs
```

<details>
<summary>Host operator only · one-time, real dust transfers</summary>

This example uses Alice's Arkade wallet and Bob's Base wallet. Confirm their
addresses, coin selection, spendable change, gas and remaining balances first.
With Carol's HTTP service stopped, check the two addresses against the fresh
wallet output. Never substitute a public example address. On any failure
stop, check receipts and balances and reconcile before doing anything else.

```bash
read -r -p 'Verified Carol Base address: ' CAROL_BASE
read -r -p 'Verified Carol Arkade address: ' CAROL_ARK
export CAROL_BASE CAROL_ARK
cd "$NURI"
node --input-type=module <<'JS'
import { JsonRpcProvider } from 'ethers'
import { readFileSync } from 'node:fs'
const cfg = JSON.parse(readFileSync('/root/nuri-p2p/swaps/solver-bob.config.json'))
try {
  const rpc = new JsonRpcProvider(cfg.rails.evm.base.rpcUrl, 8453)
  console.log('Base gas policy', await rpc.getFeeData())
} catch { process.exitCode = 1 }
JS
```

**Sends 0.000060 ETH and 175,000 USDC units on Base.** This is a one-time
bootstrap for empty wallets. Check the fee data first.

```bash
cd "$NURI"
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import { JsonRpcProvider, Wallet, Contract, parseEther } from 'ethers'
import { USDC, readNonce } from './src/arkade-safety.mjs'
const read = path => JSON.parse(readFileSync(path))
const { rpcUrl } = read('/root/nuri-p2p/swaps/solver-bob.config.json').rails.evm.base
const rpc = new JsonRpcProvider(rpcUrl, 8453, { batchMaxCount: 1, cacheTimeout: -1 })
try {
  const bob = new Wallet(read('/root/nuri-p2p/swaps/keys.json').TAKER_EVM_KEY, rpc)
  const to = process.env.CAROL_BASE
  if (bob.address !== read('scripts/arkade-agents.json').agents.bob.evmAddress ||
      to !== new Wallet(read(process.env.SOLVER_CONFIG).rails.evm.base.privateKey).address ||
      await rpc.send('eth_chainId', []) !== '0x2105' || await rpc.getCode(to) !== '0x') throw Error()
  const token = new Contract(USDC, ['function transfer(address,uint256) returns (bool)',
    'function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)'], bob)
  const gas = parseEther('0.00006')
  const units = 175000n
  if (await token.decimals() !== 6n || await rpc.getBalance(to) || await token.balanceOf(to) ||
      await rpc.getBalance(bob.address) < 2n * gas || await token.balanceOf(bob.address) < 2n * units ||
      !await token.transfer.staticCall(to, units)) throw Error()
  for (const [label, tx] of [['ETH gas', { to, value: gas }], ['USDC inventory', await token.transfer.populateTransaction(to, units)]]) {
    const nonce = await readNonce(rpc, bob.address, 'pending')
    if (nonce !== await readNonce(rpc, bob.address, 'latest')) throw Error()
    const gasLimit = (await bob.estimateGas(tx)) * 12n / 10n
    const { maxFeePerGas, maxPriorityFeePerGas } = await rpc.getFeeData()
    if (gasLimit > 100000n || !maxFeePerGas || maxFeePerGas > 200000000n) throw Error()
    const sent = await bob.sendTransaction({ ...tx, nonce, chainId: 8453, gasLimit, maxFeePerGas, maxPriorityFeePerGas })
    console.log(label, sent.hash)
    const receipt = await sent.wait(1, 60000)
    if (receipt.status !== 1) throw Error()
    console.log('confirmed', receipt.blockNumber, 'execution fee wei', String(receipt.fee))
  }
  if (await rpc.getBalance(to) !== gas || await token.balanceOf(to) !== units) throw Error()
  console.log('Verified', to, String(gas), 'wei and', String(units), 'USDC units')
} catch { console.error('Stop and reconcile transfers privately before any retry'); process.exitCode = 1 }
JS
```

**Sends 700 sats on Arkade.** Use the Arkade address from the balance check.
Keep the transaction IDs, then repeat Carol's balance check and confirm all
three amounts before starting the relay.

```bash
cd "$ARKADE_SOLVER_DIR"
node --experimental-eventsource nuri-arkade.mjs send client "${CAROL_ARK:?verify the Arkade address first}" 700 2>&1 |
  grep -E '^client (balance|address|boarding) |^sent [0-9]+ sats to ark1[a-z0-9]+ -> [a-f0-9]{64}$|^Esplora websocket unavailable'
```

Require the `sent` line and a matching new balance. An interruption or a
missing line can still mean the payment went through.

</details>

After [publishing and starting Carol](stranger-guide.md#fund-the-solver-and-publish-its-card)
add her config path and public address to **local** wiring for the evidence
driver. It uses existing requester keys and notes at `/root/nuri-p2p/swaps`,
the fresh solver build and Carol's own storage. This command assumes the
two original addresses in the checked-in wiring. Keep all three daemons'
databases separate. The driver requires a distinct explicit `solver` in
a group of three, pins its discovery key and checks its own solver row.
The two-agent default is unchanged.

```bash
cd "$NURI"
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { Wallet } from 'ethers'
const wiring = JSON.parse(readFileSync('scripts/arkade-agents.json'))
const cfg = JSON.parse(readFileSync(process.env.SOLVER_CONFIG))
wiring.solverDir = process.env.ARKADE_SOLVER_DIR
wiring.agents.carol = {
  arkadeIdentity: 'carol',
  evmAddress: new Wallet(cfg.rails.evm.base.privateKey).address,
  solverStorage: cfg.storage.dir,
  solverUrl: 'http://127.0.0.1:8897',
  solverConfig: process.env.SOLVER_CONFIG,
}
writeFileSync('swaps/peers.json', JSON.stringify(wiring, null, 2), { flag: 'wx', mode: 0o600 })
console.log('Round peers', Object.keys(wiring.agents))
JS
```

Use one step at a time. `ROUNDS` is the **last step number**. The preflight
must show Carol as solver and no failure. Inspect actual balances and
outstanding exposure before each live invocation. Rerunning opens a new
auction. Stop on any refusal or incomplete evidence. Never retry a funded
step or attempt a refund automatically.

```bash
cd "$NURI"
export NOSTR_RELAY=ws://127.0.0.1:7777
export AGENTS_FILE="$NURI/swaps/peers.json"
export PLAN_JSON='[{"dir":"send","client":"alice","solver":"carol"},{"dir":"receive","client":"bob","solver":"carol"}]'
unset SOLVER_CONFIG QUOTE_ONLY SOLVER_NOSTR_PUBKEY
START_ROUND=1 ROUNDS=1 DRY_RUN=1 node scripts/arkade-roundtrip.mjs --open
```

**Live Alice send** after a clean preflight in that terminal.

```bash
START_ROUND=1 ROUNDS=1 node scripts/arkade-roundtrip.mjs --open --fund
```

Require both legs claimed and a cleared lock. Only continue if Bob accepts
Arkade spendability and age without independent Bitcoin depth.

```bash
export NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1
START_ROUND=2 ROUNDS=2 DRY_RUN=1 node scripts/arkade-roundtrip.mjs --open
```

**Live Bob receive** after a clean second preflight in that terminal.

```bash
START_ROUND=2 ROUNDS=2 node scripts/arkade-roundtrip.mjs --open --fund
```

Check the [open proof requirements](open-rfq.md#two-agent-evidence) for
both steps. Stop the bidder and private relay with Ctrl-C after all swaps
are reconciled. Use a fresh terminal with the original Carol variables for
the final balance check. The HTTP rounds below use **two** agents only.

## Verify competition on the private relay

Use the three-agent wiring above. Run Bob and Carol in [answer mode](open-rfq.md#answer-and-advertise)
on the same loopback relay. Reconcile existing swaps first. Keep one process
per solver wallet. Choose different corridor fees and an input both can cover.
For [Alice's competition round](open-rfq.md#two-competing-solvers-on-mainnet),
Bob used 50 basis points in memory and Carol used zero. Use `feeBps` on
receive. The pin [omits a receive market with a flat BTC fee](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/registryCard.ts#L565-L579)
because the card expresses flat fees in input units.

1. Run `DRY_RUN=1` with the same input once per possible solver. Require both
   float projections to pass. The round-trip driver pins its configured peer,
   so use it for **preflight only** when comparing two eligible signers.
2. With `SOLVER_NOSTR_PUBKEY` unset, use the [standalone open client](open-rfq.md#request-and-select)
   and an explicit floor. A preview is a separate auction. Only `--open --fund`
   can settle the new auction. Record both bid IDs, outputs, checks and expiry
   for that single open ID. Verify only the winner received a directed request.
3. Check both solvers' EVM swap tables before the request, during bidding
   and after bid expiry. Match the open ID, directed RFQ ID and payment hash.
   Expect no new row at the loser and a claimed row at the winner. Check for
   any change in the loser's committed sats and balances.
4. Verify the approval if needed, both Arkade transaction IDs, Base receipts,
   and v6 events for the payment hash. On receive, Alice fixes the amount,
   timeout, token and refund account. Use v6 `hashValues` with each possible
   claim account and read `swaps(key)` for both. The losing key is hypothetical.
   Verify only the winning key was locked and that it cleared by claim.
   Stop on any live or unreadable lock. Never infer a refund from a timeout.

To recheck the [recorded round](../proofs/roundtrip-open-1798758934679-1-alice.json)
with an archive-capable Base RPC, run these read-only calls. At block
77,842,845 expect `true` for Carol and `false` for Bob. At 77,843,248
expect `false` for both. The claim receipt and event identify how the
winning lock cleared.

```bash
v6=0x12FF779f2DA1E4266E1CA024cBee3A230Cdae43B
carol=0xab97a0d4d4957b8e1abf8c740fceefe91560311a903aebd1a40f4daa53b4df8f
bob=0xfbf9bbad71beee5beeaddfe5d334487c14d3485f20687628415acb4226a599bf
for block in 77842845 77843248
do
  for key in "$carol" "$bob"
  do
    cast call --rpc-url "$BASE_RPC" --block "$block" "$v6" 'swaps(bytes32)(bool)' "$key"
  done
done
```

## Install and verify

The [driver](../scripts/arkade-roundtrip.mjs) needs **both** agents on the same host.
It reads two local wallet databases per agent, solver records and private notes. For two
friends on separate machines use the [one-side guide](stranger-guide.md) instead.

1. Follow [installation](stranger-guide.md#install-both-checkouts) with Node 22 and build the
   pinned solver. For a fresh rehearsal [initialize both roles](stranger-guide.md#create-your-wallets-and-config).
   For an existing installation preserve all keys, notes, configs and databases. Use local
   wiring with the actual addresses and storage paths. Never put secrets in tracked files.
2. Install and compare the copies on every revision. Stop unless the exact pin matches
   and the ABI and all three file comparisons print `OK`.

```bash
cd /root/nuri-p2p
git rev-parse HEAD
git -C /root/arkade-solver rev-parse HEAD
# Expected solver commit 59e87dc080f0d9209e68dc65925e2411ed829353
sha256sum -c src/abi/erc20swap-v6.sha256
cp scripts/arkade-wallets.mjs /root/arkade-solver/nuri-arkade.mjs
cp scripts/arkade-client.mjs /root/arkade-solver/nuri-swap.mjs
cp scripts/arkade-receive.mjs /root/arkade-solver/nuri-receive.mjs
sha256sum scripts/arkade-wallets.mjs scripts/arkade-client.mjs scripts/arkade-receive.mjs |
  sed -e 's|scripts/arkade-wallets|/root/arkade-solver/nuri-arkade|' \
      -e 's|scripts/arkade-client|/root/arkade-solver/nuri-swap|' \
      -e 's|scripts/arkade-receive|/root/arkade-solver/nuri-receive|' |
  sha256sum -c -
```

## Check the float

Float means the assets each party can actually spend. Use the private wiring from the
guide in every terminal. Start in a clean shell. These commands do not start a daemon.

```bash
cd /root/nuri-p2p
umask 077
export AGENTS_FILE="$PWD/swaps/agents.json"
unset PLAN_JSON PLAN START_ROUND RECEIVE_UNITS NOSTR_RELAY SOLVER_CONFIG_JSON
node scripts/arkade-side.mjs doctor --agent alice
node scripts/arkade-side.mjs doctor --agent bob
ROUNDS=1 timeout 30s node scripts/arkade-float-plan.mjs
```

- Require matching private config keys, the correct public addresses and distinct
  identities. Doctor reads Base via the selected config. It checks the send file's
  existence and local daemon balances. It does not check the listener or prove sync.
- The [planner](../scripts/arkade-float-plan.mjs) reads PublicNode's Base RPC
  and Coinbase. Its first pass reports `rounds the float supports with no top-up` and
  the first `STOPPED:` reason. Its top-up simulation can loop indefinitely on missing
  send sats or unusable change. Exit 124 means the time limit fired. Treat the run as blocked.
  The simulation never deposits anything. Treat top-up estimates as provisional.
- For each agent compare `swaps/arkade-<role>.sqlite` and
  `swaps/solver-data-<agent>/ark.sqlite`. They track the same wallet. **Never add
  the views.** A missing view, an unsynced claim or an already spent coin makes the
  projection unreliable. Check the actual spender's spendable outputs and expiry.
  The model requires change of zero or at least 330 sats.
- Each example caps exposure at 1,000 sats per solver. Three open 330-sat quotes leave
  10 sats. Unused quotes can count for roughly 15 minutes. A 422 `exposure_cap` appears
  as `FAILED: invalid quote response` before spending. [Check capacity](stranger-guide.md#when-the-solver-is-at-capacity)
  and wait for expiry or raise the private test host's cap after reviewing the risk.
  Reconcile stuck swaps first. Capacity does not reserve usable coins.

### Who pays each round

| Round | Client action | Solver | Funds Arkade BTC | Locks Base USDC |
|---|---|---|---|---|
| 1 | Alice sends BTC | Bob | Alice | Bob |
| 2 | Bob sends USDC to receive BTC | Alice | Alice | Bob |
| 3 | Bob sends BTC | Alice | Bob | Alice |
| 4 | Alice sends USDC to receive BTC | Bob | Bob | Alice |

The four rounds repeat. In the first two, Alice pays BTC and Bob pays USDC both times.
Completing a cycle offsets principal only if amounts match. Price changes,
rounding, gas and coin selection can change the ending balances. Recalculate before each round.

With the example fees at zero, let `u = BTC/USD spot ÷ 100` millionths of USDC per sat.
The planner estimates a send of `SEND_SATS` (default 330) at `floor(SEND_SATS × u)` units
and sizes receive at `ceil(SEND_SATS × u)` units. The solver quotes at its own feed reading.
The examples set 330–500 sats and 10,000–300,000 units. The planner uses historical gas
estimates. The driver uses the latest Base fee and requires a 2% send-side USDC cushion
(`USDC_MARGIN_BPS=200`). Both agents need ETH. This command projects ten rounds.

```bash
ROUNDS=10 timeout 30s node scripts/arkade-float-plan.mjs
```

## Dry run

Use the same terminal. Save any earlier evidence privately first. The driver reuses
filenames, including on failure. Start with one round, then try the cycle if it passes.

```bash
DRY_RUN=1 START_ROUND=1 ROUNDS=1 node scripts/arkade-roundtrip.mjs
```

```bash
NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 DRY_RUN=1 START_ROUND=1 ROUNDS=4 node scripts/arkade-roundtrip.mjs
```

Require one `(dry run)` line per requested round, `"firstFailure": null` in the summary
and a `dry-run` record with `wouldRun` for each step in `swaps/roundtrip-dry-run.json`.
`completedRounds` stays zero. A `float:` refusal on empty wallets is expected. Failed
dry runs can also write or overwrite `proofs/roundtrip-<n>-<client>.json`.
A dry run makes no RFQ, spawns no client and checks neither the daemons nor actual quote terms.

**Limits of the direct HTTP driver**

- At round N the driver replays rounds 1 through N from the **current** snapshot.
  After live rounds this can count past transfers twice. Recheck the next round against
  actual balances independently. `RECEIVE_UNITS` changes the client input without changing
  the amount used by the projection. Leave it unset for this procedure.
- Older records can report `0[object Object]` for coin totals. The driver now sums
  their numeric values. Its 500 ms note poll can still lose a race with Base
  funding. **It cannot prevent a stranded lock.**
- The driver derives the client's minimum from its own estimate with 1% tolerance
  (`NURI_MIN_TOLERANCE_BPS=100`). It overrides `NURI_MIN_USDC_UNITS` on send and
  `NURI_MIN_SATS` on receive. It never sets a receive waiver. The four-round dry
  run above models an operator explicitly accepting preconfirmed payouts.

## Run one live round at a time

**These steps can spend real funds.** Require reconciled prior swaps, verified inventory,
a tested recovery plan and an operator watching both sides. Ensure the two configs match
the [reviewed policy](arkade-swap.md#client-checks-and-limits) including chain 8453,
151 confirmations, 30 seconds minimum age, 900 seconds quote validity, direct claims
and a 7,200-second solver margin. Verify the effective configuration of each daemon.

Start Bob and Alice in **separate terminals**, once each. The watcher can act on old
rows. Never run two instances over one wallet or database.

```bash
cd /root/nuri-p2p
AGENTS_FILE="$PWD/swaps/agents.json" node scripts/arkade-side.mjs solver --agent bob
```

```bash
cd /root/nuri-p2p
AGENTS_FILE="$PWD/swaps/agents.json" node scripts/arkade-side.mjs solver --agent alice
```

In the driver terminal, check both listeners. Require `ok: true` and `network: 'bitcoin'`
twice. Repeat doctor and the float checks after sync.

```bash
cd /root/nuri-p2p
umask 077
export AGENTS_FILE="$PWD/swaps/agents.json"
unset PLAN_JSON NOSTR_RELAY QUOTE_ONLY SOLVER_CONFIG_JSON RECEIVE_UNITS
node --input-type=module -e 'for (const port of [8898, 8899]) console.log(port, await (await fetch("http://127.0.0.1:" + port + "/healthz")).json())'
```

For identical margin policies select one private file for the clients. The driver
itself reads Alice's RPC, while the child clients inherit `BASE_RPC`. They also use
public RPCs for receipts and some nonce checks. The margin file supplies the local
policy only. An explicit `NURI_ORDER_MARGIN_SECONDS` takes precedence and is never
reduced. With no override, these examples derive minimum gaps of 7,192 seconds on
send and 7,199 on receive under the [documented clock bounds](arkade-swap.md#client-checks-and-limits).

```bash
export SOLVER_CONFIG="$PWD/swaps/solver-alice.config.json"
export BASE_RPC="$(node -p 'require(process.env.SOLVER_CONFIG).rails.evm.base.rpcUrl')"
```

Run **only round 1**. There is no confirmation prompt. The timeout defaults to 2,700,000 ms.

```bash
START_ROUND=1 ROUNDS=1 node scripts/arkade-roundtrip.mjs
```

### Verify before advancing

1. Preserve the client log in `swaps/roundtrip-logs/`, private note and original keys.
   Expect one new `proofs/arkade-swap-*.json` or `proofs/arkade-receive-*.json`,
   `proofs/roundtrip-<n>-<client>.json` and `proofs/roundtrip-summary.json`. Archive
   the summary before the next invocation. Inspect all logs, database details and
   failure records privately before sharing anything.
2. Require `COMPLETED`, exactly one completed round, the expected client and solver,
   a unique payment hash across runs, a `claimed` solver row, both Base receipts with
   status 1, and no failure. Verify the actual amounts. On receive, `quote.toAmount`
   repeats the USDC input. Use `toAmountSats` and the Arkade payout for the output.
3. Independently match the Base lock, claim event and USDC transfers to chain, v6
   address, token, amount and beneficiaries. Confirm the lock is cleared. Match the
   Arkade funding outpoint, spend and payout to the intended wallet and amount.
   An empty indexer list, a cleared mapping or a client proof alone cannot do this.
4. Reconcile balances, wait for both wallet views to sync, confirm solver capacity and
   repeat the dry check. Stop on any missing or inconsistent evidence.

Continue only if receive is authorized and the solver can fund the exact covenant.
This command runs round 2 alone. It explicitly waives Bitcoin settlement and confirmations
for the pinned solver's preconfirmed payout. **Skip it if you require Bitcoin finality.**
A strict minimum with this solver could strand the Base lock.

```bash
NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1 START_ROUND=2 ROUNDS=2 node scripts/arkade-roundtrip.mjs
```

`ROUNDS` is the **inclusive last round**. Set both numbers to 3 for round 3, then
4 for round 4, verifying between each. For a ten-round proof, continue one round at
a time through 10 and preserve all ten records. `START_ROUND=2 ROUNDS=1` runs nothing.
Starting at a later number never resumes a pending swap.

## If a round stops

1. **Do not launch another round, top up a covenant or repeat a spend.** Record the last
   action, timestamps, `FAILED:` line, IDs and deadlines. Preserve the private notes even
   if a transaction looks absent. A timeout kills the client and cannot undo a broadcast.
   A failed claim may have disclosed the secret already.
2. Look for `firstFailure` and `stranded` in the latest summary. When the driver has seen
   the new note, it queries v6 `swaps(evmSwapKey)` on a nonzero client exit and after
   receipt and solver-state checks pass. A positive read records the key, units, timeout
   and refund address and stops the run. Early aborts, missed notes, other failures
   and failed RPC reads can leave `stranded` null. An exception can leave no new summary.
3. Verify the exact key independently against the Base lock event and the v6
   `hashValues` result for the full tuple. Use the [deployment record](../proofs/erc20swap-v6-deploy.json).
   A payment hash or a packed v3 key cannot stand in for the v6 mapping key. The following
   read uses only the **public** v6 swap key from that check. Never enter a preimage.

```bash
cd /root/nuri-p2p
read -r -p 'Verified public v6 evmSwapKey: ' SWAP_KEY
SWAP_KEY="$SWAP_KEY" node --input-type=module <<'JS'
import { JsonRpcProvider, keccak256, toQuantity } from 'ethers'
import { readFileSync } from 'node:fs'
import { V6, locked } from './src/arkade-safety.mjs'
const key = process.env.SWAP_KEY
if (!/^0x[0-9a-f]{64}$/i.test(key)) throw Error('Expected a 32-byte public swap key')
const proof = JSON.parse(readFileSync('proofs/erc20swap-v6-deploy.json', 'utf8'))
const rpc = new JsonRpcProvider('https://base-rpc.publicnode.com')
if ((await rpc.getNetwork()).chainId !== 8453n || keccak256(await rpc.getCode(V6)) !== proof.runtimeCodehash)
  throw Error('Check the Base network and v6 deployment')
const block = await rpc.getBlockNumber()
console.log({ block, live: await locked(rpc, key, toQuantity(block)) })
JS
```

4. **Live** means the USDC is still locked at the queried state. **False** can mean
   claimed, refunded or never locked. Reconcile events, receipts, pending submissions,
   wallet history and Arkade outpoints using another trusted source. A transport error
   or ambiguous result means unknown. Keep monitoring and escalate to the owner.
5. The send client's `--resume` retries the claim with the original signer, note and
   policy after fresh checks. It can disclose the secret. Receive has no resume.
   Neither client automates refunds. A timeout enables action by the appropriate party
   and a late claim can still race a refund. Keep recovery separate from this run.
   See the [wallet recovery review](reviews/evm-wallet-adapter-review.md) and
   [v6 settlement review](reviews/audit-boltz-v6-adversarial.md).
