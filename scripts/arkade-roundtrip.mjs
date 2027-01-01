// Round-trip driver: alternating Arkade <-> Base USDC swaps between two
// agents, alice and bob, each with its own solver daemon and its own EVM key.
//
//   alice: Arkade identity "client" + MAKER_EVM_KEY, solver daemon on :8899
//   bob:   Arkade identity "solver" + TAKER_EVM_KEY, solver daemon on :8898
//   (scripts/arkade-agents.json is the wiring; nothing secret is in the repo.)
//
// The swap logic lives in the two client scripts. This driver only sequences
// them, checks the float BEFORE each round, and collects receipt-backed
// evidence into proofs/roundtrip-<n>-<client>.json plus proofs/roundtrip-summary.json.
//
// Direction semantics, because they decide which float pays what:
//   send    (BTC -> USDC): the RFQ client funds the Arkade covenant with its
//           Arkade sats; the solver locks USDC on Base; the client claims the
//           USDC, the solver claims the Arkade side.
//   receive (USDC -> BTC): the RFQ client locks USDC on Base; the SOLVER funds
//           the Arkade covenant; the client claims the Arkade side, the solver
//           claims the USDC.
//
// The default plan is float-balanced: a four round cycle that returns every
// balance to where it started, so ten rounds do not drain either float.
//   r1 send   client alice   r2 receive client bob
//   r3 send   client bob     r4 receive client alice
// The cycle repeats. See docs/roundtrip-run.md for the arithmetic.
//
// The driver refuses to start a round it cannot finish, stops at the first
// refusal or failed receipt, and never starts the next round after a failure.
// A live lock on the v6 contract after a failure is a STRANDED LOCK: the
// driver records the note, the key, the timelock block and the units, and
// stops. It never refunds on its own.
//
// usage: node scripts/arkade-roundtrip.mjs
// env: ROUNDS=10 START_ROUND=1 PLAN_JSON='[...]' SEND_SATS=330 RECEIVE_UNITS=
//      SOLVER_DIR=/root/arkade-solver LIVE_REPO=/root/nuri-p2p
//      AGENTS_FILE=scripts/arkade-agents.json ROUND_TIMEOUT_MS=2700000
//      LOCK_GAS_EST=0.0008 CLAIM_GAS_EST=0.00035 USDC_MARGIN_BPS=200 RECEIVE_PAD_BPS=150
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, createWriteStream, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'
import { project, roundPeer } from './arkade-float-model.mjs'
import { arkadeFinalityPolicy, locked, safeMessage, swap, USDC, V6 } from '../src/arkade-safety.mjs'
import { relayUrl } from '../src/arkade-open-rfq.mjs'

// The evidence harness pins the expected peer after broadcasting.
// Standalone --open clients can choose freely among all eligible bids.
const OPEN = process.argv.includes('--open')
if (OPEN && !process.argv.includes('--fund') && process.env.DRY_RUN !== '1')
  throw new Error('use DRY_RUN=1 for preflight, or --open --fund for a live round')
if (process.argv.includes('--fund') && !OPEN) throw new Error('--fund requires --open')
const prefix = OPEN ? `roundtrip-open-${Date.now()}-${process.pid}` : 'roundtrip'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const WIRING_FILE = process.env.AGENTS_FILE ?? `${REPO}/scripts/arkade-agents.json`
const wiring = JSON.parse(readFileSync(WIRING_FILE, 'utf8'))
const LIVE = process.env.LIVE_REPO ?? wiring.liveRepo
const SOLVER_DIR = process.env.SOLVER_DIR ?? wiring.solverDir
const ROUNDS = Number(process.env.ROUNDS ?? (OPEN ? '1' : '10'))
const START_ROUND = Number(process.env.START_ROUND ?? '1')
const SEND_SATS = Number(process.env.SEND_SATS ?? '330')
const ROUND_TIMEOUT_MS = Number(process.env.ROUND_TIMEOUT_MS ?? '2700000')
// Gas for the Base side: an ERC20 approval and the v6 lock on the side that
// locks, the v6 claim on the side that claims. The estimate follows the live
// base fee, because the clients pay baseFee x 2 plus a tip.
const GAS = { approve: 52000, lock: 78285, claim: 54768 }
const LOCK_GAS_EST = process.env.LOCK_GAS_EST ?? null
const CLAIM_GAS_EST = process.env.CLAIM_GAS_EST ?? null
const USDC_MARGIN_BPS = Number(process.env.USDC_MARGIN_BPS ?? '200')
const PRICE_URL = 'https://api.coinbase.com/v2/prices/BTC-USD/spot'
const LOG_DIR = `${LIVE}/swaps/roundtrip-logs`
const require = createRequire(`${SOLVER_DIR}/package.json`)
const Database = require('better-sqlite3')
const say = (...a) => console.log(new Date().toISOString(), ...a)

const AGENTS = Object.fromEntries(Object.entries(wiring.agents).map(([name, a]) => [name, {
  ...a,
  url: a.solverUrl,
  clientDb: `${LIVE}/swaps/arkade-${a.arkadeIdentity}.sqlite`,
  solverDb: `${a.solverStorage}/ark.sqlite`,
}]))
const agentNames = Object.keys(AGENTS)

// The plan. One cycle, repeated: the four rounds together leave every Arkade
// and USDC balance where it started, so the float is not the limit for a
// balanced run. Both directions are exercised and both agents are the RFQ
// client twice per cycle.
const CYCLE = [
  { dir: 'send', client: 'alice' },
  { dir: 'receive', client: 'bob' },
  { dir: 'send', client: 'bob' },
  { dir: 'receive', client: 'alice' },
]
const plan = process.env.PLAN_JSON
  ? JSON.parse(process.env.PLAN_JSON)
  : Array.from({ length: ROUNDS }, (_, i) => CYCLE[i % CYCLE.length])
if (plan.length < ROUNDS && !process.env.PLAN_JSON) throw new Error('the plan is shorter than ROUNDS')

// Refuse a stale installed client before it can silently ignore --open.
async function openSettings(client, solver, dir) {
  if (!rpcUrlOf(client) || !rpcUrlOf(solver)) throw new Error('missing Base RPC config')
  const src = dir === 'send' ? 'arkade-client' : 'arkade-receive'
  const installed = readFileSync(`${SOLVER_DIR}/${wiring.clientScripts[dir]}`)
  if (!installed.equals(readFileSync(`${REPO}/scripts/${src}.mjs`)) ||
      !readFileSync(`${SOLVER_DIR}/nuri-open-rfq.mjs`).equals(readFileSync(`${REPO}/scripts/arkade-open-rfq.mjs`)))
    throw new Error('installed open client differs from this checkout')
  const { deriveNostrIdentity } = await import(SOLVER_DIR + '/packages/solver-transport/dist/relay/nostr.js')
  const config = JSON.parse(readFileSync(AGENTS[solver].solverConfig, 'utf8'))
  const { pubkey } = deriveNostrIdentity(config.rails.arkade.mnemonic, true)
  if (process.env.SOLVER_NOSTR_PUBKEY !== undefined && process.env.SOLVER_NOSTR_PUBKEY !== pubkey)
    throw new Error('selected solver differs from the round peer')
  return { SOLVER_NOSTR_PUBKEY: pubkey, NOSTR_RELAY: relayUrl(process.env.NOSTR_RELAY),
    SOLVER_CONFIG: AGENTS[client].solverConfig }
}

const rpcUrlOf = (name) => {
  try { return JSON.parse(readFileSync(AGENTS[name].solverConfig, 'utf8'))?.rails?.evm?.base?.rpcUrl } catch { return null }
}
const provider = new ethers.JsonRpcProvider(rpcUrlOf('alice') ?? 'https://base-rpc.publicnode.com', 8453, { staticNetwork: true })
const usdc = new ethers.Contract(wiring.contract.usdc, ['function balanceOf(address) view returns (uint256)'], provider)
mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 })
mkdirSync(`${REPO}/proofs`, { recursive: true })

// Spendable Arkade sats, read from the sqlite that the spender itself uses:
// the client script keeps its own identity in arkade-<role>.sqlite, the solver
// daemon keeps its own in the storage dir of its config.
const arkadeCoins = (dbPath) => {
  if (!existsSync(dbPath)) return null
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.prepare('select value, is_spent, expires_at from ark_vtxos').all()
      .filter((r) => !r.is_spent)
      .map((r) => ({ value: Number(r.value), expiresAt: r.expires_at ?? null }))
  } finally { db.close() }
}
const arkadeSpendable = (name, side) => {
  const a = AGENTS[name]
  const coins = arkadeCoins(side === 'client' ? a.clientDb : a.solverDb)
  if (!coins) return null
  return { sats: coins.reduce((x, y) => x + y.value, 0), coins }
}

const evmBalances = async (name) => {
  const a = AGENTS[name]
  return {
    eth: ethers.formatEther(await provider.getBalance(a.evmAddress)),
    usdcUnits: (await usdc.balanceOf(a.evmAddress)).toString(),
  }
}
const snapshot = async () => {
  const out = {}
  for (const n of agentNames) {
    out[n] = {
      evm: await evmBalances(n),
      arkade: {
        clientView: arkadeSpendable(n, 'client'),
        solverView: arkadeSpendable(n, 'solver'),
      },
    }
  }
  return out
}
const compact = (s) => Object.fromEntries(Object.entries(s).map(([n, v]) => [n, {
  evmEth: v.evm.eth,
  evmUsdcUnits: v.evm.usdcUnits,
  arkadeClientViewSats: v.arkade.clientView?.sats ?? null,
  arkadeSolverViewSats: v.arkade.solverView?.sats ?? null,
}]))

// Price only sizes the preflight; the quote is always the solver's.
let unitsPerSat = null
const priceUnitsPerSat = async () => {
  try {
    const res = await fetch(PRICE_URL, { signal: AbortSignal.timeout(15000) })
    const j = await res.json()
    const usdPerBtc = Number(j?.data?.amount)
    if (Number.isFinite(usdPerBtc) && usdPerBtc > 0) {
      unitsPerSat = usdPerBtc / 100
      say('price', usdPerBtc, 'USD/BTC ->', unitsPerSat.toFixed(4), 'USDC units per sat')
    }
  } catch (e) { say('price feed unavailable:', e.message) }
  if (!unitsPerSat) throw new Error('no price: the preflight cannot size the round')
  return unitsPerSat
}

const runClient = (round, dir, amount, clientName, solverName, env, onSpawn) => new Promise((resolve) => {
  const script = wiring.clientScripts[dir]
  const logFile = `${LOG_DIR}/${OPEN ? prefix : 'round'}-${round}-${clientName}.log`
  const args = ['--experimental-eventsource', script, String(amount)]
  if (OPEN) args.push('--open', '--fund')
  say(`round ${round}: node ${args.join(' ')} (cwd ${SOLVER_DIR}, solver ${AGENTS[solverName].url}) -> ${logFile}`)
  const child = spawn(process.execPath, args, {
    cwd: SOLVER_DIR,
    env: { ...process.env, ...(OPEN ? { BASE_RPC: rpcUrlOf(clientName) } : {}), SOLVER_URL: AGENTS[solverName].url, NURI_AGENT: clientName, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const out = createWriteStream(logFile)
  onSpawn?.(child)
  let tail = ''
  const onData = (d) => { process.stdout.write(d); out.write(d); tail = (tail + d.toString()).slice(-8000) }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const timer = setTimeout(() => { say(`round ${round}: TIMEOUT after ${ROUND_TIMEOUT_MS}ms, killing the client`); child.kill('SIGKILL') }, ROUND_TIMEOUT_MS)
  child.on('close', (code) => {
    clearTimeout(timer)
    out.end(() => resolve({ code, logFile, tail, child }))
  })
})

// The note is written BEFORE any funds move. Watching it is the only place
// where the quoted terms are visible before the round is committed.
const watchNote = (dir, since, onNote, ownOpenId) => {
  const pattern = dir === 'send' ? /^arkade-swap-[0-9a-f]{12}\.json$/ : /^arkade-receive-[0-9a-f]{12}\.json$/
  const scan = () => {
    try {
      for (const f of readdirSync(`${LIVE}/swaps`)) {
        if (!pattern.test(f)) continue
        const full = `${LIVE}/swaps/${f}`
        if (since.has(f)) continue
        const note = JSON.parse(readFileSync(full, 'utf8'))
        if (OPEN && (!ownOpenId() || note.openRfq?.open?.id !== ownOpenId())) continue
        since.add(f)
        onNote(note, full)
      }
    } catch { /* the swaps dir is read while the client writes; a miss is retried */ }
  }
  const timer = setInterval(scan, 500)
  return () => { clearInterval(timer); if (OPEN) scan() }
}

const solverRow = (solverName, dir, paymentHash) => {
  const table = dir === 'send' ? 'send_evm_swap' : 'receive_evm_swap'
  const db = new Database(`${AGENTS[solverName].solverStorage}/swaps.sqlite`, { readonly: true })
  try {
    const row = db.prepare(`select * from ${table} where payment_hash = ?`).get(paymentHash)
    if (!row) return null
    const events = db.prepare(`select at, from_state, to_state, detail from ${table}_event where swap_id = ? order by id`).all(row.id)
      .map((e) => ({ at: new Date(e.at * 1000).toISOString(), from: e.from_state, to: e.to_state, detail: e.detail }))
    if (OPEN) {
      // Only public transaction identifiers and state transitions leave the
      // private store. In particular do not serialize raw claim progress.
      const fields = ['rfq_id', 'payment_hash', 'provider_pubkey', 'evm_lock_txid', 'evm_claim_txid',
        'evm_refund_txid', 'fund_ark_txid', 'claim_ark_txid', 'refund_ark_txid', 'refund_outcome']
      return { id: row.id, finalState: row.state, row: Object.fromEntries(fields.map(k => [k, row[k]])),
        events: events.map(({ at, from, to }) => ({ at, from, to })) }
    }
    const { preimage, ...rest } = row
    return {
      id: row.id, finalState: row.state, failureReason: row.failure_reason ?? null,
      row: rest, events,
      preimageMatchesPaymentHash: preimage
        ? require('node:crypto').createHash('sha256').update(Buffer.from(String(preimage).replace(/^0x/, ''), 'hex')).digest('hex') === paymentHash
        : null,
    }
  } finally { db.close() }
}

const receipt = async (hash, event, paymentHash) => {
  if (!hash) return null
  const r = await provider.getTransactionReceipt(hash).catch(() => null)
  if (!r) return { tx: hash, status: null, note: 'receipt unavailable' }
  if (OPEN && !r.logs.some(log => log.address.toLowerCase() === V6.toLowerCase() &&
      log.topics[0] === swap.getEvent(event).topicHash && log.topics[1] === '0x' + paymentHash))
    return { tx: hash, status: null, note: 'missing v6 event for this payment hash' }
  return { tx: hash, status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString(), from: r.from }
}

// A live entry in swaps(key) means the v6 contract still holds that swap: it
// was neither claimed nor refunded. That is a stranded lock.
const strandedState = async (note) => {
  if (!note?.evmSwapKey) return null
  try {
    const live = await locked(provider, note.evmSwapKey)
    if (!live) return null
    return {
      live: true, evmSwapKey: note.evmSwapKey, evmAmount: note.evmAmount ?? null,
      toAmountSats: note.toAmountSats ?? null, evmTimeoutBlock: note.evmTimeoutBlock ?? null,
      refundLocktime: note.refundLocktime ?? null, evmRefundAddress: note.evmRefundAddress ?? null,
      evmClaimAddress: note.evmClaimAddress ?? null, contract: wiring.contract.erc20swapV6,
      note: 'the lock is live in the v6 contract; it stays until the timelock lets it be refunded, or until the owner authorises a recovery',
    }
  } catch { return { live: null, error: 'v6 lock state unavailable' } }
}

const refusalFrom = (tail) => {
  const lines = tail.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('FAILED:'))
  return lines.length ? lines[lines.length - 1] : null
}

const main = async () => {
  const startedAt = new Date().toISOString()
  const summary = {
    what: 'Arkade <-> Base USDC round trips with a separate requester and solver per step',
    startedAt, repo: REPO, liveRepo: LIVE,
    setup: {
      plan, roundsPlanned: ROUNDS, sendSats: SEND_SATS,
      transport: OPEN ? 'Nostr open RFQ 24860, sealed bids and directed close 24859' : 'loopback HTTP POST /v1/swap only; no Nostr relay, no public relay',
      contract: wiring.contract.erc20swapV6, usdc: wiring.contract.usdc,
      clientScripts: ['nuri-swap.mjs (send, BTC -> USDC)', 'nuri-receive.mjs (receive, USDC -> BTC)'],
      agents: Object.fromEntries(agentNames.map((n) => [n, {
        arkadeIdentity: AGENTS[n].arkadeIdentity, evm: AGENTS[n].evmAddress, key: AGENTS[n].evmKeyName,
        solverUrl: AGENTS[n].url, config: AGENTS[n].solverConfig.replace(LIVE, '<live repo>'),
        storage: AGENTS[n].solverStorage.replace(LIVE, '<live repo>'),
      }])),
    },
    rounds: [], balances: {}, firstFailure: null, stranded: null,
  }
  summary.balances.start = compact(await snapshot())
  say('balances at start', JSON.stringify(summary.balances.start))
  const seenHashes = new Set()
  const proofsBefore = new Set(readdirSync(`${LIVE}/proofs`))
  const notesBefore = new Set(readdirSync(`${LIVE}/swaps`))

  for (let round = START_ROUND; round <= ROUNDS; round++) {
    const step = plan[round - 1]
    const dir = step?.dir
    const clientName = step?.client
    const solverName = step && roundPeer(agentNames, step)
    const record = { round, direction: dir, client: clientName, solver: solverName, status: 'not-started' }
    say(`--- round ${round}: ${dir ?? 'no plan entry'} (${dir === 'send' ? 'BTC -> USDC' : 'USDC -> BTC'}), ${clientName ?? '?'} is the RFQ client, ${solverName ?? '?'} solves`)

    let note = null
    let noteFile = null
    const stopRound = async (reason, extra = {}) => {
      if (OPEN && note?.evmSwapKey && record.lockLive === undefined) {
        const state = await strandedState(note)
        record.lockLive = state ? state.live : false
        if (state?.live) summary.stranded = { round, client: clientName, solver: solverName, ...state }
      }
      record.status = record.status === 'completed' ? record.status : 'failed'
      record.failure = { reason, ...extra }
      summary.rounds.push(record)
      summary.firstFailure = { round, direction: dir, client: clientName, solver: solverName, reason, ...extra }
      summary.balances.atFailure = await snapshot().then(compact).catch(() => null)
      return false
    }
    if (!step) { await stopRound('the plan has no entry for this round'); break }
    if (!solverName) { await stopRound('choose a distinct configured solver for this round'); break }

    // ---- preflight: nothing is signed or sent before this passes -------
    let openEnv
    if (dir === 'receive') {
      try { record.arkadePolicy = arkadeFinalityPolicy(process.env) }
      catch (error) { await stopRound(safeMessage(error)); break }
    }
    if (OPEN) {
      if (!['send', 'receive'].includes(dir) ||
          wiring.contract.erc20swapV6 !== V6 || wiring.contract.usdc.toLowerCase() !== USDC) {
        await stopRound('invalid open plan or contract')
        break
      }
      try { openEnv = await openSettings(clientName, solverName, dir) }
      catch { await stopRound('open deployment, relay, peer or receive policy check failed'); break }
    }
    const ups = await priceUnitsPerSat()
    const tip = await provider.getBlock('latest')
    const weiPerGas = Number(tip.baseFeePerGas) * 2
    const lockGasEst = LOCK_GAS_EST ? Number(LOCK_GAS_EST) : ((GAS.approve + GAS.lock) * weiPerGas * 1.5) / 1e18
    const claimGasEst = CLAIM_GAS_EST ? Number(CLAIM_GAS_EST) : (GAS.claim * weiPerGas * 1.5) / 1e18
    const expectedUnits = Math.floor(SEND_SATS * ups)
    // The solver converts the USDC amount back to sats and refuses anything
    // below the corridor floor, so the amount needs a cushion: a price tick
    // between this read and the solver's check would otherwise land just
    // under SEND_SATS and come back as amount_out_of_range.
    const receivePadBps = Number(process.env.RECEIVE_PAD_BPS ?? '150')
    const receiveUnits = process.env.RECEIVE_UNITS
      ? BigInt(process.env.RECEIVE_UNITS)
      : BigInt(Math.ceil((Number(SEND_SATS) * ups) * (1 + receivePadBps / 10000)))
    const expectedCovenantSats = Number(receiveUnits) / ups
    record.preflight = {
      priceUnitsPerSat: ups, sendSats: SEND_SATS, expectedUsdcUnits: expectedUnits,
      receiveUnits: receiveUnits.toString(), expectedCovenantSats: Math.floor(expectedCovenantSats),
      usdcMarginBps: USDC_MARGIN_BPS, receivePadBps: receivePadBps, baseFeePerGas: Number(tip.baseFeePerGas),
      lockGasEstEth: lockGasEst, claimGasEstEth: claimGasEst,
    }
    const pre = await snapshot()
    record.balancesBefore = compact(pre)

    // The float of THIS round is the float the plan leaves behind, not the
    // float of today: a claim two rounds ago is what funds the covenant now.
    const projected = project({
      plan: OPEN ? [step] : plan.slice(0, round),
      start: Object.fromEntries(agentNames.map((n) => [n, {
        identity: AGENTS[n].arkadeIdentity,
        clientView: pre[n].arkade.clientView?.coins ?? [],
        solverView: pre[n].arkade.solverView?.coins ?? [],
        usdc: Number(pre[n].evm.usdcUnits),
        eth: Number(pre[n].evm.eth),
      }])),
      gas: { lock: lockGasEst, claim: claimGasEst },
      ups, sendSats: SEND_SATS, unitsMarginBps: USDC_MARGIN_BPS,
      receiveUnits: OPEN ? Number(receiveUnits) : undefined,
    })
    const thisRound = projected.rows[OPEN ? 0 : round - 1]
    const short = thisRound ? thisRound.short.slice() : ['the plan has no projection for this round']
    record.projectedBalances = thisRound?.after ?? null
    record.projectedShortfall = short
    if (short.length) { await stopRound(`float: ${short.join('; ')}`); break }

    // The fixed clients refuse without a configured minimum output. Set both
    // explicitly, with the price tolerance the driver applies, and record them.
    const floor = (v) => Math.floor(v * (1 - Number(process.env.NURI_MIN_TOLERANCE_BPS ?? '100') / 10000))
    const env = dir === 'send'
      ? { NURI_MIN_USDC_UNITS: String(floor(expectedUnits)) }
      : { NURI_MIN_SATS: String(floor(expectedCovenantSats)) }
    if (OPEN) {
      const field = dir === 'send' ? 'NURI_MIN_USDC_UNITS' : 'NURI_MIN_SATS'
      env[field] = process.env[field] ?? env[field]
      Object.assign(env, openEnv)
    }
    record.clientEnv = env
    const amount = dir === 'send' ? SEND_SATS : receiveUnits.toString()

    // DRY_RUN=1 stops here: the preflight has run, nothing is signed or sent.
    if (process.env.DRY_RUN === '1') {
      record.status = 'dry-run'
      record.wouldRun = {
        script: `${SOLVER_DIR}/${wiring.clientScripts[dir]}`, argument: amount,
        solverUrl: AGENTS[solverName].url, env,
      }
      summary.rounds.push(record)
      say(`round ${round} (dry run): ${wiring.clientScripts[dir]} ${amount} as ${clientName}, solver ${solverName}`)
      continue
    }

    // ---- watch the note: the quote terms, before the round is committed ---
    let aborted = null
    let childProc = null
    // Both clients share the note and proof directories. The client prints
    // its signed open before requesting a quote, even for identical amounts.
    let openId
    const onSpawn = child => {
      childProc = child
      if (!OPEN) return
      createInterface({ input: child.stdout }).on('line', line => {
        if (!line.startsWith('open RFQ {')) return
        try { openId = JSON.parse(line.slice('open RFQ '.length)).open.id }
        catch { /* no matching note means no successful round */ }
      })
    }
    const stopWatch = watchNote(dir, notesBefore, async (n, file) => {
      note = n
      noteFile = file
      if (OPEN) record.openRfq = n.openRfq
      record.quote = {
        fromAmount: n.amountSats ?? n.evmAmount ?? null,
        toAmount: n.toAmountSats ?? n.evmAmount ?? null,
        toAmountSats: n.toAmountSats ?? null,
        refundLocktime: n.refundLocktime ?? null,
        evmTimeoutBlock: n.evmTimeoutBlock ?? null,
        validUntil: n.validUntil ?? null,
        minConfirmations: n.minConfirmations ?? null,
        minAgeSeconds: n.minAgeSeconds ?? null,
        evmSwapKey: n.evmSwapKey ?? null,
        policy: 'the solver quotes 151 confirmations and 30 s of lock age; the fixed clients refuse anything else',
      }
      const tip = await provider.getBlock('latest').catch(() => null)
      const now = Math.floor(Date.now() / 1000)
      record.margins = {
        arkadeRefundWindowSeconds: n.refundLocktime ? n.refundLocktime - now : null,
        evmTimeoutBlocks: n.evmTimeoutBlock && tip ? n.evmTimeoutBlock - tip.number : null,
        evmTimeoutSecondsApprox: n.evmTimeoutBlock && tip ? (n.evmTimeoutBlock - tip.number) * 0.25 : null,
        quoteValidForSeconds: n.validUntil ? n.validUntil - now : null,
        observedAt: new Date().toISOString(),
      }
      if (dir === 'receive' && n.toAmountSats && childProc?.exitCode === null) {
        // The solver has to fund the covenant. If its own view of the Arkade
        // float cannot cover the quoted amount, stop before the USDC is locked.
        const funds = arkadeSpendable(solverName, 'solver')
        if (funds && funds.sats < Number(n.toAmountSats)) {
          aborted = `the solver ${solverName} has ${funds.sats} sats but the quote needs ${n.toAmountSats} sats to fund the covenant`
          say(`round ${round}: ABORT ${aborted}`)
          try { process.kill(childProc.pid, 'SIGKILL') } catch { /* already gone */ }
        }
      }
    }, () => openId)
    const result = await runClient(round, dir, amount, clientName, solverName, env, onSpawn)
    stopWatch()
    record.clientLog = result.logFile.replace(LIVE, '<live repo>')
    record.clientExitCode = result.code
    if (aborted && !OPEN) { await stopRound(aborted, { note: noteFile }); break }
    if (result.code !== 0) {
      record.refusal = aborted ?? refusalFrom(result.tail)
      if (OPEN) {
        const lines = readFileSync(result.logFile, 'utf8').split('\n')
        const reported = prefix => {
          const line = lines.find(text => text.startsWith(prefix + '{'))
          try { return line && JSON.parse(line.slice(prefix.length)) } catch { return undefined }
        }
        record.openRfq ??= reported('open RFQ ')
        record.bidRefusal = reported('open RFQ refusal ')
      } else record.logTail = result.tail.split('\n').slice(-40).join('\n')
      if (OPEN && note) {
        record.solverEvidence = solverRow(solverName, dir, note.paymentHash)
        record.refunds = { base: record.solverEvidence?.row.evm_refund_txid ?? null,
          arkade: record.solverEvidence?.row.refund_ark_txid ?? null }
      }
      const stranded = await strandedState(note)
      if (OPEN) record.lockLive = note ? (stranded ? stranded.live : false) : null
      if (stranded?.live) {
        summary.stranded = { round, client: clientName, solver: solverName, ...stranded, noteFile: noteFile?.replace(LIVE, '<live repo>') }
        await stopRound('the client failed and the v6 lock is live: a stranded lock. The run stops here.', { stranded })
        break
      }
      await stopRound(`the client script exited ${result.code}${record.refusal ? `: ${record.refusal}` : ''}`, { log: record.clientLog })
      break
    }

    if (OPEN && (!note?.evmSwapKey || note.openRfq.rfqId !== note.rfqId ||
        note.openRfq.solverPubkey !== openEnv.SOLVER_NOSTR_PUBKEY)) {
      await stopRound('missing or mismatched open RFQ note')
      break
    }
    const newProofs = readdirSync(`${LIVE}/proofs`).filter(f => !proofsBefore.has(f) &&
      (OPEN ? f === basename(noteFile) : /arkade-(swap|receive)-[0-9a-f]{12}\.json$/.test(f)))
    if (newProofs.length !== 1) { await stopRound(`expected exactly one new swap proof, found ${JSON.stringify(newProofs)}`); break }
    proofsBefore.add(newProofs[0])
    const base = JSON.parse(readFileSync(`${LIVE}/proofs/${newProofs[0]}`, 'utf8'))
    if (OPEN && (base.agent !== clientName || !isDeepStrictEqual(base.openRfq, note.openRfq) ||
        base.rfqId !== note.rfqId || base.paymentHash !== note.paymentHash || base.evmSwapKey !== note.evmSwapKey)) {
      await stopRound('open proof differs from the recovery note')
      break
    }
    copyFileSync(`${LIVE}/proofs/${newProofs[0]}`, `${REPO}/proofs/${newProofs[0]}`)
    record.paymentHash = base.paymentHash
    record.rfqId = base.rfqId
    if (seenHashes.has(base.paymentHash)) { await stopRound(`the payment hash ${base.paymentHash} was already used`); break }
    seenHashes.add(base.paymentHash)
    record.sats = dir === 'send' ? base.amountSats : base.sats
    record.usdcUnits = dir === 'send' ? base.amountTokenUnits : base.evmAmount
    record.swapProof = newProofs[0]
    if (dir === 'receive') record.arkadeFinality = base.arkadeFinality
    record.solverEvidence = solverRow(solverName, dir, base.paymentHash)
    // The client can observe the spend just before the solver records it.
    for (let i = 0; OPEN && i < 10 && record.solverEvidence?.finalState !== 'claimed'; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      record.solverEvidence = solverRow(solverName, dir, base.paymentHash)
    }
    if (OPEN && (record.solverEvidence?.row.rfq_id !== base.rfqId ||
        record.solverEvidence?.row.provider_pubkey !== note.openRfq.solverPubkey)) {
      await stopRound('missing or mismatched solver record')
      break
    }
    const lockTx = dir === 'send' ? record.solverEvidence?.row?.evm_lock_txid : base.evmLockTx
    const claimTx = dir === 'send' ? base.claimTx : record.solverEvidence?.row?.evm_claim_txid
    record.receipts = {
      baseLock: await receipt(lockTx, 'Lockup', base.paymentHash),
      baseClaim: await receipt(claimTx, 'Claim', base.paymentHash),
    }
    record.arkade = dir === 'send'
      ? { covenantFund: base.client?.fundTxid, solverClaim: record.solverEvidence?.row?.claim_ark_txid, covenantAddress: base.client?.covenantAddress }
      : { covenantFund: record.solverEvidence?.row?.fund_ark_txid, clientClaim: base.arkadeClaimTx, covenantAddress: base.covenantAddress }
    if (OPEN && (!record.arkade.covenantFund || !(record.arkade.solverClaim ?? record.arkade.clientClaim))) {
      await stopRound('missing Arkade transaction evidence')
      break
    }
    const badReceipt = Object.entries(record.receipts).find(([, r]) => !r || r.status !== 1)
    if (badReceipt) { record.status = 'unverified'; await stopRound(`the ${badReceipt[0]} receipt is missing or not status 1: ${JSON.stringify(badReceipt[1])}`); break }
    if (record.solverEvidence?.finalState !== 'claimed') {
      record.status = 'unverified'
      await stopRound(`the solver row is ${record.solverEvidence?.finalState ?? 'missing'}, not claimed`)
      break
    }
    const stillLive = await strandedState(note)
    if (OPEN) record.lockLive = stillLive ? stillLive.live : false
    if (stillLive?.live === null) { await stopRound('cannot read the final v6 lock'); break }
    if (stillLive?.live) {
      record.status = 'unverified'
      summary.stranded = { round, client: clientName, solver: solverName, ...stillLive, noteFile: noteFile?.replace(LIVE, '<live repo>') }
      await stopRound('the swap finished but the v6 lock is still live', { stranded: stillLive })
      break
    }
    record.status = 'completed'
    record.completedAt = new Date().toISOString()
    record.balancesAfter = await snapshot().then(compact).catch(() => null)
    summary.rounds.push(record)
    writeFileSync(`${REPO}/proofs/${prefix}-${round}-${clientName}.json`, JSON.stringify(record, null, 1))
    say(`round ${round} COMPLETED: ${record.sats} sats / ${record.usdcUnits} USDC units`)
    writeFileSync(`${REPO}/proofs/${prefix}-summary.json`, JSON.stringify({ ...summary, finishedAt: null, note: 'run in progress' }, null, 1))
  }

  summary.finishedAt = new Date().toISOString()
  summary.balances.end = await snapshot().then(compact).catch(() => null)
  const done = summary.rounds.filter((r) => r.status === 'completed')
  summary.completedRounds = done.length
  summary.perAgent = Object.fromEntries(agentNames.map((n) => [n, {
    asRfqClient: done.filter((r) => r.client === n).length,
    asSolver: done.filter((r) => r.solver === n).length,
  }]))
  summary.proofs = summary.rounds.map((r) => `proofs/${prefix}-${r.round}-${r.client}.json`)
  // A dry run is not evidence: it goes to the live swaps dir, never to proofs/.
  const summaryFile = process.env.DRY_RUN === '1'
    ? `${LIVE}/swaps/roundtrip-dry-run.json`
    : `${REPO}/proofs/${prefix}-summary.json`
  writeFileSync(summaryFile, JSON.stringify(summary, null, 1))
  for (const r of summary.rounds) {
    if (OPEN && process.env.DRY_RUN === '1') continue
    if (r.status !== 'completed' && r.status !== 'dry-run') writeFileSync(`${REPO}/proofs/${prefix}-${r.round}-${r.client}.json`, JSON.stringify(r, null, 1))
  }
  say('SUMMARY', JSON.stringify({
    completedRounds: summary.completedRounds, perAgent: summary.perAgent,
    firstFailure: summary.firstFailure, stranded: summary.stranded,
  }, null, 1))
  process.exit(summary.firstFailure ? 1 : 0)
}
await main().catch(() => {
  console.error('FAILED: round evidence unavailable, reconcile notes and check the live contract before retrying')
  process.exitCode = 1
})
