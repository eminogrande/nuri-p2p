// The float model shared by the round trip driver and the float plan: how a
// spend behaves on Arkade, and what a plan does to the balances.
//
// Nothing here touches the network. It is arithmetic on numbers that were
// read somewhere else.

// A change below the dust amount is unspendable, so a spend that would leave
// one fails instead of quietly losing sats. Change of exactly 0 is fine.
export const DUST_SATS = 330

// The balanced plan: a four round cycle that returns every balance to where it
// started, so ten rounds do not drain either side.
export const CYCLE = [
  { dir: 'send', client: 'alice' },
  { dir: 'receive', client: 'bob' },
  { dir: 'send', client: 'bob' },
  { dir: 'receive', client: 'alice' },
]

// The SDK's spend rule: coins by expiry, then largest value first, and the
// change has to be 0 or at least the dust amount. Returns null when the spend
// cannot be made.
export const spend = (coins, amount, dust = DUST_SATS) => {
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
  if (change > 0 && change < dust) {
    const next = order.find((c) => !picked.includes(c))
    if (!next) return null
    picked.push(next)
    total += next.value
    change = total - amount
    if (change > 0 && change < dust) return null
  }
  const earliest = picked.map((c) => c.expiresAt ?? '9999').sort()[0]
  const remaining = order.filter((c) => !picked.includes(c))
  if (change > 0) remaining.push({ value: change, expiresAt: earliest === '9999' ? null : earliest })
  return { remaining, change }
}

const sum = (coins) => coins.reduce((x, y) => x + y.value, 0)

// The wallet projection and the signer pin must refer to the same peer.
// Only the original two-agent setup has an unambiguous default.
export function roundPeer(names, { client, solver }) {
  if (!names.includes(client)) return
  if (solver === undefined && names.length === 2) return names.find(name => name !== client)
  if (solver !== client && names.includes(solver)) return solver
}

// project walks the plan over a copy of the starting state and returns what
// each round costs and what the balances look like when that round starts.
//
// start: { [agent]: { clientView: coins, solverView: coins, usdc, eth } }
// gas:   { lock, claim } in ETH
//
// Each agent has two views of its Arkade identity: the client script's sqlite
// and the solver daemon's sqlite. A claim lands in the view of the process
// that claimed it, so the two views are tracked separately.
export const project = ({ plan, start, gas, ups, sendSats, receiveUnits, dust = DUST_SATS, unitsMarginBps = 200 }) => {
  const state = {}
  for (const [name, s] of Object.entries(start)) {
    state[name] = {
      clientView: [...s.clientView],
      solverView: [...s.solverView],
      usdc: s.usdc,
      eth: s.eth,
      identity: s.identity,
    }
  }
  const rows = []
  for (const [i, step] of plan.entries()) {
    const round = i + 1
    const client = step.client
    const solver = roundPeer(Object.keys(state), step)
    if (!solver) throw new Error('choose a distinct configured solver for this round')
    const C = state[client]
    const S = state[solver]
    const row = {
      round, dir: step.dir, client, solver,
      funds: step.dir === 'send' ? client : solver,
      locks: step.dir === 'send' ? solver : client,
    }
    const before = {
      client: { clientView: sum(C.clientView), solverView: sum(C.solverView), usdc: C.usdc, eth: C.eth },
      solver: { clientView: sum(S.clientView), solverView: sum(S.solverView), usdc: S.usdc, eth: S.eth },
    }
    row.before = { client: before.client, solver: before.solver }
    const short = []
    if (step.dir === 'send') {
      const units = BigInt(Math.floor(sendSats * ups))
      const need = BigInt(Math.ceil(Number(units) * (1 + unitsMarginBps / 10000)))
      row.sats = sendSats
      row.units = Number(units)
      row.covenantSats = sendSats
      const funding = spend(C.clientView, sendSats, dust)
      if (!funding) short.push(`${client} Arkade ${sum(C.clientView)} sats cannot fund ${sendSats} sats without an unspendable change`)
      if (S.usdc < Number(need)) short.push(`${solver} USDC ${S.usdc} units < ${need} units to lock`)
      if (S.eth < gas.lock) short.push(`${solver} has ${S.eth} ETH < ${gas.lock.toFixed(9)} for approve+lock`)
      if (C.eth < gas.claim) short.push(`${client} has ${C.eth} ETH < ${gas.claim.toFixed(9)} to claim`)
      if (!short.length) {
        C.clientView = funding.remaining
        C.usdc += Number(units)
        S.usdc -= Number(units)
        S.eth -= gas.lock
        C.eth -= gas.claim
        S.solverView.push({ value: sendSats, expiresAt: null })
        row.arkade = { from: `${client} -${sendSats} sats`, to: `${solver} +${sendSats} sats` }
        row.usdc = { from: `${solver} -${units} units`, to: `${client} +${units} units` }
        row.eth = { from: `${solver} -${gas.lock.toFixed(9)} ETH (approve+lock)`, to: `${client} -${gas.claim.toFixed(9)} ETH (claim)` }
      }
    } else {
      const units = BigInt(receiveUnits ?? Math.ceil(sendSats * ups))
      const covenantSats = Math.floor(Number(units) / ups)
      row.sats = covenantSats
      row.units = Number(units)
      row.covenantSats = covenantSats
      const funding = spend(S.solverView, covenantSats, dust)
      if (!funding) short.push(`${solver} Arkade ${sum(S.solverView)} sats cannot fund ${covenantSats} sats without an unspendable change`)
      if (C.usdc < Number(units)) short.push(`${client} USDC ${C.usdc} units < ${units} units to lock`)
      if (C.eth < gas.lock) short.push(`${client} has ${C.eth} ETH < ${gas.lock.toFixed(9)} for approve+lock`)
      if (S.eth < gas.claim) short.push(`${solver} has ${S.eth} ETH < ${gas.claim.toFixed(9)} to claim`)
      if (!short.length) {
        S.solverView = funding.remaining
        C.usdc -= Number(units)
        S.usdc += Number(units)
        C.eth -= gas.lock
        S.eth -= gas.claim
        C.clientView.push({ value: covenantSats, expiresAt: null })
        row.arkade = { from: `${solver} -${covenantSats} sats`, to: `${client} +${covenantSats} sats` }
        row.usdc = { from: `${client} -${units} units`, to: `${solver} +${units} units` }
        row.eth = { from: `${client} -${gas.lock.toFixed(9)} ETH (approve+lock)`, to: `${solver} -${gas.claim.toFixed(9)} ETH (claim)` }
      }
    }
    row.short = short
    row.after = {
      client: { clientView: sum(C.clientView), solverView: sum(C.solverView), usdc: C.usdc, eth: C.eth },
      solver: { clientView: sum(S.clientView), solverView: sum(S.solverView), usdc: S.usdc, eth: S.eth },
    }
    rows.push(row)
    if (short.length) break
  }
  return { rows, state }
}
