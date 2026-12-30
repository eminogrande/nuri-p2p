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

test("a Base maker gets the same wall-clock slack as a Bitcoin maker", () => {
  // Two Base blocks is 0.4 s: a deadline computed that way dies on the maker's own
  // re-read a few blocks later. The slack floor is 1200 s on any chain.
  const makerRefundAt = BASE_TIP + 54_000; // 10800 s at 0.2 s/block
  const takerRefundAt = takerDeadline({
    makerRefundAt, giveHeight: BASE_TIP, wantHeight: BTC_TIP, giveChain: CHAINS.base, wantChain: CHAINS.bitcoin,
  });
  assert.ok(takerRefundAt > BTC_TIP);
  const safe = (giveHeight, wantHeight) => timelocksAreSafe({ makerRefundAt, takerRefundAt }, {
    giveChain: CHAINS.base, wantChain: CHAINS.bitcoin, giveHeight, wantHeight,
  });
  assert.ok(safe(BASE_TIP, BTC_TIP));
  assert.ok(safe(BASE_TIP + 3, BTC_TIP), "three Base blocks later the quote must still be safe");
  assert.ok(safe(BASE_TIP + 6000, BTC_TIP), "20 minutes later the quote must still be safe");
});
test("a budget that buys no whole taker block is refused, not rounded up", () => {
  // Base maker: 6000.2 s of window leaves 0.2 s after gap and slack, which is less
  // than one Bitcoin block. Returning a deadline here would fail timelocksAreSafe.
  assert.equal(takerDeadline({
    makerRefundAt: 40001, giveHeight: 10000, wantHeight: BTC_TIP, giveChain: CHAINS.base, wantChain: CHAINS.bitcoin,
  }), null);
});
test("the 1200 s slack floor binds on a fast taker chain", () => {
  // Maker on Ethereum (12 s blocks), taker on Base (0.2 s blocks): two maker blocks is
  // 24 s and two taker blocks is 0.4 s — the floor is the only thing left.
  const giveHeight = 10_000;
  const makerRefundAt = giveHeight + 4_800; // 57,600 s of window
  const takerRefundAt = takerDeadline({ makerRefundAt, giveHeight, wantHeight: 51_000_000, giveChain: "eip155:1", wantChain: CHAINS.base });
  assert.ok(takerRefundAt > 51_000_000);
  const safe = (advance) => timelocksAreSafe({ makerRefundAt, takerRefundAt }, {
    giveChain: "eip155:1", wantChain: CHAINS.base, giveHeight: giveHeight + advance, wantHeight: 51_000_000,
  });
  assert.ok(safe(0));
  assert.ok(safe(100), "the maker re-reading heights minutes later must still pass");
});

test("a taker deadline of exactly one block is accepted", () => {
  const takerRefundAt = takerDeadline({
    makerRefundAt: 40080, giveHeight: 10000, wantHeight: 10, giveChain: CHAINS.base, wantChain: "eip155:1",
  });
  assert.equal(takerRefundAt, 11);
  assert.ok(timelocksAreSafe({ makerRefundAt: 40080, takerRefundAt }, {
    giveChain: CHAINS.base, wantChain: "eip155:1", giveHeight: 10000, wantHeight: 10,
  }));
});
