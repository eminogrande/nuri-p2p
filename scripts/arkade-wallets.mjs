// nuri-side helper around the pinned Arkade SDK: wallets, boarding, balances.
// usage: node nuri-arkade.mjs init | address | settle | balance
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { createArkadeContext } from './packages/solver-app/dist/index.js'

const FILE = process.env.NURI_ARKADE_FILE ?? '/root/nuri-p2p/swaps/arkade.json'
const load = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {})
const save = (d) => { mkdirSync(FILE.replace(/\/[^/]*$/, ''), { recursive: true }); writeFileSync(FILE, JSON.stringify(d, null, 1), { mode: 0o600 }) }

export const openContext = async (role) => {
  const d = load()
  if (!d[role]) {
    if (cmd !== 'init') throw new Error('Missing wallet role. Initialize it explicitly before use.')
    d[role] = { mnemonic: generateMnemonic(wordlist, 128), created: new Date().toISOString() }
    save(d)
  }
  return createArkadeContext({
    mnemonic: d[role].mnemonic,
    operatorUrl: process.env.ARKADE_OPERATOR_URL ?? 'https://arkade.computer',
    databasePath: `/root/nuri-p2p/swaps/arkade-${role}.sqlite`,
    isMainnet: true,
    arkadeHrp: 'ark',
    expectedArkdNetwork: 'bitcoin',
    esploraUrl: 'https://mempool.arkade.sh/api',
  })
}

const [cmd = 'address', role = 'client', argAddress, argAmount] = process.argv.slice(2)
if (import.meta.url === `file://${process.argv[1]}`) {
  const ctx = await openContext(role)
  const address = await ctx.wallet.getAddress()
  const boarding = await ctx.wallet.getBoardingAddress()
  const balance = await ctx.wallet.getBalance()
  console.log(role, 'address', address)
  console.log(role, 'boarding', boarding)
  console.log(role, 'balance', JSON.stringify(balance, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  if (cmd === 'send') {
    const txid = await ctx.wallet.send({ address: argAddress, amount: Number(argAmount) })
    console.log('sent', argAmount, 'sats to', argAddress, '->', txid)
  }
  if (cmd === 'settle') {
    const txid = await ctx.wallet.settle()
    console.log('settle ->', txid)
  }
  await ctx.wallet.dispose?.()
  process.exit(0)
}
