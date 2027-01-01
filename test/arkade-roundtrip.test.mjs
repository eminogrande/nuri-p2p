import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

test('the concurrent mainnet records link each bid to its own swap, solver and receipts', () => {
  const read = name => JSON.parse(readFileSync(new URL('../proofs/' + name, import.meta.url)))
  const evidence = read('roundtrip-open-concurrent-summary.json')
  const rounds = [...evidence.local.rounds, ...evidence.public.rounds]
  for (const field of ['openId', 'bidId', 'rfqId', 'paymentHash'])
    assert.equal(new Set(rounds.map(r => r[field])).size, 4)

  for (const pair of [evidence.local, evidence.public]) {
    const [a, b] = pair.rounds
    assert.notEqual(a.solverPubkey, b.solverPubkey)
    assert.ok(pair.rounds.some(r => pair.rounds.some(peer => peer !== r && peer.solverPubkey === r.requesterPubkey)))
    const opens = pair.rounds.map(r => {
      const round = read(r.record), proof = read(r.swap)
      const { openRfq: open, receipts, solverEvidence } = round
      assert.equal(round.status, 'completed')
      assert.equal(round.lockLive, false)
      assert.equal(round.swapProof, r.swap)
      assert.deepEqual(open, proof.openRfq)
      assert.equal(open.relay, pair.relay)
      assert.equal(open.rfqId, r.rfqId)
      assert.equal(open.solverPubkey, r.solverPubkey)
      const winner = open.bids.find(bid => bid.best)
      assert.equal(winner.id, open.rankedBest)
      assert.equal(winner.openId, open.open.payload.open_id)
      assert.deepEqual([winner.id, winner.openId, winner.solverPubkey], [r.bidId, r.openId, r.solverPubkey])
      assert.equal(solverEvidence.finalState, 'claimed')
      const row = solverEvidence.row
      assert.deepEqual([row.rfq_id, row.payment_hash, row.provider_pubkey], [r.rfqId, r.paymentHash, r.solverPubkey])
      for (const item of [round, proof]) {
        assert.equal(item.rfqId, r.rfqId)
        assert.equal(item.paymentHash, r.paymentHash)
      }
      assert.equal(receipts.baseLock.tx, row.evm_lock_txid)
      assert.equal(receipts.baseClaim.tx, proof.claimTx)
      assert.deepEqual([receipts.baseLock.status, receipts.baseClaim.status], [1, 1])
      assert.deepEqual(r.arkade.map(t => t.tx), [proof.client.fundTxid, row.claim_ark_txid])
      assert.ok(receipts.baseLock.blockNumber <= pair.bothLocksLiveAt && pair.bothLocksLiveAt < receipts.baseClaim.blockNumber)
      return open
    })
    assert.ok(Math.max(...opens.map(o => o.open.created_at)) < Math.min(...opens.map(o => o.bidsUntil)))
  }
})
