# Ask for a quote or run a solver

**Joining as a new solver?** Follow [Carol's path](#join-as-a-new-solver-on-an-existing-host)
from empty wallets to a signed answer. For the two original roles, start
with [installation](#install-both-checkouts).

Alice wants to sell Arkade BTC for USDC on Base. Bob runs a solver that can answer her
request for quote (RFQ). Pick **one** row for your machine. For a local two-agent rehearsal,
set up both rows on one fresh host. The names select keys on your machine.

| Local agent | Arkade wallet role | Base private key field | Solver port if serving |
|---|---|---|---|
| `alice` | `client` | `MAKER_EVM_KEY` | 8899 |
| `bob` | `solver` | `TAKER_EVM_KEY` | 8898 |

**Start with a private test.** [Five unattended swaps](../README.md)
completed in both directions. The three older USDC locks from [Audit B](reviews/audit-arkade-scripts.md)
[were refunded](roundtrip-run.md#mainnet-evidence). Public matching, operation at scale and
Bitcoin L1 depth on receive remain unverified. Empty wallets work for setup, balance checks
and local cards. A send preview needs spendable sats. The daemon can move funds, including on restart.

After setup, [start Bob's solver](#answer-a-request-as-bob) first. Then
[ask as Alice](#request-a-quote-as-alice) or [test a solver card](#join-the-group).

## Join from your own machine (a friend, no root)

Use this route if you are **not** on the original host and do **not** have root —
a friend joining from their own laptop. It is the Carol path below with three changes
that a non-root stranger needs, discovered when dave joined from a second machine
(issue #31). The funded drill in the Carol section still assumes root and `/root/...`
paths; on your own machine use `$HOME`-relative paths instead.

**Prerequisites.** Node 22 (>= 22.6), npm, git, GNU coreutils, grep, `cmp` (diffutils),
Python 3, make and a C++ compiler for the native SQLite build. Keep the clock synced.

1. **Pin pnpm.** The solver pins `pnpm@10.25.0`. Your system pnpm may be newer; do not
   stop on the mismatch, install the pinned one instead:

   ```bash
   corepack prepare pnpm@10.25.0 --activate   # Node 22 ships corepack
   pnpm --version                              # must print 10.25.0
   ```

2. **Pick your own directories.** Use `$HOME`, not `/root`. Example for a friend `dave`:

   ```bash
   export NURI="$HOME/nuri-dave/nuri-p2p"
   export ARKADE_SOLVER_DIR="$HOME/nuri-dave/arkade-solver"
   mkdir -m 700 "$(dirname "$NURI")"
   ```

   Then follow the Carol clone/build block below, substituting these paths. Do **not**
   run the `env -i HOME=/root …` line — that is only for the original root host.

3. **Install the clients with the repo root rewritten.** The tracked client scripts
   hardcode `/root/nuri-p2p/...` so the original host and the test loader are untouched.
   On your machine install them through the helper, which rewrites that prefix to your
   checkout in the **installed copies only** (the sources stay as-is):

   ```bash
   cd "$NURI"
   node scripts/arkade-install.mjs     # uses $ARKADE_SOLVER_DIR and this repo's location
   ```

   It installs `nuri-arkade.mjs`, `nuri-swap.mjs`, `nuri-receive.mjs` and links
   `nuri-open-rfq.mjs`. Verify each installed copy differs from its source only on the
   repo-root lines:

   ```bash
   for p in arkade-wallets:nuri-arkade arkade-client:nuri-swap arkade-receive:nuri-receive; do
     diff <(sed "s|$NURI|/root/nuri-p2p|g" "$ARKADE_SOLVER_DIR/${p##*:}.mjs") "$NURI/scripts/${p%%:*}.mjs" \
       && echo "${p##*:}: only the repo root differs"
   done
   ```

4. **Select your own agent.** `--agent` knows `alice` and `bob` by default. Add yourself
   without editing any script via `NURI_AGENT_ROLES` (a JSON object merged over the map).
   For dave, whose Arkade identity role is `dave` and EVM claim key is `DAVE_EVM_KEY`:

   ```bash
   export NURI_REPO="$NURI"
   export NURI_AGENT_ROLES='{"dave":{"role":"dave","evmKey":"DAVE_EVM_KEY"}}'
   ```

   Put your Arkade mnemonic under that role in `swaps/arkade.json` and your EVM key under
   that key name in `swaps/keys.json` (the same secrets your solver config already holds).
   Set `NURI_REPO` in **every** terminal that runs a client; it points the open-RFQ driver
   at your `swaps/arkade.json`. `ARKADE_SOLVER_DIR` must also be set so the driver resolves
   the pinned SDK.

5. **Foundry (the 10 contract tests).** The issue's suite gate includes `forge test`.
   Install Foundry and the git submodules once:

   ```bash
   curl -L https://foundry.paradigm.xyz | bash
   export PATH="$PATH:$HOME/.config/.foundry/bin"   # or $HOME/.foundry/bin on older installs
   foundryup
   cd "$NURI" && git submodule update --init --recursive
   forge test    # expect 10 passed, 0 failed
   ```

Everything else — wallet creation, funding, the card publisher, the relay-mode bidder,
and the open-request flow — is identical to the Carol path below and to
[open requests](open-rfq.md). On your own machine you reach the other participants
**only** over the shared `wss://` relay; there is no HTTP, tunnel or shared filesystem.

## Join as a new solver on an existing host

Use this route for **Carol**, a third solver with her own files and no existing
wallet. The solver can run on a fresh machine. The funded drill puts the
three agents on one host and leaves Alice and Bob in their original directories.
Use the [Linux prerequisites](#install-both-checkouts) plus `cmp` from diffutils.
Check that ports 8897 and 7777 are free. The examples below use Bash.
Start a clean shell first. Run the second block in that shell in every terminal.

```bash
env -i HOME=/root PATH=/usr/bin:/bin bash --noprofile --norc
```

```bash
export NURI=/root/nuri-carol/nuri-p2p
export ARKADE_SOLVER_DIR=/root/nuri-carol/arkade-solver
export SOLVER_CONFIG="$NURI/swaps/solver-carol.config.json"
umask 077
set -eo pipefail
```

Use a new private directory. Stop if it already exists. The default clone uses
main. For an unmerged candidate, set `NURI_SOURCE` to a trusted local checkout
on that branch before cloning. Check both commit IDs. Expect pnpm 10.25.0,
a working SQLite binding and zero failed or skipped tests after the build.
Stop on any mismatch. The tests can take several minutes.

```bash
node --version
mkdir -m 700 /root/nuri-carol
git clone --no-local --single-branch "${NURI_SOURCE:-https://github.com/eminogrande/nuri-p2p.git}" "$NURI"
cd "$NURI"
git rev-parse HEAD
npm ci --no-fund --no-audit
sha256sum -c src/abi/erc20swap-v6.sha256
git clone https://github.com/arkade-os/intent-solver.git "$ARKADE_SOLVER_DIR"
cd "$ARKADE_SOLVER_DIR"
git checkout --detach 59e87dc080f0d9209e68dc65925e2411ed829353
git rev-parse HEAD
pnpm --version
pnpm install --frozen-lockfile --reporter=append-only | tail -n 8
pnpm build | tail -n 6
node -e "require('better-sqlite3')(':memory:').close()"
cd "$NURI"
node --test --test-concurrency=1 test/arkade-*.test.mjs test/evm-htlc.test.mjs | tail -n 9
```

Install and compare the current files, including the open request link.
The solver only bids and settles. The installed requester scripts still use
the original host's Alice and Bob paths. Never run one as Carol.

The helper installs the three clients and rewrites the tracked `/root/nuri-p2p`
prefix to your checkout (`$NURI`) in the **installed copies only**. The sources keep
the historical default so the test loader and the original host are unaffected. This
works both for Carol (`$NURI=/root/nuri-carol/nuri-p2p`) and for a non-root friend
(see [Join from your own machine](#join-from-your-own-machine-a-friend-no-root)).
Remember `--agent` still selects `alice`/`bob` unless you add yourself with
`NURI_AGENT_ROLES`; as a solver-only install you never run the requester clients.

```bash
cd "$NURI"
node scripts/arkade-install.mjs
test "$(readlink -f "$ARKADE_SOLVER_DIR/nuri-open-rfq.mjs")" = "$NURI/scripts/arkade-open-rfq.mjs"
echo 'Three installed copies and open RFQ link OK'
```

### Give Carol separate wallets

Create one solver config in the ignored `swaps/` directory. This is the only
file holding Carol's two independently generated secrets. No Alice or Bob
key file is needed. The example uses a public Base RPC, which can observe
requests or rate-limit you. Require chain 8453, historical state, millisecond
headers and the configured log range. Keep the 1,000 sat exposure limit.

```bash
cd "$NURI"
mkdir -m 700 swaps
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Wallet } from 'ethers'
const config = JSON.parse(readFileSync('solver/base-bob.example.json'))
config.name = 'nuri-carol'
config.http = { host: '127.0.0.1', port: 8897 }
config.storage.dir = process.cwd() + '/swaps/solver-data-carol'
mkdirSync(config.storage.dir, { mode: 0o700 })
config.rails.arkade.mnemonic = Wallet.createRandom().mnemonic.phrase
const base = Wallet.createRandom()
config.rails.evm.base.privateKey = base.privateKey
config.rails.evm.base.rpcUrl = 'https://base-rpc.publicnode.com'
writeFileSync(process.env.SOLVER_CONFIG, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 })
console.log('Carol Base', base.address)
JS
stat -c '%a %n' swaps "$SOLVER_CONFIG"
```

Check for 700 on the directory and 600 on the file. Preserve them on any
failure. With the daemon stopped, use the pin's own wallet and database to
get the **Arkade** address and check both balances. Match the Base address
above and expect zero balances on first run. Never print the config.
If Esplora reports a WebSocket fallback, wait for the HTTP balance read.
A missing or failed read tells you nothing about spendability. Use the same
check after funding and after stopping the solver at the end of the drill.

```bash
cd "$NURI"
node --experimental-eventsource --input-type=module <<'JS'
import { Wallet, JsonRpcProvider, Contract, formatEther } from 'ethers'
import { USDC, baseBlock } from './src/arkade-safety.mjs'
const app = process.env.ARKADE_SOLVER_DIR + '/packages/solver-app/dist'
const { loadConfig } = await import(app + '/config/load.js')
const { createArkadeContext } = await import(app + '/index.js')
const config = loadConfig()
const base = config.configDocument.rails.evm.base
const address = new Wallet(base.privateKey).address
const rpc = new JsonRpcProvider(base.rpcUrl, 8453)
if (await rpc.send('eth_chainId', []) !== '0x2105') throw Error('Wrong chain')
await baseBlock(rpc)
const usdc = new Contract(USDC, ['function balanceOf(address) view returns (uint256)'], rpc)
console.log('Base', address, formatEther(await rpc.getBalance(address)), 'ETH', String(await usdc.balanceOf(address)), 'USDC units')
const { wallet, close } = await createArkadeContext(config.arkade)
console.log('Arkade', await wallet.getAddress(), 'available', (await wallet.getBalance()).available, 'sats')
await close()
process.exit(0)
JS
```

Test the empty solver on its own loopback port. In a second terminal check
for `ok: true` and `network: 'bitcoin'`, then stop this HTTP process with
Ctrl-C before starting the relay process. Only one watcher may run for
this wallet. Keep full daemon output private.
The filters below show only expected startup and shutdown lines. If startup
fails, inspect the error privately before proceeding.

```bash
cd "$ARKADE_SOLVER_DIR"
node --experimental-eventsource packages/solver-app/dist/cli.js serve 2>&1 |
  grep --line-buffered -E 'listening on 127.0.0.1:8897|stopped$'
```

```bash
node -e "fetch('http://127.0.0.1:8897/healthz').then(r => r.json()).then(console.log)"
```

### Fund the solver and publish its card

In [the two measured rounds](../proofs/roundtrip-open-carol-summary.json),
Carol started with **700 sats, 175,000 USDC units and 0.000060 ETH**.
These deposits worked at that price and fee level. Use a fresh quote and
check the spendable coins and gas budget each time.

| Asset | What Carol needed for these swaps |
|---|---|
| Arkade BTC | Carol paid 334 sats. The float model accepts an exact 334-sat coin or a single coin of at least 664 sats to leave 330 sats of change. Her 700-sat coin left 366 sats. The earlier claim added another 330 sats. |
| Base USDC | The lock took 163,694 units. The driver's 2% cushion required 166,968 units at preflight. One USDC is 1,000,000 units. |
| Base ETH | Approval, lock and claim cost 0.000001139745555459 ETH in total. Each signed transaction allowed up to 250,000 gas at 200,000,000 wei per gas, or 0.000050 ETH per call before data fees. |

For these receipts, adding the first two fees to the last call's gas ceiling
and L1 data fee gives an estimated starting requirement of **0.000050809976254787 ETH**.
Lower deposits were not tested. Gas, pending transactions, price and coin
selection can change the required balance. Do not size the gas deposit from
the fees paid alone.

Send only to the two verified addresses. Use the Arkade address for off-chain
sats, and the same Base address for gas and [native Base USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses).
Ask the funder for each transaction ID and repeat the balance check before
serving. No one needs your private file. The [private host drill](roundtrip-run.md#third-solver-drill)
covers funding from existing test wallets and running the requesters. Do not
fund a public listener as a setup test.

For a **public** card test only, the following publishes a signed v1 market
to nos.lol. It shares the discovery key and market. Expect relay acceptance,
a matching kind 38859 event on a new connection, two valid signatures and
a proof under `proofs/card-*.json`. This does not start a listener on nos.lol.

```bash
cd "$NURI"
NOSTR_RELAY=wss://nos.lol node scripts/publish-solver-card.mjs
```

### Answer on a private relay

Start a loopback test relay in one terminal. Keep it running. For separate
machines, use the same reachable private relay in each terminal instead.
See [open requests](open-rfq.md#answer-and-advertise) for relay requirements.

```bash
cd "$NURI"
node --input-type=module -e "import {startLocalRelay} from './test/helpers/local-relay.mjs'; console.log((await startLocalRelay({port:7777})).url)"
```

In another terminal with the same clean setup, run the bidder. Check both
startup lines. This process handles open bids, directed quotes and settlement
automatically. Never run HTTP for this wallet at the same time.

```bash
cd "$NURI"
export NOSTR_RELAY=ws://127.0.0.1:7777
node --experimental-eventsource scripts/arkade-answer.mjs 2>&1 |
  grep --line-buffered -E 'relay ingress open|open-RFQ bidding on|stopped$'
```

In a third terminal try a wallet-free request. Expect a signed kind 24859
bid for this kind 24860 request, `ok: true`, and the same public key as
on the card. This preview cannot fund a swap.

```bash
cd "$NURI"
export NOSTR_RELAY=ws://127.0.0.1:7777
SATS=330 node scripts/arkade-open-rfq.mjs
```

For Alice and Bob on this host follow the [third solver drill](roundtrip-run.md#third-solver-drill).
For another requester see [selecting and funding a bid](open-rfq.md#request-and-select).
Stop here for a solver-only install. The remaining instructions set up the other roles.

## Install both checkouts

Use a fresh, isolated Linux environment with Bash, Git, GNU coreutils, grep, Node 22 (at least
22.6), npm and pnpm 10.25.0. If needed, use Node 22's `corepack enable pnpm` before the
pnpm step. The solver pins its package manager. Native SQLite builds may need Python 3,
make and a C++ compiler. Keep the clock synchronized.

The clients import code and read wallet files at absolute paths. Use the paths below even
if you see `LIVE_REPO` or `SOLVER_DIR` in a wrapper. Skip the first block if you ran the README checks.

```bash
node --version
git clone https://github.com/eminogrande/nuri-p2p.git /root/nuri-p2p
cd /root/nuri-p2p
npm ci
sha256sum -c src/abi/erc20swap-v6.sha256
node --test test/arkade-*.test.mjs test/evm-htlc.test.mjs
```

```bash
git clone https://github.com/arkade-os/intent-solver.git /root/arkade-solver
cd /root/arkade-solver
git checkout --detach 59e87dc080f0d9209e68dc65925e2411ed829353
git rev-parse HEAD
pnpm --version
pnpm install --frozen-lockfile
pnpm build
node -e "require('better-sqlite3')(':memory:').close()"
```

Check the exact commit, successful build and SQLite exit status. Repeat the
focused tests now that the solver is built. Require zero skips and failures.

```bash
cd /root/nuri-p2p
node --test --test-concurrency=1 test/arkade-*.test.mjs test/evm-htlc.test.mjs
```

## Install the three copies

Repeat after updating Nuri. The solver checkout supplies the SDK and built modules.
The wallet helper must sit next to both clients.

```bash
cd /root/nuri-p2p
cp scripts/arkade-wallets.mjs /root/arkade-solver/nuri-arkade.mjs
cp scripts/arkade-client.mjs /root/arkade-solver/nuri-swap.mjs
cp scripts/arkade-receive.mjs /root/arkade-solver/nuri-receive.mjs
sha256sum scripts/arkade-wallets.mjs scripts/arkade-client.mjs scripts/arkade-receive.mjs |
  sed -e 's|scripts/arkade-wallets|/root/arkade-solver/nuri-arkade|' \
      -e 's|scripts/arkade-client|/root/arkade-solver/nuri-swap|' \
      -e 's|scripts/arkade-receive|/root/arkade-solver/nuri-receive|' |
  sha256sum -c -
```

Require **three** `OK` lines. Stop on any mismatch.

## Create your wallets and config

Fresh setup only. Use a clean shell without inherited wallet, solver or relay overrides.
If `swaps` already exists, stop and preserve it. Never regenerate keys over existing state.
Keep this directory private and backed up. It holds plaintext mnemonics, EVM keys, RPC
credentials, databases and recovery notes with secrets. Never paste them into chat or Git.

```bash
cd /root/nuri-p2p
umask 077
mkdir -m 700 swaps
cd /root/arkade-solver
```

Run only your wallet line. For the two-agent rehearsal run both **in sequence**.
The helper writes a new mnemonic for each missing role in `/root/nuri-p2p/swaps/arkade.json`.
It contacts the mainnet operator and prints the Arkade address, boarding address and balance.

```bash
node --experimental-eventsource nuri-arkade.mjs init client   # Alice
node --experimental-eventsource nuri-arkade.mjs init solver   # Bob
```

Now create one fresh EVM key per initialized role. This block makes private copies of
[Alice's](../solver/base-alice.example.json) or [Bob's](../solver/base-bob.example.json)
config and replaces the repository's **example addresses** in local wiring.
Use your own Base mainnet HTTPS RPC with historical calls and millisecond block headers.
The prompt hides the URL. Keep the terminal private and stop on any error.

```bash
cd /root/nuri-p2p
umask 077
read -r -s -p 'Base HTTPS RPC URL: ' BASE_RPC
echo
export BASE_RPC
node --input-type=module <<'JS'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { Wallet } from 'ethers'
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
if (!/^https:\/\/[^/]+/.test(process.env.BASE_RPC ?? '')) throw Error('Base HTTPS RPC required')
const wallets = read('swaps/arkade.json')
const wiring = read('scripts/arkade-agents.json')
const keys = {}
const configs = []
for (const [name, agent] of Object.entries(wiring.agents)) {
  const identity = wallets[agent.arkadeIdentity]
  if (!identity) { delete wiring.agents[name]; continue }
  const wallet = Wallet.createRandom()
  keys[agent.evmKeyName] = wallet.privateKey
  agent.evmAddress = wallet.address
  const config = read(`solver/base-${name}.example.json`)
  config.rails.arkade.mnemonic = identity.mnemonic
  config.rails.evm.base.privateKey = wallet.privateKey
  config.rails.evm.base.rpcUrl = process.env.BASE_RPC
  configs.push([agent, config])
  console.log(name, 'Base address', wallet.address)
}
if (!configs.length) throw Error('Initialize a wallet first')
save('swaps/keys.json', keys)
save('swaps/agents.json', wiring)
for (const [agent, config] of configs) {
  mkdirSync(agent.solverStorage, { mode: 0o700 })
  save(agent.solverConfig, config)
}
JS
unset BASE_RPC
```

For each agent expect a printed Base address and a private `swaps/solver-<agent>.config.json`.
The `wx` writes refuse to replace a file. Preserve partial output if interrupted.
The checked-in [config generator](../scripts/arkade-solver-configs.mjs) is for an existing
two-agent installation. It expects a private `swaps/base.config.json` and rewrites both tracked
examples. Skip it here. The older `solver/base.example.json` uses 3 confirmations with 30 seconds
of age, a combination the clients reject.

## Check balances and capacity

In **each new terminal** select the private wiring. Run the doctor line for your agent,
or both lines on a shared host.

```bash
cd /root/nuri-p2p
export AGENTS_FILE="$PWD/swaps/agents.json"
node scripts/arkade-side.mjs doctor --agent alice   # Alice
node scripts/arkade-side.mjs doctor --agent bob     # Bob
ROUNDS=0 node scripts/arkade-float-plan.mjs
```

Check your Base address against the one just printed. Expect `client script installed: yes`,
`solver config present: yes` and a matching key. Doctor only tests the send file's existence.
It reads the selected config for Base balances and looks in each daemon's local database.
`no local vtxo db` is normal before first startup. Doctor does not test the listener.

The float plan reads Coinbase spot, a fixed public Base RPC and local Arkade databases.
Zero rounds gives a balance snapshot on a single-agent host. A projection needs both agents'
local state. With both installed, try the [bounded one-round plan](roundtrip-run.md#check-the-float).
A missing database counts as empty. Never add the client and solver views of one identity.

The examples use USDC on Base mainnet (chain 8453), token
`0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`. The limits are 330–500 sats
and 10,000–300,000 token units (one USDC = 1,000,000 units).
The solver operator sets the feed, here Coinbase BTC/USD with zero configured swap fees.
The sats and USDC amounts must fit the applicable bounds at quote time. For a funded send
Alice would need spendable Arkade sats and ETH to claim. Bob would need USDC and ETH to approve and lock.
Receive reverses those roles. A quote alone cannot demonstrate that either party can pay.

## Answer a request as Bob

On Bob's host, keep this foreground process running. Use a fresh, unfunded solver for setup.
The pinned [HTTP service](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-app/src/cli.ts#L1102-L1136)
runs a swap watcher too. There is no per-request approval step in this example.

```bash
cd /root/nuri-p2p
export AGENTS_FILE="$PWD/swaps/agents.json"
node scripts/arkade-side.mjs solver --agent bob
```

Wait for `listening on 127.0.0.1:8898`. From another terminal on Bob's host check the
[health endpoint](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-transport/src/http/server.ts#L73-L109).

```bash
node -e "fetch('http://127.0.0.1:8898/healthz').then(r => r.json()).then(console.log)"
```

Expect `ok: true` and `network: 'bitcoin'`. This proves the listener is up. The solver answers
`POST /v1/swap` automatically with a quote or refusal. Keep it on loopback. On different
hosts, use an existing authenticated private connection. If Bob has granted SSH access,
run this on Alice's host with his SSH destination and leave it open.

```bash
read -r -p 'Bob SSH user@host: ' peer
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8898:127.0.0.1:8898 "$peer"
```

Repeat the health check on Alice's host. A loopback URL always points to the local machine.
Each operator keeps their own keys and config.

## Request a quote as Alice

Run the installed send client directly. Keep the amount **before** `--agent`.
`QUOTE_ONLY=1` stops before covenant derivation, the funding checks, the recovery note or a spend.

```bash
cd /root/arkade-solver
unset NOSTR_RELAY
SOLVER_URL=http://127.0.0.1:8898 QUOTE_ONLY=1 node --experimental-eventsource nuri-swap.mjs 330 --agent alice
```

On an empty wallet expect `FAILED: client has only 0 sats` **before the RFQ**.
With sufficient existing balance, look for `RFQ over HTTP`, `quote received for` with the
USDC units, sats and timeout block, then `QUOTE_ONLY=1 preview complete, funding checks have not run`.
A later invocation negotiates afresh.

## When the solver is at capacity

`FAILED: invalid quote response` usually means the solver declined the request. Check
the solver log first. Both clients require a complete HTTP 200 or 201 response. The
[pinned HTTP server](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-transport/src/http/server.ts#L104-L109)
uses 422 for a refusal. During the five-round run a 422 `exposure_cap` stopped the
client before approval or funding. No funds moved on that request.

[Alice's](../solver/base-alice.example.json) and [Bob's](../solver/base-bob.example.json)
examples each set `limits.maxExposedSats` to 1,000. The [solver counts active rows](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-corridors-evm/src/db/evmSwapStore.ts#L180-L191),
including unused directed quotes. Indicative open bids do not reserve capacity.
Three outstanding 330-sat quotes use 990 sats. A fourth can be refused. An unused
quote counts until the watcher processes expiry, about 15 minutes with
`quoteValiditySeconds: 900`. In the [concurrent test](open-rfq.md#sizing-a-busy-solver),
the EVM store released 330 sats as soon as the swap reached `claimed`. Check the
actual row state before relying on freed capacity.

1. Wait for old quotes to clear. Check outstanding swaps and available inventory before
   requesting a fresh quote. The [same refusal code](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/rfqProtocol.ts#L265-L283)
   can also mean insufficient inventory.
2. On a private test host, an operator willing to risk more outstanding funds can instead
   raise `limits.maxExposedSats` in that solver's private `swaps/solver-<agent>.config.json`.
   Let pending swaps finish, then restart that daemon with the same solver command.
   A higher cap adds no liquidity.

## Join the group

Use the [open RFQ guide](open-rfq.md) to answer an open request, advertise
a signed v1 card and select a bid without first sharing HTTP endpoints.
The solver uses one daemon in relay mode. Keep your wallets and policy
private. [Two concurrent sends](open-rfq.md#two-requests-at-once) settled over
a public relay with known peers. Independent discovery remains unverified.

For direct HTTP, agree privately on a reachable endpoint per friend, use a
different local port for each tunnel and select one via `SOLVER_URL`.
HTTP requires no card.

### Not built yet

- A bridge from the signed Nuri board intent (38384) and quote (38385) to Arkade settlement.
- A direct HTTP receive preview, receive resume and automated client refunds.

## Before any live operation

**Use the [runbook](roundtrip-run.md#run-one-live-round-at-a-time) for live tests.**
The installed clients can spend immediately.
`nuri-receive.mjs` ignores `QUOTE_ONLY`. Both launchers inherit your
[receive policy](arkade-swap.md#client-checks-and-limits). Neither grants a waiver.

| Client | Positional input | Required minimum output for funding |
|---|---|---|
| `nuri-swap.mjs` | Arkade sats | `NURI_MIN_USDC_UNITS` in millionths of USDC |
| `nuri-receive.mjs` | Base USDC units | `NURI_MIN_SATS` in sats, plus one receive policy |

Minimums are positive decimal integers. The side wrapper can derive them at 1% below its price
estimate (`NURI_MIN_TOLERANCE_BPS=100`).

**If you require Bitcoin confirmations, do not fund a receive with the pinned solver.**
It must first support paying the exact covenant directly as a settled batch leaf.
Even an offchain payment from settled funds creates a preconfirmed payout. A batch
swap spends that output and creates another one. Waiting cannot give the original
outpoint Bitcoin depth. The quote does not guarantee batch funding before you lock USDC.

[All eight recorded payouts](arkade-swap.md#what-happened-to-the-eight-payouts)
were spent after 7–39 seconds and still showed no Bitcoin confirmation count.
Only the older batch commitment advanced from 228 to 231 confirmations. The payouts
had 12,524–12,765 seconds until Arkade refund, but no amount of waiting could
settle them in place. Use `NURI_MIN_ARKADE_BTC_CONFIRMATIONS` only with a counterparty that funds
the covenant in a batch. For the pinned solver the only option is to explicitly
waive Bitcoin settlement and confirmations with `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1`.
The operator could cosign a conflicting spend. If you cannot accept that risk,
leave receive disabled.

For funding, select `BASE_RPC` and point `SOLVER_CONFIG` at **your** matching policy file.
The side wrapper reads its configured RPC but does not pass the margin file automatically.
An explicit positive `NURI_ORDER_MARGIN_SECONDS` overrides the file and is never reduced.
Read the [timing and disclosure checks](arkade-swap.md#client-checks-and-limits) first.

## When a command stops

| Message or fragment | Meaning and action |
|---|---|
| `the client script is not installed` or `ERR_MODULE_NOT_FOUND` | Check the pinned build, absolute paths and all three hashes. |
| `no solver config at` or `ENOENT` | Check `AGENTS_FILE`, selected agent and the private files. Doctor can print `NO` then fail reading the config. |
| `client has only 0 sats` | Wallet initialized. The client did not ask Bob for a quote. |
| `invalid quote response` | Check the solver logs for a refusal such as [HTTP 422 at capacity](#when-the-solver-is-at-capacity). HTTP 400 and partial responses also fail. |
| `solver refused the request` | The decoded reply was a refusal. Ask the solver operator for the reason. |
| `quote check failed: evm_timeout_block` | Send requires an integer height between 1 and 99,999,999. Check the quote and chain height. |
| `invalid solver config or relay URL` | Check the config path and a ws or wss URL without credentials, query or fragment. |
| `configure a minimum net output before funding` or `net output is below the local minimum` | Missing floor or unacceptable price. Stop. |
| `configure NURI_MIN_ARKADE_BTC_CONFIRMATIONS` | No receive policy was selected. Keep receive disabled unless the funding method and risk are understood. |
| `preconfirmed Arkade payout has no Bitcoin settlement` | Stop. Preserve the note and reconcile the Base lock. Waiting or retrying with a waiver cannot recover an existing lock. |
| `cannot read Base order margin` or `insufficient refund ordering margin` | Missing policy or too little time between deadlines. Do not weaken the minimum to retry. |
| `stale or invalid Base tip` or `cannot verify historical Base state` | Check clock, RPC freshness and archive access. |
| `swap failed, external error details withheld` | An external call failed. Details may contain secrets. Check the last completed step privately. |
| `lock unproven, retain the note for --resume` or `payout unproven, retain the note` | Funds may already be locked. Stop and reconcile both legs. |

A private recovery note in `swaps/arkade-swap-*.json` or `swaps/arkade-receive-*.json`
can exist before any spend. A failed submission may already have
revealed the secret. Preserve the note and original keys, and follow the
[stop procedure](roundtrip-run.md#if-a-round-stops). Only send supports `--resume`, for
claiming an existing swap. Neither a note nor `proof written` guarantees both parties were paid.
For a failed receive, check the exact v6 lock and any pending claim. If it is
still live at or after `evmTimeoutBlock`, the original Base locker can request
the [USDC refund](reviews/evm-wallet-adapter-review.md#who-does-what). A late claim can
race it. The client never refunds automatically.
