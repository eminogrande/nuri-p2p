import test from 'node:test'
import assert from 'node:assert/strict'
import { project, roundPeer } from '../scripts/arkade-float-model.mjs'

test('the round peer must be distinct and explicit when several peers are configured', () => {
  const names = ['alice', 'bob', 'carol']
  assert.equal(roundPeer(names.slice(0, 2), { client: 'alice' }), 'bob')
  for (const solver of [undefined, null, 'alice', 'unknown']) {
    assert.equal(roundPeer(names, { client: 'alice', solver }), undefined)
  }
  assert.equal(roundPeer(names, { client: 'unknown', solver: 'bob' }), undefined)
})

test('the float follows the selected solver for both requesters in a three-agent group', () => {
  const empty = { clientView: [], solverView: [], usdc: 0, eth: 1 }
  const start = {
    alice: { ...empty, clientView: [{ value: 330 }] },
    bob: { ...empty, usdc: 167500 },
    carol: { ...empty, solverView: [{ value: 335 }], usdc: 170000 },
  }
  const plan = [
    { client: 'alice', dir: 'send', solver: 'carol' },
    { client: 'bob', dir: 'receive', solver: 'carol' },
  ]
  const args = { plan, start, ups: 500, sendSats: 330, receiveUnits: 167500, gas: { lock: 0, claim: 0 } }
  const { rows, state } = project(args)
  assert.deepEqual(rows.map(row => [row.solver, row.short]), [['carol', []], ['carol', []]])
  assert.equal(state.carol.usdc, 172500)
  assert.equal(state.bob.clientView[0].value, 335)
  assert.throws(() => project({ ...args, plan: [{ client: 'alice', dir: 'send' }] }), /distinct configured solver/)
})
