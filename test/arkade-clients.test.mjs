import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(client, scenario, dir, ...args) {
  const env = { TEST_NOTES: dir, TEST_SCENARIO: scenario, BASE_RPC: "https://dummy.invalid/provider-marker" };
  if (scenario !== "missing") Object.assign(env, { NURI_MIN_SATS: "350", NURI_MIN_USDC_UNITS: "160000" });
  if (client === "receive" && scenario !== "no-policy") env.NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE = scenario === "wrong-policy" ? "true" : "1";
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", "./test/helpers/arkade-loader.mjs",
    "scripts/arkade-" + client + ".mjs", ...args], { env, encoding: "utf8", timeout: 10000 });
  const log = result.stdout + result.stderr;
  const success = ["complete", "mapping-latest", "phase", "interrupted"].includes(scenario);
  assert.equal(result.status, success ? 0 : scenario === "mapping-zero" ? 4 : 1, log.slice(-1300));
  assert.doesNotMatch(log, /provider-marker|signed-marker/);
  return log;
}

function notes(t) {
  const dir = mkdtempSync(join(tmpdir(), "arkade-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const client of ["client", "receive"]) {
  test(client + " refuses before wallet calls on wrong or unreadable identity or absent floor", t => {
    const dir = notes(t);
    for (const [scenario, reason] of [["wrong", /wrong Base chain/], ["offline", /external error/],
      ["zeros", /cannot verify historical/], ["future", /cannot verify historical/], ["missing", /minimum/],
      ["recent-fallback", /cannot verify historical/], ["short-interval", /cannot verify historical/],
      ["zero-token", /wrong USDC/], ["zero-fee", /Base fee/], ["null-fee", /Base fee/], ["no-phase", /Base header/]]) {
      const log = run(client, scenario, dir);
      assert.match(log, reason);
      if (!["missing", "no-phase"].includes(scenario)) assert.match(log, /identity read/);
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
      const payout = run(client, "payout", notes(t));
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

test("send and resume repeat archive checks and wait for progress despite a recent mapping fallback", t => {
  assert.match(run("client", "interrupted", notes(t)), /claim time 60\n/);
  for (const scenario of ["changed", "lost-control", "mapping-latest", "mapping-zero"]) {
    const dir = notes(t);
    const first = run("client", scenario, dir);
    assert.match(first, /WALLET fund saved/);
    const resumeDir = notes(t);
    run("client", "valid", resumeDir);
    const resumed = run("client", scenario, resumeDir, "--resume", join(resumeDir, readdirSync(resumeDir)[0]));
    for (const log of [first, resumed]) {
      if (scenario === "mapping-latest") {
        assert.match(log, /WALLET claim-usdc saved\nclaim time 30\n/);
      } else {
        assert.doesNotMatch(log, /WALLET claim/);
        assert.match(log, scenario === "mapping-zero" ? /lock unproven/ : /cannot verify historical/);
      }
    }
  }
});

test("unusable fee after funding or approval blocks the next financial signature", t => {
  for (const client of ["client", "receive"]) {
    const log = run(client, "fee-after", notes(t));
    assert.match(log, /missing or unusable Base fee/);
    assert.deepEqual(log.match(/WALLET .*/g), [client === "client" ? "WALLET fund saved" : "WALLET approve saved"]);
  }
});

test("receive validates the final SDK spend state, script and outpoint before releasing the secret", t => {
  for (const scenario of ["spent", "swept", "unrolled", "script", "txid", "vout"]) {
    const log = run("receive", scenario, notes(t));
    assert.match(log, /WALLET lock saved/);
    assert.match(log, /final payout read\nFAILED: ambiguous or unusable Arkade payout/);
    assert.doesNotMatch(log, /WALLET claim/);
  }
});

test("a one-block receive phase change after locking still reaches the simulated claim", t => {
  const log = run("receive", "phase", notes(t));
  assert.deepEqual(log.match(/WALLET .*/g), ["WALLET approve saved", "WALLET lock saved", "WALLET claim-arkade saved"]);
});

test("receive defaults to refusal without explicit off-chain acceptance and rejects unfinishable waits", t => {
  for (const scenario of ["no-policy", "wrong-policy", "slow"]) {
    const dir = notes(t);
    const log = run("receive", scenario, dir);
    assert.match(log, scenario === "slow" ? /polling window/ : /NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1/);
    assert.doesNotMatch(log, /WALLET/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("each approval and lock attempt reauthorizes after nonce collection, even on NONCE_EXPIRED", t => {
  for (const scenario of ["delay-approval", "delay", "retry"]) {
    const log = run("receive", scenario, notes(t));
    const retry = scenario === "retry";
    assert.deepEqual(log.match(/WALLET .*/g) ?? [], retry ? ["WALLET lock saved"] : []);
    assert.match(log, retry ? /nonce reads 8 at 100\nidentity read/ : /nonce reads 4 at 100\nidentity read/);
    if (retry) assert.match(log, /nonce reads 4 at 0\nidentity read\nWALLET lock saved/);
    assert.match(log, /quote expires/);
  }
  const send = run("client", "delay", notes(t));
  assert.match(send, /claim nonce at 120\nidentity read/);
  assert.match(send, /insufficient claim window/);
  assert.doesNotMatch(send, /WALLET claim/);
});

for (const flow of ["send", "resume", "receive"]) {
  test(flow + " reaches the exact simulated claim and updates only its own saved note", t => {
    const dir = notes(t);
    const args = [];
    if (flow === "resume") {
      assert.match(run("client", "valid", dir), /history unavailable/);
      args.push("--resume", join(dir, readdirSync(dir)[0]));
      assert.equal(JSON.parse(readFileSync(args[1])).claimTx, undefined);
    }
    const receive = flow === "receive";
    const log = run(receive ? "receive" : "client", "complete", dir, ...args);
    const ops = receive ? ["approve", "lock", "claim-arkade"] : flow === "resume" ? ["claim-usdc"] : ["fund", "claim-usdc"];
    assert.deepEqual(log.match(/WALLET .*/g), ops.map(op => "WALLET " + op + " saved"));
    if (!receive) assert.match(log, /claim time 30\n/);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const path = join(dir, files[0]);
    if (flow === "resume") assert.equal(path, args[1]);
    const note = JSON.parse(readFileSync(path));
    assert.equal(files[0], "arkade-" + (receive ? "receive" : "swap") + "-" + note.paymentHash.slice(0, 12) + ".json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(note.evmAmount, "160000");
    assert.ok(note.evmSwapKey && note.validUntil);
    if (receive) assert.equal(note.claimArkTxid, "arkade-claim-id");
    else {
      assert.equal(note.fundTxid, "test-id");
      assert.equal(note.claimTx, "usdc-claim-id");
    }
  });
}
