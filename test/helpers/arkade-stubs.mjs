import fs from "node:fs";
import { getBytes, getNumber, JsonRpcProvider, keccak256, sha256, toBeHex, toQuantity } from "ethers";
import { V6, USDC, swap } from "../../src/arkade-safety.mjs";
import { DEFAULT_RPCS } from "../../src/constants.mjs";

const { TEST_NOTES, TEST_SCENARIO } = process.env;
const { runtime } = JSON.parse(fs.readFileSync("src/abi/erc20swap-v6.json"));
const control = JSON.parse(fs.readFileSync("proofs/arkade-swap-d4352cb6a710.json"));
const key = "22".repeat(32), script = "5120" + key;
const signer = "0x" + "11".repeat(20);
const phase = TEST_SCENARIO.endsWith("phase");
const now = phase ? 1798660221 : Math.floor(Date.now() / 1000), height = phase ? 77349228 : 78000000;
let approved = false, funded = process.argv.includes("--resume"), claimed = false, elapsed = 0, reads = 0;
const receive = process.argv[1].endsWith("arkade-receive.mjs");
const succeeds = ["complete", "mapping-latest", "phase", "interrupted", "send-lag", "override-config",
  "nonce-zero", "nonce-mixed", "bitcoin-at", "bitcoin-above", "bitcoin-replacement"].includes(TEST_SCENARIO);
// Keep real timers while the signed relay exchange is in flight.
function simulateClock() {
  Date.now = () => (now + elapsed) * 1000;
  globalThis.setTimeout = (cb, ms) => { elapsed += ms / 1000; cb(); };
}
if (!process.env.TEST_OPEN) simulateClock();
const externalError = () => { throw Error("https://dummy.invalid/provider-marker signed-marker"); };
// The real sendWithFreshNonce and waitForReceipt use new ethers providers.
// No network calls or real signers are available in this process.
JsonRpcProvider.prototype.getTransactionReceipt = async hash => ({ hash, status: 1, blockNumber: height });
JsonRpcProvider.prototype.send = async (method, [address, tag]) => {
  if (method !== "eth_getTransactionCount" || address !== signer || tag !== "latest") externalError();
  const attempt = Math.ceil(++reads / DEFAULT_RPCS.length);
  if (reads % DEFAULT_RPCS.length === 0) {
    if (TEST_SCENARIO === "delay" || TEST_SCENARIO === "delay-approval" ||
        (TEST_SCENARIO === "retry" && attempt === 2)) elapsed += 100;
    console.log("nonce reads", reads, "at", elapsed);
  }
  if (TEST_SCENARIO === "nonce-space") return "   ";
  if (TEST_SCENARIO === "nonce-padded" || (approved && TEST_SCENARIO === "nonce-after-approval")) return toBeHex(0, 32);
  if (TEST_SCENARIO === "nonce-zero") return toQuantity(attempt - 1);
  if (TEST_SCENARIO === "nonce-mixed")
    return ["0x0", "0x00ff", "   ", toQuantity(attempt)][(reads - 1) % DEFAULT_RPCS.length];
  return toQuantity(attempt);
};
const savedNote = () => {
  const files = fs.readdirSync(TEST_NOTES);
  if (files.length !== 1) externalError();
  const file = TEST_NOTES + "/" + files[0];
  if ((fs.statSync(file).mode & 0o777) !== 0o600) externalError();
  const note = JSON.parse(fs.readFileSync(file));
  if (!note.evmSwapKey || !files[0].endsWith(note.paymentHash.slice(0, 12) + ".json")) externalError();
  return note;
};
const event = name => { savedNote(); console.log("WALLET", name, "saved"); };
export const readFileSync = path => path.endsWith("keys.json") ? "{}" : fs.readFileSync(path, "utf8");
export const mkdirSync = () => {};
export function writeFileSync(path, data) {
  if (path.includes("/proofs/arkade-receive-")) {
    const proof = JSON.parse(data);
    if ("preimage" in proof || data.includes(savedNote().preimage)) externalError();
    console.log("proof finality", JSON.stringify(proof.arkadeFinality));
  }
}
let identity;
if (process.env.TEST_OPEN) {
  const { getPublicKey, generateSecretKey } = await import("nostr-tools/pure");
  // The relay test can give its bidder the same synthetic identity.
  const secretKey = process.env.TEST_ACTOR ? new Uint8Array(32).fill(Number(process.env.TEST_ACTOR)) : generateSecretKey();
  identity = { secretKey, pubkey: getPublicKey(secretKey) };
}
export const deriveNostrIdentity = () => identity ?? externalError();
export function claimSwapScript(ctx, covenant, outputs, secret, address) {
  const note = savedNote();
  event("claim-arkade");
  if (!succeeds || !funded || address !== note.payoutAddress || outputs.length !== 1 ||
      outputs[0].txid !== key || outputs[0].vout !== 7 ||
      outputs[0].value !== note.toAmountSats || sha256(secret) !== "0x" + note.paymentHash) externalError();
  console.log("validated claim index", outputs[0].vout);
  claimed = true;
  return "arkade-claim-id";
}
export async function findLockups() {
  if (claimed) return [];
  externalError();
}
const commitment = "44".repeat(32), blockHash = "55".repeat(32);
const replacement = TEST_SCENARIO.startsWith("bitcoin-replacement");
const latePreconfirmed = TEST_SCENARIO === "bitcoin-late-preconfirmed";
const batchExpiry = String(now + (TEST_SCENARIO === "bitcoin-replacement-expiring" ? 380 : 2000));
let lastRead;
function payoutPage(url) {
  const q = url.searchParams;
  if (url.pathname !== "/v1/indexer/vtxos" || q.get("scripts") !== script ||
      q.get("spendableOnly") !== "true" || q.get("page.index") !== "1" || q.get("page.size") !== "2") externalError();
  if (TEST_SCENARIO === "indexer-offline" || (approved && TEST_SCENARIO === "indexer-after-approval")) externalError();
  if (!funded || elapsed < (latePreconfirmed ? 870 : 30)) {
    const page = { current: 1, total: 0, next: 0 };
    if (TEST_SCENARIO === "incomplete-preflight") page.total = 2;
    if (TEST_SCENARIO === "truncated-preflight") page.total = 1;
    if (TEST_SCENARIO === "rounded-preflight")
      return new Response('{"page":{"current":1,"total":0,"next":1e-500},"vtxos":[]}');
    return Response.json({ page, vtxos: [] }, { status: TEST_SCENARIO === "partial-preflight" ? 206 : 200 });
  }
  const page = { current: 1, total: 1, next: 1 };
  const coin = { outpoint: { txid: key, vout: 7 }, amount: "350", script, isSpent: false, isSwept: false,
    isUnrolled: false, spentBy: "", isPreconfirmed: true, depth: 16, commitmentTxids: [commitment],
    createdAt: String(now), expiresAt: String(now + 2000) };
  const final = lastRead === elapsed;
  // A batch creates another outpoint. Only the new leaf is spendable from
  // t=50, before the original could pass its 30-second observation period.
  if (replacement && elapsed < 50) {
    coin.outpoint = { txid: "33".repeat(32), vout: 0 };
    coin.commitmentTxids = ["66".repeat(32)];
  } else if (TEST_SCENARIO.startsWith("bitcoin-") && !TEST_SCENARIO.endsWith("preconfirmed")) {
    coin.depth = 0;
    coin.isPreconfirmed = false;
    coin.expiresAt = batchExpiry;
    if (replacement) coin.createdAt = String(now + 50);
    if (final && TEST_SCENARIO === "bitcoin-changed") coin.commitmentTxids = ["66".repeat(32)];
    if (final && TEST_SCENARIO === "bitcoin-downgrade") Object.assign(coin, { depth: 1, isPreconfirmed: true });
  }
  if ((replacement || latePreconfirmed) && !final && [30, 50, 870, 895].includes(elapsed))
    console.log("indexer", coin.isPreconfirmed ? "preconfirmed" : "batch", elapsed);
  if (final) console.log("final payout read");
  if (final || TEST_SCENARIO.startsWith("early-")) {
    const scenario = TEST_SCENARIO.replace(/^early-/, "");
    const bad = { spent: { isSpent: true, spentBy: key }, swept: { isSwept: true },
      unrolled: { isUnrolled: true }, script: { script: "5120" + "33".repeat(32) },
      txid: { outpoint: { txid: "0".repeat(64), vout: 7 } }, vout: { outpoint: { txid: key, vout: 2 ** 32 } },
      reference: { arkTxid: "33".repeat(32) }, fractional: { amount: "349.99999999999999" } };
    if (scenario === "incomplete") page.total = 2;
    Object.assign(coin, bad[scenario]);
  }
  lastRead = elapsed;
  const body = { page, vtxos: [coin] };
  if (final) {
    if (TEST_SCENARIO === "partial-final") return Response.json(body, { status: 206 });
    if (TEST_SCENARIO === "range-final") return Response.json(body, { headers: { "Content-Range": "bytes 0-90/110" } });
    if (TEST_SCENARIO === "truncated-final") return new Response(JSON.stringify(body).slice(0, -1));
    if (TEST_SCENARIO === "empty-final") return Response.json({ page: { current: 1, total: 0, next: 0 }, vtxos: [] });
    if (TEST_SCENARIO === "missing-row-final") body.vtxos = [];
    if (TEST_SCENARIO.startsWith("rounded-")) {
      const field = TEST_SCENARIO.slice("rounded-".length);
      const wire = JSON.stringify(body);
      return new Response(field === "vout" ? wire.replace('"vout":7', '"vout":6.9999999999999999') :
        wire.replace('"' + field + '":1', '"' + field + '":1.00000000000000001'));
    }
  }
  return Response.json(body);
}
export const openContext = async () => ({
  identity: { xOnlyPublicKey: () => getBytes("0x" + (identity?.pubkey ?? key)) }, unilateralDelays: {},
  wallet: { indexerProvider: { serverUrl: "https://indexer.invalid/" }, onchainProvider: { baseUrl: "https://bitcoin.invalid/api" },
    arkServerPublicKey: getBytes("0x" + key), getAddress: () => "local", getBalance: () => ({ available: 500 }),
    async send({ address, amount }) {
      if (address !== savedNote().covenantAddress || amount !== 500) externalError();
      event("fund"); funded = true;
      if (process.env.TEST_PAUSE_FUNDED) await new Promise(resolve => process.stdin.once("data", resolve));
      return "test-id";
    } },
});
export const ArkAddress = { decode: () => ({ pkScript: getBytes("0x" + script) }) };
export class RestEmulatorProvider { getInfo() { return { signerPubkey: key }; } }
export class CovenantSwapScript {
  pkScript = getBytes("0x" + script);
  address() { return { encode: () => "covenant" }; }
}
export const clientFundedLockupScript = () => new CovenantSwapScript();
export const scriptHashFromPaymentHash = () => new Uint8Array(20);
export const evmSendRequest = x => x, evmReceiveRequest = x => ({ ...x, evmAmount: String(x.evmAmount), profile: { evm_refund_address: signer } });
export const readEvmReceiveQuote = x => x;
globalThis.fetch = async (target, { body }) => {
  if (target instanceof URL && target.href === `https://indexer.invalid/v1/indexer/vtxo/${key}/7/chain`) {
    if (replacement) console.log("batch check", elapsed);
    const expiresAt = batchExpiry;
    return Response.json({ page: null, nextPageToken: "", chain: [
      { txid: key, type: "INDEXER_CHAINED_TX_TYPE_TREE", expiresAt, spends: [commitment] },
      { txid: commitment, type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT", expiresAt, spends: [] },
    ] });
  }
  if (target instanceof URL && target.hostname === "bitcoin.invalid") {
    if (target.pathname === `/api/tx/${commitment}/status`) {
      // The at-threshold case first sees a mempool tx, then one block, then two.
      if (TEST_SCENARIO === "bitcoin-zero" || (TEST_SCENARIO === "bitcoin-at" && elapsed === 60))
        return Response.json({ confirmed: false });
      return Response.json({ confirmed: true, block_height: 100, block_hash: blockHash });
    }
    if (target.pathname === "/api/block-height/100") {
      if (TEST_SCENARIO === "bitcoin-stale") elapsed += 6;
      return new Response(blockHash);
    }
    if (target.pathname === "/api/blocks/tip/height") {
      if (replacement) {
        const secondBlock = TEST_SCENARIO === "bitcoin-replacement-late" ? 900 : 895;
        return new Response(elapsed < secondBlock ? "100" : "101");
      }
      const tip = TEST_SCENARIO === "bitcoin-above" ? 102 :
        TEST_SCENARIO === "bitcoin-below" || (TEST_SCENARIO === "bitcoin-at" && elapsed < 70) ? 100 : 101;
      return new Response(String(tip));
    }
    externalError();
  }
  if (target instanceof URL && target.hostname === "indexer.invalid")
    return payoutPage(target);
  const r = JSON.parse(body);
  if (phase) elapsed = 2;
  const quote = {
    type: "rfq_quote", v: 1, pair: r.amountSats ? "arkade:BTC->ethereum:" + USDC : "ethereum:" + USDC + "->arkade:BTC",
    rfq_id: r.rfqId, from_amount: r.amountSats ?? "160000", to_amount: r.amountSats ? "160000" : 350,
    solver_pubkey: key, valid_until: now + (TEST_SCENARIO === "short-quote" ? 197 :
      ["delay", "delay-approval", "retry"].includes(TEST_SCENARIO) ? 250 : 900),
    refund_locktime: phase ? 1798673022 : now + (TEST_SCENARIO.endsWith("-lag") ? 32200 :
      TEST_SCENARIO === "higher-send" ? 32192 : r.amountSats ? 33000 : 12000),
    profile: { evm_contract_address: V6, evm_chain_id: 8453, payment_hash: r.paymentHash,
      ...(r.amountSats ? { evm_refund_address: signer, evm_timeout_block: height + (TEST_SCENARIO === "delay" ? 9500 : 100000) } : { evm_claim_address: signer }),
      receiver_pk_script: script, solver_refund_pk_script: script, lockup_address: "covenant",
      min_confirmations: TEST_SCENARIO === "slow" ? 2501 : 151, min_age_seconds: TEST_SCENARIO === "slow" ? 500 : 30 },
  };
  if (TEST_SCENARIO === "quote-rounded") return new Response(JSON.stringify(quote)
    .replace('"from_amount":500', '"from_amount":500.00000000000000001')
    .replace('"to_amount":350', '"to_amount":349.9999999999999999'));
  if (TEST_SCENARIO === "quote-range") return Response.json(quote, { headers: { "Content-Range": "bytes 0-90/110" } });
  if (TEST_SCENARIO === "quote-short") return new Response(JSON.stringify(quote).slice(0, -1), { status: 201 });
  const status = { "quote-error": 500, "quote-partial": 206, "quote-accepted": 202 }[TEST_SCENARIO];
  return Response.json(quote, { status: status ?? (TEST_SCENARIO === "complete" ? 201 : 200) });
};
export const ethers = {
  formatUnits: () => "0",
  Wallet: class {
    constructor(_, provider) { this.address = signer; this.provider = provider; }
    getAddress() { return this.address; }
    // Keep ethers' coercion if a client regresses to the normalized getter.
    getNonce(tag) { return getNumber(this.provider.send("eth_getTransactionCount", [signer, tag])); }
    sendTransaction(tx) {
      const zero = TEST_SCENARIO === "nonce-zero";
      const expected = receive ? reads / DEFAULT_RPCS.length - Number(zero) : zero ? 0 : 7;
      if (tx.chainId !== 8453 || tx.nonce !== expected) {
        console.log("unexpected nonce at signer");
        externalError();
      }
      if (tx.maxFeePerGas !== 10_000_000n || tx.maxPriorityFeePerGas !== 500_000n || !tx.gasLimit) externalError();
      if (tx.to === USDC) {
        event("approve");
        approved = true;
        return { hash: "approve-id" };
      }
      const { name, args } = swap.parseTransaction(tx);
      const note = savedNote();
      if (tx.to !== V6 || name !== (receive ? "lock" : "claim") ||
          (receive ? args[0] : sha256(args[0])) !== "0x" + note.paymentHash ||
          args[1] !== BigInt(note.evmAmount) || args[2].toLowerCase() !== USDC ||
          args[3] !== signer || Number(args[4]) !== note.evmTimeoutBlock) externalError();
      event(receive ? "lock" : "claim-usdc");
      if (!receive) console.log("claim time", elapsed);
      if (TEST_SCENARIO === "retry") throw Object.assign(Error("test"), { code: "NONCE_EXPIRED" });
      if (receive) funded = true;
      else claimed = true;
      return { hash: receive ? "lock-id" : "usdc-claim-id" };
    }
  },
  Contract: class {
    balanceOf() { return 0n; }
    allowance() { return approved || ["payout", "delay", "retry"].includes(TEST_SCENARIO) ? 160000n : 0n; }
    approve = { populateTransaction: () => ({ to: USDC }) };
  },
  JsonRpcProvider: class {
    getCode(to) { return to === V6 ? (TEST_SCENARIO === "runtime" ? "0x00" : runtime) : TEST_SCENARIO === "zero-token" ? "0x0000" : "0x01"; }
    send(method, params) {
      if (method === "eth_getTransactionCount") {
        if (params[0] !== signer || params[1] !== "pending" || TEST_SCENARIO === "nonce-offline") externalError();
        if (TEST_SCENARIO === "nonce-space") return "   ";
        if (TEST_SCENARIO === "nonce-zero") return "0x0";
        if (!funded) {
          console.log("pending nonce preflight");
          return TEST_SCENARIO === "invalid-nonce" ? -1 : "0x3";
        }
        if (TEST_SCENARIO === "nonce-after-funding") {
          console.log("fresh nonce unavailable");
          externalError();
        }
        if (TEST_SCENARIO === "delay") elapsed += 120;
        console.log("claim nonce at", elapsed);
        return TEST_SCENARIO === "nonce-padded" ? toBeHex(0, 32) : "0x7";
      }
      if (method === "eth_chainId") {
        simulateClock();
        console.log("identity read");
        if (TEST_SCENARIO === "offline") externalError();
        return TEST_SCENARIO === "wrong" || (approved && TEST_SCENARIO === "valid") ? "0x1" : "0x2105";
      }
      const lagBlocks = TEST_SCENARIO.endsWith("-lag") && !funded ? 6 : 0;
      const current = phase && elapsed ? 77349232 + (funded ? 1 : 0) + (elapsed - 2) * 5 : height + elapsed * 5 - lagBlocks;
      const time = n => {
        if (n !== current && TEST_SCENARIO === "future") return Date.now() + 3000;
        if (n !== current && TEST_SCENARIO === "short-interval") return Date.now() - 29000;
        return now * 1000 + (phase ? 200 : 0) + (n - height) * 200;
      };
      if (method === "eth_getBlockByNumber") {
        const n = params[0] === "latest" ? current : Number(params[0]);
        const zero = TEST_SCENARIO === "zero-fee" || (TEST_SCENARIO === "fee-after" && (receive ? approved : elapsed >= 30));
        return { number: toQuantity(n), timestamp: toQuantity(Math.floor(time(n) / 1000)),
          timestampMs: TEST_SCENARIO === "no-phase" ? undefined : toQuantity(time(n)),
          baseFeePerGas: TEST_SCENARIO === "null-fee" ? null : toQuantity(zero ? 0 : 5_000_000) };
      }
      const [{ to, data }, tag] = params;
      if (to === "0x4200000000000000000000000000000000000030") {
        const fallback = TEST_SCENARIO === "recent-fallback" || (funded && TEST_SCENARIO === "changed");
        return toBeHex(time(fallback ? current : Number(tag)), 32);
      }
      if (to === USDC) return toBeHex(TEST_SCENARIO === "decimals" ? 18 : 6, 32);
      if (data === swap.encodeFunctionData("version")) return toBeHex(TEST_SCENARIO === "version" ? 5 : 6, 32);
      if (swap.parseTransaction({ data }).name === "hashValues") return keccak256("0x" + data.slice(10));
      if (funded && ["valid", "resume", "payout"].includes(TEST_SCENARIO) && tag !== "latest") {
        console.log("history unavailable");
        externalError();
      }
      if (data === swap.encodeFunctionData("swaps", [control.evmSwapKey])) {
        const lost = TEST_SCENARIO === "zeros" || (funded && ["changed", "lost-control"].includes(TEST_SCENARIO));
        return toBeHex(!lost && tag === toQuantity(control.claimBlock - 1) ? 1 : 0, 32);
      }
      if (tag === "latest") {
        if (TEST_SCENARIO === "latest-offline" || (approved && TEST_SCENARIO === "latest-after-approval")) externalError();
        if (TEST_SCENARIO === "latest-empty") return "0x";
        if (TEST_SCENARIO === "latest-two") return toBeHex(2, 32);
        if (TEST_SCENARIO === "latest-true") return toBeHex(1, 32);
        if (funded && TEST_SCENARIO === "latest-after-funding") return "0x";
      }
      if (TEST_SCENARIO === "interrupted" && elapsed === 25) return toBeHex(0, 32);
      const present = tag === "latest" || TEST_SCENARIO === "mapping-latest" ||
        (TEST_SCENARIO !== "mapping-zero" && Number(tag) >= height);
      return toBeHex(funded && !claimed && present ? 1 : 0, 32);
    }
  },
};
