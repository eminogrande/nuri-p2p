// The taker's deadline computation used by scripts/prove-swap.mjs. No network,
// no key, no funds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAINS } from "../src/settle.mjs";
import { BLOCK_SECONDS, MIN_GAP_SECONDS, takerDeadline, timelocksAreSafe } from "../src/settle-htlc.mjs";

const BTC_TIP = 967000;
const BASE_TIP = 51_000_000;
const MAKER_REFUND_BLOCKS = 18;

test("the computed taker deadline is safe now and one block later on each chain", () => {
  const makerRefundAt = BTC_TIP + MAKER_REFUND_BLOCKS;
  const takerRefundAt = takerDeadline({ makerRefundAt, giveHeight: BTC_TIP, wantHeight: BASE_TIP });
  assert.ok(takerRefundAt > BASE_TIP);
  const safe = (giveHeight, wantHeight) => timelocksAreSafe({ makerRefundAt, takerRefundAt }, {
    giveChain: CHAINS.bitcoin, wantChain: CHAINS.base, giveHeight, wantHeight,
  });
  assert.ok(safe(BTC_TIP, BASE_TIP));
  // Slack: the maker verifies with heights read minutes later, after the BTC lock.
  assert.ok(safe(BTC_TIP + 1, BASE_TIP + 1));
  assert.ok(safe(BTC_TIP + 2, BASE_TIP + 30));
});

test("the deadline is in EVM blocks, computed from BLOCK_SECONDS, not a fixed number", () => {
  const makerRefundAt = BTC_TIP + MAKER_REFUND_BLOCKS;
  const takerRefundAt = takerDeadline({ makerRefundAt, giveHeight: BTC_TIP, wantHeight: BASE_TIP });
  const makerIn = MAKER_REFUND_BLOCKS * BLOCK_SECONDS[CHAINS.bitcoin];
  const takerIn = (takerRefundAt - BASE_TIP) * BLOCK_SECONDS[CHAINS.base];
  assert.ok(takerIn + MIN_GAP_SECONDS + 2 * BLOCK_SECONDS[CHAINS.bitcoin] <= makerIn);
  assert.ok(takerIn + MIN_GAP_SECONDS + 2 * BLOCK_SECONDS[CHAINS.bitcoin] + BLOCK_SECONDS[CHAINS.base] > makerIn);
});

test("a maker deadline too close to the tip has no room, and says so with null", () => {
  // 7 BTC blocks = 4200s, less than the 4800s minimum gap alone.
  assert.equal(takerDeadline({ makerRefundAt: BTC_TIP + 7, giveHeight: BTC_TIP, wantHeight: BASE_TIP }), null);
  assert.equal(takerDeadline({ makerRefundAt: BTC_TIP, giveHeight: BTC_TIP, wantHeight: BASE_TIP }), null);
  assert.equal(takerDeadline({ makerRefundAt: BTC_TIP + 18, giveHeight: BTC_TIP, wantHeight: NaN }), null);
  assert.equal(takerDeadline({ makerRefundAt: BTC_TIP + 18, giveHeight: BTC_TIP, wantHeight: BASE_TIP, wantChain: "eip155:999999" }), null);
});
