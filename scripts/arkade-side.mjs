// One CLI entry for either side of a round trip. Nothing here prints a private
// key, a mnemonic, a preimage or a quote secret.
//
//   node scripts/arkade-side.mjs doctor
//   node scripts/arkade-side.mjs solver  --agent alice
//   node scripts/arkade-side.mjs client  --agent bob --direction receive --amount 163448
//
// doctor  prints the wiring, what is installed, what is listening, and the
//         balances of both agents (Arkade sats and Base ETH + USDC units).
// solver  runs the pinned solver daemon for one agent, in the foreground.
// client  runs ONE swap with the installed client script, with every guard the
//         fixed clients demand set explicitly:
//           SOLVER_URL                        the other agent's solver daemon
//           NURI_AGENT                        which agent this run is
//           NURI_MIN_USDC_UNITS               send direction (BTC -> USDC): the
//                                            smallest USDC output we accept
//           NURI_MIN_SATS                     receive direction (USDC -> BTC):
//                                            the smallest sats output we accept
//           NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1
//                                            receive direction only; the fixed
//                                            client refuses without it
//
// The minimums are derived from the live price with a tolerance (default 1%),
// because the quote is the solver's, not ours. Override the tolerance with
// NURI_MIN_TOLERANCE_BPS, or set the minimum yourself with NURI_MIN_USDC_UNITS
// / NURI_MIN_SATS.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { ethers } from '/root/nuri-p2p/node_modules/ethers/lib.esm/index.js'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const WIRING_FILE = process.env.AGENTS_FILE ?? `${REPO}/scripts/arkade-agents.json`
const wiring = JSON.parse(readFileSync(WIRING_FILE, 'utf8'))
const LIVE = process.env.LIVE_REPO ?? wiring.liveRepo
const SOLVER_DIR = process.env.SOLVER_DIR ?? wiring.solverDir
const PRICE_URL = 'https://api.coinbase.com/v2/prices/BTC-USD/spot'
const TOLERANCE_BPS = Number(process.env.NURI_MIN_TOLERANCE_BPS ?? '100')

const say = (...a) => console.log(...a)
const fail = (m) => { console.error('FAILED:', m); process.exit(1) }
const argv = process.argv.slice(2)
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = argv[i + 1]
  argv.splice(i, 2)
  return v
}
const agentName = flag('agent', process.env.NURI_AGENT ?? 'alice')
const agent = wiring.agents[agentName]
if (!agent) fail(`unknown agent ${agentName}: use --agent ${Object.keys(wiring.agents).join('|')}`)
const other = Object.entries(wiring.agents).find(([n]) => n !== agentName)?.[0]
const keysFile = `${LIVE}/swaps/keys.json`
const keys = existsSync(keysFile) ? JSON.parse(readFileSync(keysFile, 'utf8')) : {}
const address = agent.evmAddress ?? (keys[agent.evmKeyName] ? new ethers.Wallet(keys[agent.evmKeyName]).address : null)

const usdcUnitsPerSat = async () => {
  if (process.env.NURI_UNITS_PER_SAT) return Number(process.env.NURI_UNITS_PER_SAT)
  const res = await fetch(PRICE_URL, { signal: AbortSignal.timeout(15000) })
  const j = await res.json()
  const usdPerBtc = Number(j?.data?.amount)
  if (!Number.isFinite(usdPerBtc) || usdPerBtc <= 0) throw new Error('the price feed gave nothing usable')
  return usdPerBtc / 100
}

const solverRpc = () => {
  const cfg = JSON.parse(readFileSync(agent.solverConfig, 'utf8'))
  return cfg?.rails?.evm?.base?.rpcUrl
}

const doctor = async () => {
  say('wiring file      ', WIRING_FILE)
  say('live repo        ', LIVE)
  say('solver checkout  ', SOLVER_DIR)
  for (const [name, a] of Object.entries(wiring.agents)) {
    say(`agent ${name}          arkade identity=${a.arkadeIdentity} evm=${a.evmAddress} key=${a.evmKeyName}`)
    say(`                   solver daemon=${a.solverUrl} config=${a.solverConfig}`)
    const script = wiring.clientScripts.send
    const installed = `${SOLVER_DIR}/${script}`
    say(`                   client script installed: ${existsSync(installed) ? 'yes' : 'NO'} (${installed})`)
    const cfgOk = existsSync(a.solverConfig)
    say(`                   solver config present: ${cfgOk ? 'yes' : 'NO'}`)
    if (cfgOk) {
      const cfg = JSON.parse(readFileSync(a.solverConfig, 'utf8'))
      const sameKey = cfg?.rails?.evm?.base?.privateKey?.toLowerCase() === (keys[a.evmKeyName] ?? '').toLowerCase()
      say(`                   config EVM key matches ${a.evmKeyName}: ${sameKey ? 'yes' : 'NO'}`)
      say(`                   corridors: ${Object.entries(cfg.corridors ?? {}).map(([k, v]) => `${k} ${v.minSats}-${v.maxSats} sats, ${v.minUnits}-${v.maxUnits} units`).join(' | ')}`)
    }
  }
  const provider = new ethers.JsonRpcProvider(solverRpc() ?? 'https://base-rpc.publicnode.com', 8453, { staticNetwork: true })
  const usdc = new ethers.Contract(wiring.contract.usdc, ['function balanceOf(address) view returns (uint256)'], provider)
  for (const [name, a] of Object.entries(wiring.agents)) {
    const eth = await provider.getBalance(a.evmAddress)
    const units = await usdc.balanceOf(a.evmAddress)
    say(`agent ${name} balances   eth=${ethers.formatEther(eth)} usdcUnits=${units.toString()}`)
  }
  const require = createRequire(`${SOLVER_DIR}/package.json`)
  const Database = require('better-sqlite3')
  for (const [name, a] of Object.entries(wiring.agents)) {
    const dbPath = `${a.solverStorage}/ark.sqlite`
    if (!existsSync(dbPath)) { say(`agent ${name} arkade      no local vtxo db at ${dbPath}`); continue }
    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db.prepare('select value, is_spent from ark_vtxos where is_spent = 0').all()
      const total = rows.reduce((a, r) => a + Number(r.value), 0)
      say(`agent ${name} arkade      identity=${a.arkadeIdentity} spendable=${total} sats in ${rows.length} coin(s) [${rows.map((r) => r.value).join(', ')}]`)
    } finally { db.close() }
  }
  const ups = await usdcUnitsPerSat().catch((e) => { say('price feed unavailable:', e.message); return null })
  if (ups) say(`price            ${(ups * 100).toFixed(2)} USD/BTC -> ${ups.toFixed(2)} USDC units per sat`)
}

const client = async () => {
  const direction = flag('direction', 'send')
  if (!['send', 'receive'].includes(direction)) fail('--direction must be send (BTC -> USDC) or receive (USDC -> BTC)')
  const solverUrl = flag('solver-url', wiring.agents[other]?.solverUrl)
  const amount = flag('amount', direction === 'send' ? '330' : '163448')
  const script = wiring.clientScripts[direction]
  const scriptPath = `${SOLVER_DIR}/${script}`
  if (!existsSync(scriptPath)) fail(`the client script is not installed: ${scriptPath}. See docs/roundtrip-run.md for the install steps.`)

  const env = { ...process.env, SOLVER_URL: solverUrl, BASE_RPC: solverRpc() ?? process.env.BASE_RPC, NURI_AGENT: agentName }
  const ups = await usdcUnitsPerSat().catch(() => null)
  const expected = direction === 'send'
    ? (ups ? Math.floor(Number(amount) * ups) : null)
    : (ups ? Math.floor(Number(amount) / ups) : null)
  const floor = (v) => Math.floor(v * (1 - TOLERANCE_BPS / 10000))
  if (direction === 'send') {
    const min = process.env.NURI_MIN_USDC_UNITS ?? (expected === null ? null : String(floor(expected)))
    if (!min) fail('cannot set NURI_MIN_USDC_UNITS without the price feed. Set NURI_MIN_USDC_UNITS=<units> yourself and re-run.')
    env.NURI_MIN_USDC_UNITS = String(min)
    say(`client send: ${amount} sats, expected >= ${expected ?? '?'} USDC units, refusing below ${min} units`)
  } else {
    const min = process.env.NURI_MIN_SATS ?? (expected === null ? null : String(floor(expected)))
    if (!min) fail('cannot set NURI_MIN_SATS without the price feed. Set NURI_MIN_SATS=<sats> yourself and re-run.')
    env.NURI_MIN_SATS = String(min)
    env.NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE = '1'
    say(`client receive: ${amount} USDC units, expected >= ${expected ?? '?'} sats, refusing below ${min} sats`)
  }
  say(`running ${scriptPath} ${amount} (agent ${agentName}, solver ${solverUrl})`)
  const child = spawn('node', ['--experimental-eventsource', script, String(amount)], { cwd: SOLVER_DIR, env, stdio: 'inherit' })
  child.on('close', (code) => process.exit(code ?? 1))
}

const solver = () => {
  if (!existsSync(agent.solverConfig)) fail(`no solver config at ${agent.solverConfig}. Run scripts/arkade-solver-configs.mjs first.`)
  say(`solver daemon for ${agentName}: SOLVER_CONFIG=${agent.solverConfig}, cwd ${SOLVER_DIR}`)
  const child = spawn('node', ['--experimental-eventsource', 'packages/solver-app/dist/cli.js', 'serve'], {
    cwd: SOLVER_DIR,
    env: { ...process.env, SOLVER_CONFIG: agent.solverConfig },
    stdio: 'inherit',
  })
  child.on('close', (code) => process.exit(code ?? 1))
}

const command = argv.shift()
if (command === 'doctor') await doctor()
else if (command === 'client') await client()
else if (command === 'solver') solver()
else fail('usage: arkade-side.mjs doctor | client --agent <name> --direction send|receive [--amount n] | solver --agent <name>')
