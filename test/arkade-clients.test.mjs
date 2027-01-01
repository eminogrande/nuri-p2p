import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { swapKey } from "../src/evm-htlc.mjs";

// Exercise the real config reader without using any installed solver files.
const configs = mkdtempSync(join(tmpdir(), "arkade-config-"));
test.after(() => rmSync(configs, { recursive: true, force: true }));
for (const orderMarginSeconds of [7199, 7200, 7201, null]) {
  writeFileSync(join(configs, String(orderMarginSeconds)),
    JSON.stringify({ rails: { evm: { base: { chainId: 8453, orderMarginSeconds } } } }));
}

function run(client, scenario, dir, ...args) {
  const env = { TEST_NOTES: dir, TEST_SCENARIO: scenario, BASE_RPC: "https://dummy.invalid/provider-marker" };
  const config = { "higher-phase": "7201", "higher-send": "7201", "invalid-config": "null",
    "low-config": "7199", "missing-config": "missing", "override-config": "missing" };
  env.SOLVER_CONFIG = join(configs, config[scenario] ?? "7200");
  if (scenario === "ambiguous-config") env.SOLVER_CONFIG_JSON = "{}";
  if (["strict-phase", "strict-lag", "override-config"].includes(scenario)) env.NURI_ORDER_MARGIN_SECONDS = "7200";
  if (scenario !== "missing") Object.assign(env, { NURI_MIN_SATS: "350", NURI_MIN_USDC_UNITS: "160000" });
  if (scenario.startsWith("bitcoin-")) env.NURI_MIN_ARKADE_BTC_CONFIRMATIONS = "2";
  else if (client === "receive" && scenario !== "no-policy") env.NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE = scenario === "wrong-policy" ? "true" : "1";
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", "./test/helpers/arkade-loader.mjs",
    "scripts/arkade-" + client + ".mjs", ...args], { env, encoding: "utf8", timeout: 10000 });
  const log = result.stdout + result.stderr;
  const success = ["complete", "mapping-latest", "phase", "interrupted", "send-lag", "override-config",
    "nonce-zero", "nonce-mixed", "bitcoin-at", "bitcoin-above", "bitcoin-replacement"].includes(scenario);
  assert.equal(result.status, success ? 0 : scenario === "mapping-zero" ? 4 : 1, log.slice(-1300));
  assert.doesNotMatch(log, /provider-marker|signed-marker|unexpected nonce at signer/);
  return log;
}

function notes(t) {
  const dir = mkdtempSync(join(tmpdir(), "arkade-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const client of ["client", "receive"]) {
  test(client + " rejects failed or partial HTTP quotes even with matching terms", t => {
    for (const scenario of ["quote-error", "quote-partial", "quote-range", "quote-accepted", "quote-short", "quote-rounded"]) {
      const dir = notes(t);
      const log = run(client, scenario, dir);
      assert.match(log, /quote response|external error|integer/);
      assert.doesNotMatch(log, /quote received|WALLET/);
      assert.deepEqual(readdirSync(dir), []);
    }
  });

  test(client + " needs readable false at latest before spending and a fresh true for disclosure", t => {
    for (const [scenario, reason] of [["latest-offline", /external error/], ["latest-empty", /unreadable contract/],
      ["latest-two", /invalid lock/], ["latest-true", /unexpected current lock/]]) {
      const dir = notes(t);
      const log = run(client, scenario, dir);
      assert.match(log, reason);
      assert.doesNotMatch(log, /WALLET/);
      assert.deepEqual(readdirSync(dir), []);
    }
    const later = run(client, "latest-after-funding", notes(t));
    assert.match(later, /unreadable contract/);
    assert.doesNotMatch(later, /WALLET claim/);
    if (client === "receive") {
      const lost = run(client, "latest-after-approval", notes(t));
      assert.deepEqual(lost.match(/WALLET .*/g), ["WALLET approve saved"]);
    }
  });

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

test("raw pending and latest nonces reject malformed replies before conversion and preserve zero", t => {
  for (const client of ["client", "receive"]) {
    const bad = run(client, "nonce-space", notes(t));
    assert.doesNotMatch(bad, /WALLET/);
    assert.match(bad, /invalid .*nonce|external error/);
    const zero = run(client, "nonce-zero", notes(t));
    assert.match(zero, /WALLET claim-/);
  }
  const padded = run("client", "nonce-padded", notes(t));
  assert.match(padded, /pending nonce preflight[\s\S]*WALLET fund saved[\s\S]*invalid .*nonce/);
  assert.doesNotMatch(padded, /WALLET claim/);
  assert.doesNotMatch(run("receive", "nonce-padded", notes(t)), /WALLET/);
  assert.match(run("receive", "nonce-mixed", notes(t)), /WALLET claim-arkade saved/);
  assert.deepEqual(run("receive", "nonce-after-approval", notes(t)).match(/WALLET .*/g), ["WALLET approve saved"]);
});

test("rounded JSON tokens cannot stand in for the final outpoint or page fields", t => {
  for (const field of ["preflight", "vout", "current", "total", "next"]) {
    const log = run("receive", "rounded-" + field, notes(t));
    assert.match(log, /integer|external error/);
    if (field === "preflight") assert.doesNotMatch(log, /WALLET/);
    else assert.match(log, /final payout read/);
    assert.doesNotMatch(log, /WALLET claim/);
  }
});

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

test("receive validates the final raw spend state, script and outpoint before releasing the secret", t => {
  for (const scenario of ["spent", "swept", "unrolled", "script", "txid", "vout"]) {
    const log = run("receive", scenario, notes(t));
    assert.match(log, /WALLET lock saved/);
    assert.match(log, /final payout read\nFAILED: ambiguous or unusable Arkade payout/);
    assert.doesNotMatch(log, /WALLET claim/);
  }
});

test("raw spend references, incomplete pages and fractional amounts stop both initial and final payout reads", t => {
  for (const prefix of ["early-", ""]) {
    for (const scenario of ["reference", "incomplete", "fractional"]) {
      const log = run("receive", prefix + scenario, notes(t));
      assert.match(log, /WALLET lock saved/);
      assert.equal(log.includes("final payout read"), prefix === "");
      assert.match(log, scenario === "incomplete" ? /incomplete Arkade payout page/ : /unusable Arkade payout/);
      assert.doesNotMatch(log, /WALLET claim/);
    }
  }
});

test("claim read outages stop funding and receive rechecks its indexer after approval", t => {
  for (const [client, scenario] of [["client", "nonce-offline"], ["client", "invalid-nonce"],
    ["receive", "indexer-offline"], ["receive", "incomplete-preflight"], ["receive", "truncated-preflight"]]) {
    const dir = notes(t);
    const log = run(client, scenario, dir);
    assert.match(log, /external error|invalid RPC nonce|incomplete Arkade payout page/);
    assert.doesNotMatch(log, /WALLET/);
    assert.deepEqual(readdirSync(dir), []);
  }
  const after = run("receive", "indexer-after-approval", notes(t));
  assert.deepEqual(after.match(/WALLET .*/g), ["WALLET approve saved"]);
  const lost = run("client", "nonce-after-funding", notes(t));
  assert.deepEqual(lost.match(/WALLET .*/g), ["WALLET fund saved"]);
  assert.match(lost, /pending nonce preflight[\s\S]*WALLET fund saved[\s\S]*fresh nonce unavailable/);
});

test("partial indexer responses refuse before approval and on the last read", t => {
  for (const scenario of ["partial-preflight", "partial-final", "range-final", "truncated-final", "empty-final", "missing-row-final"]) {
    const dir = notes(t);
    const log = run("receive", scenario, dir);
    if (scenario === "partial-preflight") {
      assert.deepEqual(readdirSync(dir), []);
      assert.doesNotMatch(log, /WALLET/);
    } else {
      assert.match(log, /final payout read/);
      assert.doesNotMatch(log, /WALLET claim/);
    }
    assert.match(log, /payout query unavailable|payout changed|incomplete Arkade payout page|external error/);
  }
});

test("send lag uses the solver margin while explicit minima and invalid sources fail closed", t => {
  assert.match(run("client", "send-lag", notes(t)), /WALLET claim-usdc saved/);
  assert.match(run("client", "override-config", notes(t)), /WALLET claim-usdc saved/);
  for (const scenario of ["strict-lag", "higher-send", "ambiguous-config", "missing-config", "low-config"]) {
    const dir = notes(t);
    const log = run("client", scenario, dir);
    assert.match(log, /margin/);
    assert.doesNotMatch(log, /WALLET/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("7199.2 s clears a derived 7199 s minimum but never an explicit or derived 7200 s minimum", t => {
  const log = run("receive", "phase", notes(t));
  assert.deepEqual(log.match(/WALLET .*/g), ["WALLET approve saved", "WALLET lock saved", "WALLET claim-arkade saved"]);
  for (const scenario of ["strict-phase", "higher-phase", "invalid-config", "short-quote"]) {
    const refused = run("receive", scenario, notes(t));
    assert.match(refused, scenario === "short-quote" ? /quote expires/ : /margin/);
    assert.doesNotMatch(refused, /WALLET/);
  }
});

test("receive defaults to refusal without an explicit policy and rejects unfinishable waits", t => {
  for (const scenario of ["no-policy", "wrong-policy", "slow"]) {
    const dir = notes(t);
    const log = run("receive", scenario, dir);
    assert.match(log, scenario === "slow" ? /polling window/ : /NURI_ACCEPT_SPENDABLE_AND_AGED_ARKADE=1/);
    assert.doesNotMatch(log, /WALLET/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

const finality = log => JSON.parse(log.match(/^proof finality (.+)$/m)[1]);

test("receive never submits the preimage for preconfirmation, zero or shallow Bitcoin depth, or changed final evidence", t => {
  for (const [scenario, reason] of [["preconfirmed", /preconfirmed Arkade payout has no Bitcoin settlement/],
    ["zero", /payout unproven/], ["below", /payout unproven/], ["stale", /stale or invalid Base tip/],
    ["changed", /Arkade payout changed/], ["downgrade", /Arkade payout changed/]]) {
    const log = run("receive", "bitcoin-" + scenario, notes(t));
    assert.match(log, /WALLET lock saved/);
    assert.match(log, reason);
    assert.doesNotMatch(log, /WALLET claim|proof finality/);
  }
});

test("receive claims at or above the Bitcoin minimum and publishes the exact commitment evidence", t => {
  for (const [scenario, depth] of [["at", 2], ["above", 3]]) {
    const log = run("receive", "bitcoin-" + scenario, notes(t));
    assert.match(log, /final payout read\nWALLET claim-arkade saved/);
    const { observedAt, ...proof } = finality(log);
    assert.ok(Number.isFinite(Date.parse(observedAt)));
    assert.deepEqual(proof, { txid: "22".repeat(32), vout: 7, isPreconfirmed: false, arkadeChainDepth: 0,
      waived: false, commitmentTxid: "44".repeat(32), blockHeight: 100, blockHash: "55".repeat(32),
      tipHeight: 99 + depth, bitcoinConfirmations: depth, minBitcoinConfirmations: 2 });
  }
});

test("receive observes a new batch leaf afresh and can claim at the last scheduled poll", t => {
  const log = run("receive", "bitcoin-replacement", notes(t));
  assert.match(log, /indexer preconfirmed 30[\s\S]*indexer batch 50/);
  assert.equal(log.match(/batch check \d+/)?.[0], "batch check 80");
  assert.match(log, /batch check 895\nfinal payout read\nWALLET claim-arkade saved/);
  const proof = finality(log);
  assert.equal(proof.txid, "22".repeat(32));
  assert.equal(proof.vout, 7);
  assert.equal(proof.commitmentTxid, "44".repeat(32));
  assert.equal(proof.bitcoinConfirmations, 2);
  assert.equal(proof.waived, false);
});

test("late Bitcoin depth, expiring leaves and persistent preconfirmation preserve the Base refund path", t => {
  for (const [scenario, evidence] of [
    ["bitcoin-replacement-late", /batch check 895[\s\S]*payout unproven, retain the note/],
    ["bitcoin-replacement-expiring", /indexer batch 50[\s\S]*unusable Arkade payout expiry/],
    ["bitcoin-late-preconfirmed", /indexer preconfirmed 895[\s\S]*payout unproven, retain the note/],
    ["bitcoin-preconfirmed", /preconfirmed Arkade payout has no Bitcoin settlement, retain the note/],
  ]) {
    const dir = notes(t);
    const log = run("receive", scenario, dir);
    assert.match(log, evidence);
    assert.deepEqual(log.match(/WALLET .*/g), ["WALLET approve saved", "WALLET lock saved"]);
    assert.doesNotMatch(log, /proof finality|secret is now public/);
    const note = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0])));
    assert.equal(note.claimArkTxid, undefined);
    assert.equal(note.evmTimeoutBlock, 78100000);
    assert.equal(note.evmRefundAddress, "0x" + "11".repeat(20));
    assert.equal(swapKey({
      preimageHash: "0x" + note.paymentHash, amount: BigInt(note.evmAmount), token: note.token,
      claimAddress: note.evmClaimAddress, refundAddress: note.evmRefundAddress, timelock: note.evmTimeoutBlock,
    }, 6), note.evmSwapKey);
  }
});

test("the explicit waiver records preconfirmation and never counts Arkade chain depth as Bitcoin blocks", t => {
  const log = run("receive", "complete", notes(t));
  assert.match(log, /waives Bitcoin settlement and confirmations/);
  const { observedAt, ...proof } = finality(log);
  assert.deepEqual(proof, { txid: "22".repeat(32), vout: 7, isPreconfirmed: true, arkadeChainDepth: 16,
    waived: true, bitcoinConfirmations: null });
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
    if (receive) assert.match(log, /validated claim index 7\n/);
    else {
      assert.match(log, /claim time 30\n/);
      if (flow === "send") assert.match(log, /pending nonce preflight[\s\S]*WALLET fund saved[\s\S]*claim nonce at/);
    }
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
