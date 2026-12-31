import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(client, scenario, dir, ...args) {
  const env = { TEST_NOTES: dir, TEST_SCENARIO: scenario, BASE_RPC: "https://dummy.invalid/provider-marker" };
  if (scenario !== "missing") Object.assign(env, { NURI_MIN_SATS: "350", NURI_MIN_USDC_UNITS: "160000" });
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", "./test/helpers/arkade-loader.mjs",
    "scripts/arkade-" + client + ".mjs", ...args], { env, encoding: "utf8", timeout: 10000 });
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 1, log);
  assert.doesNotMatch(log, /provider-marker|signed-marker/);
  return log;
}

for (const client of ["client", "receive"]) {
  test(client + " refuses before wallet calls on wrong or unreadable identity or absent floor", t => {
    const dir = mkdtempSync(join(tmpdir(), "arkade-gate-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [scenario, reason] of [["wrong", /wrong Base chain/], ["offline", /external error/],
      ["zeros", /cannot verify historical/], ["missing", /minimum/]]) {
      const log = run(client, scenario, dir);
      assert.match(log, reason);
      if (scenario !== "missing") assert.match(log, /identity read/);
      assert.doesNotMatch(log, /WALLET/);
      assert.deepEqual(readdirSync(dir), []);
    }
    // Positive control. Only simulated wallets are reachable. Change the
    // chain after approval, or lose history before disclosure and on resume.
    const log = run(client, "valid", dir);
    if (client === "receive") {
      assert.match(log, /WALLET approve saved/);
      assert.match(log, /wrong Base chain/);
      assert.doesNotMatch(log, /WALLET lock/);
      const payout = run(client, "payout", dir);
      assert.match(payout, /WALLET lock saved/);
      assert.match(payout, /history unavailable/);
      assert.doesNotMatch(payout, /WALLET claim/);
    } else {
      assert.match(log, /WALLET fund saved/);
      const resume = run(client, "resume", dir, "--resume", join(dir, readdirSync(dir)[0]));
      for (const result of [log, resume]) {
        assert.match(result, /history unavailable/);
        assert.doesNotMatch(result, /WALLET claim/);
      }
    }
  });
}
