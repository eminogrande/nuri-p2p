# Ask for a quote or run a solver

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

## Install both checkouts

Use a fresh, isolated Linux environment with Bash, Git, GNU coreutils, Node 22 (at least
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

Check the exact commit, successful build and SQLite exit status before continuing.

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
including accepted previews. Three outstanding 330-sat quotes use 990 sats. A fourth
can be refused. An unused quote counts until the watcher processes expiry, about
15 minutes with `quoteValiditySeconds: 900`. [Completed swaps release capacity](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/evmSwapState.ts#L25-L60)
as soon as they reach a terminal state.

1. Wait for old quotes to clear. Check outstanding swaps and available inventory before
   requesting a fresh quote. The [same refusal code](https://github.com/arkade-os/intent-solver/blob/59e87dc080f0d9209e68dc65925e2411ed829353/packages/solver-core/src/core/rfqProtocol.ts#L265-L283)
   can also mean insufficient inventory.
2. On a private test host, an operator willing to risk more outstanding funds can instead
   raise `limits.maxExposedSats` in that solver's private `swaps/solver-<agent>.config.json`.
   Let pending swaps finish, then restart that daemon with the same solver command.
   A higher cap adds no liquidity.

## Join the group

Today another friend can follow Bob's steps on their own host. Agree privately on a reachable
endpoint per friend, use a different local port for each tunnel and select one via `SOLVER_URL`.
HTTP requires no card. To demonstrate what a solver advertises, Bob can sign and read back a
version-1 card on a **local** Nostr relay. This test relay keeps events in memory until Ctrl-C.

```bash
cd /root/nuri-p2p
node --input-type=module -e "import { startLocalRelay } from './test/helpers/local-relay.mjs'; console.log((await startLocalRelay({port:7777})).url)"
```

In a second terminal on Bob's host run the publisher with Bob's private config.
It always reads the `solver` wallet role. Never pair that key with Alice's config.

```bash
cd /root/nuri-p2p
SOLVER_CONFIG="$PWD/swaps/solver-bob.config.json" NOSTR_RELAY=ws://127.0.0.1:7777 \
  node scripts/publish-solver-card.mjs
```

Expect `discovery_pubkey`, `relay accepted the card` and `proof written:` with a
`proofs/card-*.json` path. The publisher checks the stored event and card signatures and
the Arkade BTC / Base USDC market on a fresh connection. Kind 38859 with `d=bitcoin`
advertises a market. The relay is local, so other machines cannot discover you this way.
The [directed Nostr test](arkade-swap.md#directed-rfq-over-a-local-nostr-relay-no-funds)
uses a streaming relay and a known solver key. Use Alice for that test. The send client's
Nostr path always derives its key from the `client` mnemonic. Receive uses HTTP only.
The test harness above only answers one-shot reads.

### Not built yet

- Public card publication through this script, independent discovery and a working group auction.
  The intended flow broadcasts `rfq_open` (24860), collects sealed bids (24859) and requests
  one fresh directed quote (24859). [Selection helpers](../src/arkade-open-rfq.mjs) are separate
  from the clients. [Audit B, B11](reviews/audit-arkade-scripts.md) found a request amount type
  mismatch with the pin. The open driver tested with a stub bid on another branch is
  absent from `main`.
- A bridge from the signed Nuri board intent (38384) and quote (38385) to Arkade settlement.
- An empty-wallet RFQ preview, a receive preview, receive resume and automated client refunds.

## Before any live operation

**Use the [runbook](roundtrip-run.md#run-one-live-round-at-a-time) for live tests.**
The installed clients can spend immediately.
`nuri-receive.mjs` ignores `QUOTE_ONLY`. Both `arkade-side.mjs client` and the round-trip driver
set the receive opt-in themselves. Only run receive if you accept the depth limitation below.

| Client | Positional input | Required minimum output for funding |
|---|---|---|
| `nuri-swap.mjs` | Arkade sats | `NURI_MIN_USDC_UNITS` in millionths of USDC |
| `nuri-receive.mjs` | Base USDC units | `NURI_MIN_SATS` in sats, plus `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` |

Minimums are positive decimal integers. The side wrapper can derive them at 1% below its price
estimate (`NURI_MIN_TOLERANCE_BPS=100`). Receive can accept a preconfirmed payout based on
indexer spendability and age alone. There is no independent Bitcoin confirmation check.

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
| `refusing to publish to a non-local relay` | Use the loopback test relay. Public posting is disabled. |
| `configure a minimum net output before funding` or `net output is below the local minimum` | Missing floor or unacceptable price. Stop. |
| `receive requires NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` | The client cannot establish Bitcoin depth. Keep receive disabled. |
| `cannot read Base order margin` or `insufficient refund ordering margin` | Missing policy or too little time between deadlines. Do not weaken the minimum to retry. |
| `stale or invalid Base tip` or `cannot verify historical Base state` | Check clock, RPC freshness and archive access. |
| `swap failed, external error details withheld` | An external call failed. Details may contain secrets. Check the last completed step privately. |
| `lock unproven, retain the note for --resume` or `payout unproven, retain the note` | Funds may already be locked. Stop and reconcile both legs. |

A private recovery note in `swaps/arkade-swap-*.json` or `swaps/arkade-receive-*.json`
can exist before any spend. A failed submission may already have
revealed the secret. Preserve the note and original keys, and follow the
[stop procedure](roundtrip-run.md#if-a-round-stops). Only send supports `--resume`, for
claiming an existing swap. Neither a note nor `proof written` guarantees both parties were paid.
