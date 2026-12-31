// Writes the two live per-agent solver configs into gitignored swaps/ (mode 0600)
// and a redacted pair into solver/ for the repo. Run once:
//   node scripts/arkade-solver-configs.mjs
// The Alchemy key comes from the existing live config; it never enters the repo.
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
const LIVE = process.env.LIVE_REPO ?? '/root/nuri-p2p'
const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const base = JSON.parse(readFileSync(`${LIVE}/swaps/base.config.json`, 'utf8'))
const keys = JSON.parse(readFileSync(`${LIVE}/swaps/keys.json`, 'utf8'))
const arkade = JSON.parse(readFileSync(`${LIVE}/swaps/arkade.json`, 'utf8'))
const agents = [
  { name: 'alice', role: 'client', evmKey: 'MAKER_EVM_KEY', port: 8899 },
  { name: 'bob', role: 'solver', evmKey: 'TAKER_EVM_KEY', port: 8898 },
]
for (const a of agents) {
  const c = structuredClone(base)
  c.name = `nuri-base-roundtrip-${a.name}`
  c.rails.arkade.mnemonic = arkade[a.role].mnemonic
  c.rails.evm.base.privateKey = keys[a.evmKey]
  c.rails.evm.base.gasLimit = '250000'
  c.rails.evm.base.maxFeePerGasCeiling = '200000000'
  c.rails.evm.base.minConfirmations = 151
  c.rails.evm.base.minAgeSeconds = 30
  c.rails.evm.base.quoteValiditySeconds = 900
  c.rails.evm.base.directClaimsOnly = true
  c.limits = { maxSwapSats: 500, maxExposedSats: 1000, approvalThresholdSats: 1000 }
  for (const corridor of Object.keys(c.corridors)) {
    Object.assign(c.corridors[corridor], { enabled: true, minSats: 330, maxSats: 500, feeBps: 0, feeFlatSats: 0, minUnits: '10000', maxUnits: '300000' })
  }
  c.http = { host: '127.0.0.1', port: a.port }
  c.storage = { dir: `${LIVE}/swaps/solver-data-${a.name}` }
  delete c.relay // these round trips are loopback HTTP only; no relay, public or local
  const file = `${LIVE}/swaps/solver-${a.name}.config.json`
  writeFileSync(file, JSON.stringify(c, null, 1), { mode: 0o600 })
  chmodSync(file, 0o600)
  console.log('live config', file, a.name, 'port', a.port)
  const redacted = structuredClone(c)
  redacted.rails.arkade.mnemonic = '<12 or 24 words: this agent\'s Arkade identity>'
  redacted.rails.evm.base.privateKey = `<0x + 64 hex: ${a.evmKey} from swaps/keys.json>`
  redacted.rails.evm.base.rpcUrl = 'https://base-mainnet.g.alchemy.com/v2/<private key, kept in swaps/ only>'
  redacted.storage = { dir: '/root/nuri-p2p/swaps/solver-data-' + a.name }
  writeFileSync(`${REPO}/solver/base-${a.name}.example.json`, JSON.stringify(redacted, null, 1))
  console.log('redacted example', `${REPO}/solver/base-${a.name}.example.json`)
}
mkdirSync(`${LIVE}/swaps/solver-data-alice`, { recursive: true, mode: 0o700 })
mkdirSync(`${LIVE}/swaps/solver-data-bob`, { recursive: true, mode: 0o700 })
