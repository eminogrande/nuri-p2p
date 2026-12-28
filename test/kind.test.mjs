// The offer kind must not collide with a NIP (NIP-69 owns 38383 for P2P orders),
// and the page and live script must query the same kind as the constant.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OFFER_KIND } from "../src/constants.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("offer kind is not NIP-69's 38383, and has addressable headroom for quotes", () => {
  assert.notEqual(OFFER_KIND, 38383, "NIP-69 claims 38383 for p2p order events");
  assert.ok(OFFER_KIND >= 30000 && OFFER_KIND < 40000, "board uses a d tag, so stay addressable");
  assert.notEqual(OFFER_KIND + 1, 38383);
  assert.ok(OFFER_KIND + 1 < 40000, "quote kind must stay addressable too");
});

test("index.html and scripts/page-live.mjs query OFFER_KIND", () => {
  const page = read("../index.html").match(/const KIND = (\d+)/);
  assert.ok(page, "KIND constant missing from index.html");
  assert.equal(Number(page[1]), OFFER_KIND);
  const live = read("../scripts/page-live.mjs").match(/kinds:\s*\[(\d+)\]/);
  assert.ok(live, "kinds filter missing from scripts/page-live.mjs");
  assert.equal(Number(live[1]), OFFER_KIND);
});
