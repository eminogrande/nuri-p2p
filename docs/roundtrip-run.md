# Round trips: the float arithmetic, the plan, and the run procedure

Status: **no round has been executed.** The fix round (PR #13, branch
`fix/arkade-funding-disclosure`, head `43d52f2`) rewrote both client scripts with
pre-funding and pre-disclosure guards. Running rounds against the currently
installed (pre-fix) clients would burn float that the fixed clients need, so the
run waits until the fixed clients are merged and installed.

Everything below is read-only analysis. Reproduce it with:

```
node scripts/arkade-float-plan.mjs              # the balanced plan
PLAN=inherited node scripts/arkade-float-plan.mjs # the plan that was inherited
```

The script reads the balances, never signs and never sends.

---

## 1. The float, right now

| agent | Arkade identity | Arkade sats (client view / daemon view) | EVM address | USDC units | ETH |
|---|---|---|---|---|---|
| alice | `client` | 3,021 (351 + 2,670) / 3,021 | `0x01735e2D0d52C57434c1119Bb3D3e9b6574F8843` (MAKER) | 2,795 | 0.002251713411094120 |
| bob | `solver` | 0 / 0 | `0xcE8A890F4abce10FcC8874171Cd3f2956eEd33fa` (TAKER) | 976,331 | 0.000608144326338348 |

Both Arkade coins of the `client` identity are preconfirmed and expire 2027-01-29.
The `solver` identity has three coins (330, 330, 500) and all three are spent.

Each agent has **two views** of its own Arkade identity, and this matters:

* the client script spends from `<live repo>/swaps/arkade-<role>.sqlite`
* the solver daemon spends from `<live repo>/swaps/solver-data-<agent>/ark.sqlite`

They are separate sqlite files over the same identity. A coin claimed through one
view is only visible in the other after that view syncs from the operator.

Gas is **not** a constraint. The earlier real rounds cost 78,285 gas for the
v6 lock, 54,768 for the claim and about 52,000 for the ERC20 approval, at
5.5-6.0M wei per gas on Base: 782 nETH for approve+lock and 329 nETH for a
claim. Ten rounds cost about 11 nETH per agent, against 0.00225 ETH and
0.00061 ETH on the two addresses.

## 2. What one round costs

The corridor (live config, both daemons): `minSats 330`, `maxSats 500`,
`minUnits 10000`, `maxUnits 300000`, `feeBps 0`, `feeFlatSats 0`. The fee is
zero, so the payout is the full amount.

At the observed price of about **49,300-49,500 USD/BTC** (Coinbase spot, the
feed the solver quotes from), one sat is about 493-495 USDC units:

| direction | request | quote | who pays |
|---|---|---|---|
| send (BTC -> USDC) | 330 sats (corridor floor) | about 162,800-163,100 USDC units | the client funds the Arkade covenant with 330 sats; the solver locks the USDC |
| receive (USDC -> BTC) | about 163,000 USDC units (the smallest amount that still quotes 330 sats) | 330 sats | the client locks the USDC on Base; the **solver** funds the Arkade covenant with 330 sats |

The unit figures move with the price. The driver recomputes them per round from
the live feed and records both the request and the quote it got.

**The dust rule is a hard floor.** A change below 330 sats is unspendable, so a
spend that would leave one fails instead of quietly losing sats (an earlier run
lost a 309 sat change that way). The `client` identity's 351 sat coin can only
be spent exactly.

## 3. The plan that the float supports

The plan inherited with the first driver was: odd rounds are BTC -> USDC with
alice as the RFQ client, even rounds are USDC -> BTC with bob as the client.
On this float that plan **drains both rails in one direction only**:

| round | direction | client | solver | Arkade drain | USDC drain |
|---|---|---|---|---|---|
| odd | send | alice | bob | `client` identity -330 sats, `solver` identity +330 sats | TAKER -162,9xx units, MAKER +162,9xx units |
| even | receive | bob | alice | `client` identity -330 sats (the solver funds), `solver` identity +330 sats | TAKER -162,9xx units, MAKER +162,9xx units |

Bob's USDC leaves in **every** round and never comes back; the `client`
identity's sats leave in every round and only half of them come back. The
arithmetic: bob would need 10 x 162,9xx = about 1,629,000 units and has 976,331,
so the inherited plan runs **5 rounds with no top-up** and needs **about 653,000
USDC units** on `0xcE8A890F4abce10FcC8874171Cd3f2956eEd33fa` for ten. The
number moves with the price: it is `10 x 330 x price / 100 - 976,331` units.
The `client`
identity would end on 1,371 sats, so **no sats top-up** is needed; ETH is
ample either way.

The plan the driver runs instead is a four round cycle that returns every
balance to where it started:

| round | direction | client | solver | Arkade drain | USDC drain | ETH drain |
|---|---|---|---|---|---|---|
| 1 | send | alice | bob | `client` -330, `solver` +330 | TAKER -U, MAKER +U | TAKER -782 nETH (approve+lock), MAKER -329 nETH (claim) |
| 2 | receive | bob | alice | `client` -330 (solver funds), `solver` +330 | TAKER -U, MAKER +U | TAKER -782 nETH, MAKER -329 nETH |
| 3 | send | bob | alice | `solver` -330, `client` +330 | MAKER -U, TAKER +U | MAKER -782 nETH, TAKER -329 nETH |
| 4 | receive | alice | bob | `solver` -330 (solver funds), `client` +330 | MAKER -U, TAKER +U | MAKER -782 nETH, TAKER -329 nETH |

with U about 162,8xx units per round. After four rounds every balance is back
where it started, so the tenth round is exactly as affordable as the first.

**Rounds reachable with no top-up: 10 of 10 on this plan.** The minimum top-up
for ten rounds is **0 USDC units, 0 sats and 0 ETH**: the float already covers
it. The ending balances would be alice about 328,900 USDC units + 2,691 sats
and bob about 650,200 USDC units + 330 sats, with 0.00225 and 0.00060 ETH
left. (`scripts/arkade-float-plan.mjs` prints the exact numbers at the price of
the moment.)

Two rounds per direction in each cycle, so over ten rounds: five BTC -> USDC
rounds and five USDC -> BTC rounds, and each agent is the RFQ client five times
and the solver five times.

### Why the plan is ordered the way it is

* Round 1 has to be a send round with alice as the client. MAKER holds 2,795
  USDC units, below the corridor's 10,000 unit floor, so MAKER cannot lock USDC
  until it has been paid for a round. A receive round with bob as the client
  would need MAKER to lock. The first round therefore has to pay MAKER first.
* The receive rounds are the risky ones: the solver has to fund the Arkade
  covenant after the client has locked USDC on Base. That is the path the
  three stranded v6 locks came from. The driver watches the recovery note
  (written before any funds move) and kills the round if the solver's own view
  of its Arkade float cannot cover the quoted covenant, so the USDC is not
  locked. The residual risk is a stale second view: see section 6.
* The solver's covenant funding is an exact fit in round 4 (the `solver`
  identity holds exactly 330 sats and the change is 0, which is allowed). If
  the price moves enough for the quote to ask for 331 sats, the solver cannot
  fund it. That is a refusal, and the driver stops; it never tops up.

## 4. What the driver does now

`scripts/arkade-roundtrip.mjs` runs the plan above and is ready for the fixed
clients. Against the pre-fix clients it is not, and must not be used with them.

* **Plan, not parity.** The four round cycle is explicit in the code and can be
  overridden with `PLAN_JSON`.
* **Float gate before anything moves.** Each round checks the Arkade sats of
  the identity that has to fund the covenant (the client in a send round, the
  solver in a receive round), the USDC units of the address that has to lock,
  and the ETH of both addresses. The check is against the float the *plan*
  leaves behind, not only today's balance: the claim of two rounds ago is what
  funds the covenant now. A shortfall stops the run before a single signature.
  `scripts/arkade-float-model.mjs` holds that arithmetic, shared with the float
  plan.
* **The fixed clients' guards are set explicitly.** `NURI_MIN_USDC_UNITS` for
  BTC -> USDC, `NURI_MIN_SATS` for USDC -> BTC, both derived from the live
  price with a 1% tolerance (`NURI_MIN_TOLERANCE_BPS`), and
  `NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1` for the receive direction, which
  the fixed receive client refuses without.
* **The quote is recorded.** The driver reads the recovery note the client
  writes before it funds, and records `refund_locktime`, `evm_timeout_block`,
  `valid_until`, `min_confirmations` (151), `min_age_seconds` (30), the amounts
  and the swap key, together with the observed margins: the Arkade refund
  window in seconds, the Base timeout in blocks and in seconds, and how long
  the quote stays valid.
* **Refusals are reported verbatim.** The `FAILED: ...` line of the client is
  copied into the round evidence as it was printed. There is no blind retry: a
  refusal stops the run.
* **A stranded lock stops the run.** After a failure the driver reads the v6
  contract: `swaps(key)` is true while a swap is neither claimed nor refunded.
  If it is, the driver records the note, the key, the timelock block, the
  units and the refund address, and stops. It never refunds on its own.

Evidence per round: `proofs/roundtrip-<n>-<client>.json` (the round, the quote
and its margins, the note path, the swap proof, the solver row with its state
and events, the Base receipts with their block numbers and gas used, the Arkade
leg txids, and the balances before and after) plus `proofs/roundtrip-summary.json`
for the run.

## 5. The run procedure

The install and the first round are the reviewer's step. This is what has to
happen, in this order.

### 5.1 Install the merged client scripts

The client scripts run from the pinned solver checkout, next to
`nuri-arkade.mjs`. They are installed as `nuri-swap.mjs` (BTC -> USDC) and
`nuri-receive.mjs` (USDC -> BTC), with `arkade-client.mjs` and
`arkade-receive.mjs` as the same content under the repo names.

The scripts are the fixed clients of PR #13 plus the `--agent` plumbing. The
plumbing is its own commit on `t3/agent-plumbing-on-fixed-clients`, a small
diff on top of the fixed clients (`docs/agent-plumbing.patch` is the same diff,
for review without switching branches). Merge order: PR #13 first, then the
plumbing.

```
cd /root/arkade-solver
cp /root/nuri-p2p/scripts/arkade-client.mjs   nuri-swap.mjs
cp /root/nuri-p2p/scripts/arkade-client.mjs   arkade-client.mjs
cp /root/nuri-p2p/scripts/arkade-receive.mjs  nuri-receive.mjs
cp /root/nuri-p2p/scripts/arkade-receive.mjs  arkade-receive.mjs
```

The scripts are copies, not symlinks, so a pull does not change them: install
again after every merge.

### 5.2 Verify the installed copies match the repo, byte for byte

```
cd /root/arkade-solver
sha256sum nuri-swap.mjs nuri-receive.mjs
sha256sum /root/nuri-p2p/scripts/arkade-client.mjs /root/nuri-p2p/scripts/arkade-receive.mjs
```

The two lists must be identical, pair by pair. The same check for the aliases:

```
sha256sum arkade-client.mjs arkade-receive.mjs
```

### 5.3 Check the wiring and the balances

```
cd /root/nuri-p2p
node scripts/arkade-side.mjs doctor
node scripts/arkade-float-plan.mjs
```

`doctor` prints the wiring, whether the installed scripts are there, whether
the live config matches the expected key, and the balances of both agents.
`arkade-float-plan.mjs` prints the plan against the float as it is at that
moment.

### 5.4 Run the rounds

```
cd /root/nuri-p2p
ROUNDS=10 node scripts/arkade-roundtrip.mjs
```

Add `DRY_RUN=1` first: the preflight then runs for every round and nothing is
signed or sent, so the plan and the float can be checked before a sat moves.

```
DRY_RUN=1 ROUNDS=10 node scripts/arkade-roundtrip.mjs
```

Useful environment: `ROUNDS`, `START_ROUND`, `SEND_SATS`, `RECEIVE_UNITS`,
`PLAN_JSON`, `ROUND_TIMEOUT_MS`, `SOLVER_DIR`, `LIVE_REPO`, `AGENTS_FILE`.

One round at a time is the safer way to run it:

```
ROUNDS=1 node scripts/arkade-roundtrip.mjs
ROUNDS=1 START_ROUND=2 node scripts/arkade-roundtrip.mjs
```

The driver stops at the first round it cannot start or cannot finish, writes
what it knows into `proofs/roundtrip-summary.json`, and exits non-zero. It
never starts the next round after a failure.

### 5.5 One side at a time (no driver)

The same thing without the driver, for a single swap:

```
node scripts/arkade-side.mjs client --agent alice --direction send --amount 330
node scripts/arkade-side.mjs client --agent bob   --direction receive --amount 162800
```

`arkade-side.mjs` sets the same guard variables the fixed clients demand and
passes the client's output straight through.

## 6. The known risks

* **Stranded lock.** In a receive round the client locks USDC on Base before
  the solver funds the covenant. If the solver cannot fund, the USDC stays
  locked in the v6 contract until the timelock. Three such locks already exist
  (600,000 units in total, notes `arkade-receive-275f801f263a`,
  `arkade-receive-6e44cb4dfaa5`, `arkade-receive-8bc12a94e1ae`, refund address
  `0x01735e2D0d52C57434c1119Bb3D3e9b6574F8843`). They are out of scope here and
  are not touched: recovering them is an owner decision.
* **Stale second view.** The client script and the solver daemon keep separate
  sqlite files over the same Arkade identity. The driver checks the float in
  the view of the process that will spend it, but a claim that has not synced
  into the other view can still make a later spend fail. In a send round that
  is a refusal; in a receive round it is the strand path above.
* **Price.** The unit amounts move with the BTC price. The driver sizes each
  round from the live feed and records the quote it got; the corridor caps the
  amount at 300,000 units, which is about 600 sats of headroom above 330.
* **Operator and indexer.** The daemons log Esplora 429s and contract watcher
  disconnects. That slows balance reads and the depth and age checks (151
  confirmations, 30 s), it does not corrupt them.

## 7. The three stranded locks (out of scope)

| note | units | timelock block | state |
|---|---|---|---|
| `swaps/arkade-receive-275f801f263a.json` | 200,000 | 77,417,858 | matured, not refunded |
| `swaps/arkade-receive-6e44cb4dfaa5.json` | 200,000 | 77,428,938 | matured, not refunded |
| `swaps/arkade-receive-8bc12a94e1ae.json` | 200,000 | 77,412,970 | matured, not refunded |

600,000 units in total. The notes are not touched and no refund is sent.
`swaps/arkade-receive-7d66c4ca9f52.json` (200,000 units) is already settled.
