// Float arithmetic for the round trips. READ ONLY: it reads the balances, it
// never signs, sends or funds anything.
//
//   node scripts/arkade-float-plan.mjs                 the balanced plan
//   PLAN=inherited node scripts/arkade-float-plan.mjs   the plan that was inherited
//   ROUNDS=4 node scripts/arkade-float-plan.mjs
//
// It prints, for the plan in scripts/arkade-roundtrip.mjs:
//   * the float: Arkade sats per identity, USDC units and ETH per EVM address
//   * the per-round amounts and what each round drains
//   * how many rounds the float supports with no top-up at all
//   * the minimum top-up for the requested number of rounds
//
// The Arkade model follows the SDK's spend rule: coins are taken by expiry and
// then largest value first, and the change must be 0 or at least the dust
// amount (330 sats). A change below the dust is unspendable, so a spend that
// would leave one fails instead of quietly losing sats.
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const WIRING_FILE = process.env.AGENTS_FILE ?? `${REPO}/scripts/arkade-agents.json`
const wiring = JSON.parse(readFileSync(WIRING_FILE, 'utf8'))
const LIVE = process.env.LIVE_REPO ?? wiring.liveRepo
const SOLVER_DIR = process.env.SOLVER_DIR ?? wiring.solverDir
const require = createRequire(`${SOLVER_DIR}/package.json`)
const Database = require('better-sqlite3')
const ROUNDS = Number(process.env.ROUNDS ?? '10')
const DUST_SATS = Number(process.env.DUST_SATS ?? '330')
const SEND_SATS = Number(process.env.SEND_SATS ?? '330')
// Gas, from the txs of the earlier real rounds: approve ~52k, lock 78k, claim
// 55k gas at the observed 5.5-6.0M wei per gas on Base.
const GAS = { approve: 52000, lock: 78285, claim: 54768, weiPerGas: 6000000 }
const GAS_LOCK = ((GAS.approve + GAS.lock) * GAS.weiPerGas) / 1e18
const GAS_CLAIM = (GAS.claim * GAS.weiPerGas) / 1e18
const nEth = (v) => `${(v * 1e9).toFixed(0)} nETH`

const AGENTS = Object.entries(wiring.agents).map(([name, a]) => ({ name, ...a }))
const say = (...a) => console.log(...a)

const coinsOf = (dbPath) => {
  if (!existsSync(dbPath)) return null
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.prepare('select value, is_spent, expires_at from ark_vtxos').all()
      .filter((r) => !r.is_spent)
      .map((r) => ({ value: Number(r.value), expiresAt: r.expires_at ?? null }))
  } finally { db.close() }
}
const clientDb = (a) => `${LIVE}/swaps/arkade-${a.arkadeIdentity}.sqlite`
const solverDb = (a) => `${a.solverStorage}/ark.sqlite`

// The SDK's spend rule. Returns null when the spend cannot be made without
// leaving an unspendable change.
const spend = (coins, amount) => {
  const order = [...coins].sort((x, y) => {
    const ex = x.expiresAt ?? '9999'
    const ey = y.expiresAt ?? '9999'
    if (ex !== ey) return ex < ey ? -1 : 1
    return y.value - x.value
  })
  const picked = []
  let total = 0
  while (total < amount) {
    const next = order.find((c) => !picked.includes(c))
    if (!next) return null
    picked.push(next)
    total += next.value
  }
  let change = total - amount
  if (change > 0 && change < DUST_SATS) {
    // One more coin may push the change over the dust line.
    const next = order.find((c) => !picked.includes(c))
    if (!next) return null
    picked.push(next)
    total += next.value
    change = total - amount
    if (change > 0 && change < DUST_SATS) return null
  }
  // The change comes back as a new coin of the same identity.
  const earliest = picked.map((c) => c.expiresAt ?? '9999').sort()[0]
  const remaining = order.filter((c) => !picked.includes(c))
  if (change > 0) remaining.push({ value: change, expiresAt: earliest === '9999' ? null : earliest })
  return { remaining, change }
}

const usdPerBtc = async () => {
  const res = await fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot', { signal: AbortSignal.timeout(15000) })
  const j = await res.json()
  return Number(j?.data?.amount)
}

// The balanced plan: a four round cycle that leaves every balance where it
// started. Both directions, both agents as the RFQ client twice per cycle.
const CYCLE = [
  { dir: 'send', client: 'alice' },
  { dir: 'receive', client: 'bob' },
  { dir: 'send', client: 'bob' },
  { dir: 'receive', client: 'alice' },
]
// The plan that was inherited with the first driver: odd rounds are BTC ->
// USDC with alice as the client, even rounds are USDC -> BTC with bob as the
// client. It is kept here to show what it costs against the same float.
const INHERITED = [
  { dir: 'send', client: 'alice' },
  { dir: 'receive', client: 'bob' },
]

const main = async () => {
  const price = await usdPerBtc()
  const ups = price / 100 // USDC units per sat
  const unitsFor = (sats) => BigInt(Math.floor(sats * ups))
  const satsFor = (units) => Math.floor(Number(units) / ups)

  const provider = new ethers.JsonRpcProvider('https://base-rpc.publicnode.com', 8453, { staticNetwork: true })
  const usdc = new ethers.Contract(wiring.contract.usdc, ['function balanceOf(address) view returns (uint256)'], provider)
  const evm = {}
  for (const a of AGENTS) {
    evm[a.name] = {
      eth: Number(ethers.formatEther(await provider.getBalance(a.evmAddress))),
      usdc: Number((await usdc.balanceOf(a.evmAddress)).toString()),
    }
  }
  const ark = {}
  for (const a of AGENTS) {
    ark[a.name] = {
      identity: a.arkadeIdentity,
      clientView: coinsOf(clientDb(a)) ?? [],
      solverView: coinsOf(solverDb(a)) ?? [],
    }
  }
  const sum = (c) => c.reduce((x, y) => x + y.value, 0)

  say('== float at', new Date().toISOString())
  say(`price ${price} USD/BTC -> ${ups.toFixed(4)} USDC units per sat`)
  for (const a of AGENTS) {
    say(`agent ${a.name}: arkade identity ${ark[a.name].identity}`)
    say(`  arkade sats   client view ${sum(ark[a.name].clientView)} [${ark[a.name].clientView.map((c) => c.value).join(', ')}]`)
    say(`  arkade sats   solver view ${sum(ark[a.name].solverView)} [${ark[a.name].solverView.map((c) => c.value).join(', ')}]`)
    say(`  evm ${a.evmAddress}: ${evm[a.name].usdc} USDC units, ${evm[a.name].eth.toFixed(18)} ETH`)
  }

  const cycle = process.env.PLAN === 'inherited' ? INHERITED : CYCLE
  const plan = process.env.PLAN_JSON
    ? JSON.parse(process.env.PLAN_JSON)
    : Array.from({ length: ROUNDS }, (_, i) => cycle[i % cycle.length])

  // The simulation. The Arkade state is per IDENTITY, and each identity has
  // two views of it: the client script's sqlite (arkade-<role>.sqlite) and the
  // solver daemon's sqlite (its storage dir). A coin spent through one view
  // leaves the other view stale until it syncs from the operator, so the two
  // views are tracked separately. A claim lands in the view of the process
  // that claimed it.
  const ident = (name) => AGENTS.find((a) => a.name === name).arkadeIdentity
  const startState = () => {
    const state = {}
    for (const a of AGENTS) {
      const identity = a.arkadeIdentity
      state[identity] = {
        clientView: [...ark[a.name].clientView],
        solverView: [...ark[a.name].solverView],
        evm: { eth: evm[a.name].eth, usdc: evm[a.name].usdc },
        agent: a.name,
      }
    }
    return state
  }

  // One pass over the plan. With allowTopUp, a shortfall is covered at the
  // moment it happens, which is what makes the accumulated top-up minimal.
  const simulate = (allowTopUp) => {
    const state = startState()
    const topUps = {}
    const rows = []
    const addTopUp = (identity, kind, amount) => {
      const key = `${identity}.${kind}`
      topUps[key] = (topUps[key] ?? 0) + amount
    }
    for (let i = 0; i < plan.length;) {
      const step = plan[i]
      const round = i + 1
      let tries = 0
      const client = step.client
      const solver = AGENTS.find((a) => a.name !== client).name
      const C = state[ident(client)]
      const S = state[ident(solver)]
      const row = { round, dir: step.dir, client, solver }
      let fail = null
      const needEth = (who, need) => (who.evm.eth < need ? need - who.evm.eth : 0)
      if (step.dir === 'send') {
        // client funds the covenant (Arkade sats), solver locks USDC, solver
        // claims the Arkade side, client claims the USDC.
        const units = unitsFor(SEND_SATS)
        const funding = spend(C.clientView, SEND_SATS)
        const shortEth = Math.max(needEth(S, GAS_LOCK), needEth(C, GAS_CLAIM))
        const shortUsdc = S.evm.usdc < Number(units) ? Number(units) - S.evm.usdc : 0
        if (!funding) fail = `${client} cannot fund ${SEND_SATS} sats without an unspendable change`
        else if (shortUsdc > 0) fail = `${solver} has ${S.evm.usdc} USDC units < ${units} to lock`
        else if (shortEth > 0) fail = `${shortEth === needEth(S, GAS_LOCK) ? solver : client} is ${shortEth.toFixed(12)} ETH short for gas`
        else {
          C.clientView = funding.remaining
          C.evm.usdc += Number(units)
          S.evm.usdc -= Number(units)
          S.evm.eth -= GAS_LOCK
          C.evm.eth -= GAS_CLAIM
          S.solverView.push({ value: SEND_SATS, expiresAt: null })
          row.sats = SEND_SATS
          row.units = Number(units)
          row.arkadeFrom = `${client} -${SEND_SATS} sats`
          row.arkadeTo = `${solver} +${SEND_SATS} sats`
          row.usdcFrom = `${solver} -${units} units`
          row.usdcTo = `${client} +${units} units`
          row.ethFrom = `${solver} -${nEth(GAS_LOCK)} (approve+lock), ${client} -${nEth(GAS_CLAIM)} (claim)`
        }
      } else {
        // client locks USDC, solver funds the covenant, client claims the Arkade
        // side, solver claims the USDC.
        const units = BigInt(Math.ceil(SEND_SATS * ups))
        const covenantSats = satsFor(units)
        const funding = spend(S.solverView, covenantSats)
        const shortEth = Math.max(needEth(C, GAS_LOCK), needEth(S, GAS_CLAIM))
        const shortUsdc = C.evm.usdc < Number(units) ? Number(units) - C.evm.usdc : 0
        const shortSats = !funding && sum(S.solverView) < covenantSats ? covenantSats - sum(S.solverView) : 0
        if (!funding) fail = `${solver} cannot fund ${covenantSats} sats without an unspendable change`
        else if (shortUsdc > 0) fail = `${client} has ${C.evm.usdc} USDC units < ${units} to lock`
        else if (shortEth > 0) fail = `${shortEth === needEth(C, GAS_LOCK) ? client : solver} is ${shortEth.toFixed(12)} ETH short for gas`
        else {
          S.solverView = funding.remaining
          C.evm.usdc -= Number(units)
          S.evm.usdc += Number(units)
          C.evm.eth -= GAS_LOCK
          S.evm.eth -= GAS_CLAIM
          C.clientView.push({ value: covenantSats, expiresAt: null })
          row.sats = covenantSats
          row.units = Number(units)
          row.arkadeFrom = `${solver} -${covenantSats} sats`
          row.arkadeTo = `${client} +${covenantSats} sats`
          row.usdcFrom = `${client} -${units} units`
          row.usdcTo = `${solver} +${units} units`
          row.ethFrom = `${client} -${nEth(GAS_LOCK)} (approve+lock), ${solver} -${nEth(GAS_CLAIM)} (claim)`
        }
        void shortSats
      }
      row.balanceAfter = Object.fromEntries(AGENTS.map((a) => [a.name, {
        arkadeClientViewSats: sum(state[a.arkadeIdentity].clientView),
        arkadeSolverViewSats: sum(state[a.arkadeIdentity].solverView),
        usdcUnits: state[a.arkadeIdentity].evm.usdc,
        eth: Number(state[a.arkadeIdentity].evm.eth.toFixed(12)),
      }]))
      if (fail) {
        tries++
        if (!allowTopUp || tries > 1) { row.fail = fail; rows.push(row); break }
        // Cover the shortfall and run the round again, so the total top-up is
        // the minimum that lets the whole plan through.
        const shortUsdc = step.dir === 'send'
          ? Math.max(0, Number(unitsFor(SEND_SATS)) - S.evm.usdc)
          : Math.max(0, Number(BigInt(Math.ceil(SEND_SATS * ups))) - C.evm.usdc)
        const shortEth = Math.max(needEth(S, GAS_LOCK), needEth(C, GAS_CLAIM))
        const shortSats = step.dir === 'receive' ? Math.max(0, satsFor(BigInt(Math.ceil(SEND_SATS * ups))) - sum(S.solverView)) : 0
        if (shortUsdc > 0) {
          const who = step.dir === 'send' ? S : C
          who.evm.usdc += shortUsdc
          addTopUp(who.agent, 'usdcUnits', shortUsdc)
        }
        if (shortEth > 0) {
          const who = step.dir === 'send' ? (needEth(S, GAS_LOCK) > 0 ? S : C) : (needEth(C, GAS_LOCK) > 0 ? C : S)
          who.evm.eth += shortEth
          addTopUp(who.agent, 'eth', shortEth)
        }
        if (shortSats > 0) {
          S.solverView.push({ value: shortSats, expiresAt: null })
          addTopUp(S.agent, 'sats', shortSats)
        }
        row.topUp = { usdcUnits: shortUsdc, eth: shortEth, sats: shortSats }
        continue // the same round, with the float covered
      }
      rows.push(row)
      i++
    }
    return { rows, topUps, state }
  }

  const dry = simulate(false)
  const say0 = dry.rows
  say('\n== plan (send = BTC -> USDC, receive = USDC -> BTC)')
  say('round dir      client  solver  sats  usdc units   arkade drain          usdc drain                 eth drain')
  for (const r of say0) {
    if (r.fail) { say(`${String(r.round).padEnd(5)} ${r.dir.padEnd(9)} ${r.client.padEnd(7)} ${r.solver.padEnd(7)} STOPPED: ${r.fail}`); continue }
    say(`${String(r.round).padEnd(5)} ${r.dir.padEnd(9)} ${r.client.padEnd(7)} ${r.solver.padEnd(7)} ${String(r.sats).padEnd(5)} ${String(r.units).padEnd(12)} ${(r.arkadeFrom + ' / ' + r.arkadeTo).padEnd(20)} ${(r.usdcFrom + ' / ' + r.usdcTo).padEnd(25)} ${r.ethFrom}`)
  }
  const completed = dry.rows.filter((r) => !r.fail)
  const stopped = dry.rows.find((r) => r.fail)
  say(`\nrounds the float supports with no top-up: ${completed.length}${stopped ? ` (stopped at round ${stopped.round}: ${stopped.fail})` : ''}`)

  const wet = simulate(true)
  say('\n== minimum top-up for ' + ROUNDS + ' rounds on this plan')
  if (!Object.keys(wet.topUps).length) say('  nothing: the float covers the whole plan')
  for (const [k, v] of Object.entries(wet.topUps)) {
    const [who, kind] = k.split('.')
    const a = AGENTS.find((x) => x.name === who)
    say(`  ${who}: ${kind === 'eth' ? `${v.toFixed(12)} ETH` : `${v} ${kind}`}${kind === 'usdcUnits' ? ` to ${a.evmAddress}` : kind === 'sats' ? ` to the ${a.arkadeIdentity} Arkade identity` : ''}`)
  }
  say('ending balances (simulated):')
  for (const a of AGENTS) {
    const b = wet.state[a.arkadeIdentity]
    say(`  ${a.name} (identity ${a.arkadeIdentity}): client view ${sum(b.clientView)} sats, solver view ${sum(b.solverView)} sats, ${b.evm.usdc} USDC units, ${b.evm.eth.toFixed(12)} ETH`)
  }
  say(`  (gas estimate: approve+lock ${nEth(GAS_LOCK)}, claim ${nEth(GAS_CLAIM)} at ${GAS.weiPerGas} wei per gas)`)
}
await main()
