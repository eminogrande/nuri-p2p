import fs from "node:fs";
import { getBytes, JsonRpcProvider, keccak256, sha256, toBeHex, toQuantity } from "ethers";
import { V6, USDC, swap } from "../../src/arkade-safety.mjs";
import { DEFAULT_RPCS } from "../../src/constants.mjs";

const { TEST_NOTES, TEST_SCENARIO } = process.env;
const { runtime } = JSON.parse(fs.readFileSync("src/abi/erc20swap-v6.json"));
const control = JSON.parse(fs.readFileSync("proofs/arkade-swap-d4352cb6a710.json"));
const key = "22".repeat(32), script = "5120" + key;
const signer = "0x" + "11".repeat(20);
const now = Math.floor(Date.now() / 1000), height = 78000000;
let approved = false, funded = process.argv.includes("--resume"), claimed = false, elapsed = 0, reads = 0;
const receive = process.argv[1].endsWith("arkade-receive.mjs");
const succeeds = TEST_SCENARIO === "complete";
Date.now = () => (now + elapsed) * 1000;
if (TEST_SCENARIO === "payout" || succeeds) globalThis.setTimeout = (cb, ms) => { elapsed += ms / 1000; cb(); };
const externalError = () => { throw Error("https://dummy.invalid/provider-marker signed-marker"); };
// The real sendWithFreshNonce and waitForReceipt use new ethers providers.
// No network calls or real signers are available in this process.
JsonRpcProvider.prototype.send = externalError;
JsonRpcProvider.prototype.getTransactionReceipt = async hash => ({ hash, status: 1, blockNumber: height });
JsonRpcProvider.prototype.getTransactionCount = async () => {
  const attempt = Math.ceil(++reads / DEFAULT_RPCS.length);
  if (reads % DEFAULT_RPCS.length === 0) {
    if (TEST_SCENARIO === "delay" || TEST_SCENARIO === "delay-approval" ||
        (TEST_SCENARIO === "retry" && attempt === 2)) elapsed += 100;
    console.log("nonce reads", reads, "at", elapsed);
  }
  return attempt;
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
export const mkdirSync = () => {}, writeFileSync = () => {};
export const deriveNostrIdentity = externalError;
export function claimSwapScript(ctx, covenant, outputs, secret, address) {
  const note = savedNote();
  if (!succeeds || !funded || address !== note.payoutAddress || outputs[0].txid !== key ||
      outputs[0].value !== note.toAmountSats || sha256(secret) !== "0x" + note.paymentHash) externalError();
  event("claim-arkade");
  claimed = true;
  return "arkade-claim-id";
}
export async function findLockups() {
  if (claimed) return [];
  if (TEST_SCENARIO !== "payout" && !succeeds) externalError();
  if (elapsed < 30) return [];
  return [{ txid: key, vout: 0, value: 350, createdAt: new Date(now * 1000), expiresAt: now + 999 }];
}
export const openContext = async () => ({
  identity: { xOnlyPublicKey: () => getBytes("0x" + key) }, unilateralDelays: {},
  wallet: { arkServerPublicKey: getBytes("0x" + key), getAddress: () => "local", getBalance: () => ({ available: 500 }),
    send({ address, amount }) {
      if (address !== savedNote().covenantAddress || amount !== 500) externalError();
      event("fund"); funded = true; return "test-id";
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
globalThis.fetch = async (_, { body }) => {
  const r = JSON.parse(body);
  return { json: () => ({
    type: "rfq_quote", v: 1, pair: r.amountSats ? "arkade:BTC->ethereum:" + USDC : "ethereum:" + USDC + "->arkade:BTC",
    rfq_id: r.rfqId, from_amount: r.amountSats ?? "160000", to_amount: r.amountSats ? "160000" : 350,
    solver_pubkey: key, valid_until: now + (["delay", "delay-approval", "retry"].includes(TEST_SCENARIO) ? 250 : 900),
    refund_locktime: now + (r.amountSats ? 33000 : 12000),
    profile: { evm_contract_address: V6, evm_chain_id: 8453, payment_hash: r.paymentHash,
      ...(r.amountSats ? { evm_refund_address: signer, evm_timeout_block: height + (TEST_SCENARIO === "delay" ? 9500 : 100000) } : { evm_claim_address: signer }),
      receiver_pk_script: script, solver_refund_pk_script: script, lockup_address: "covenant",
      min_confirmations: TEST_SCENARIO === "slow" ? 2501 : 151, min_age_seconds: TEST_SCENARIO === "slow" ? 500 : 30 },
  }) };
};
export const ethers = {
  formatUnits: () => "0",
  Wallet: class {
    constructor(_, provider) { this.address = signer; this.provider = provider; }
    getAddress() { return this.address; }
    getNonce(tag) {
      if (tag !== "pending") externalError();
      if (TEST_SCENARIO === "delay") elapsed += 120;
      console.log("claim nonce at", elapsed);
      return 7;
    }
    sendTransaction(tx) {
      if (tx.chainId !== 8453 || tx.nonce !== (receive ? reads / DEFAULT_RPCS.length : 7)) externalError();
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
    getBlock(tag) {
      return { timestamp: now + elapsed - (tag === "latest" ? 0 : TEST_SCENARIO === "future" ? -3 : 30),
        number: tag === "latest" ? height + 5 * elapsed : tag, baseFeePerGas: 1n };
    }
    getCode(to) { return to === V6 ? runtime : "0x01"; }
    send(method, params) {
      if (method === "eth_chainId") {
        console.log("identity read");
        if (TEST_SCENARIO === "offline") externalError();
        return TEST_SCENARIO === "wrong" || (approved && !succeeds) ? "0x1" : "0x2105";
      }
      const [{ to, data }, tag] = params;
      if (to === USDC || data === swap.encodeFunctionData("version")) return toBeHex(6, 32);
      if (swap.parseTransaction({ data }).name === "hashValues") return keccak256("0x" + data.slice(10));
      if (funded && !succeeds && tag !== "latest") {
        console.log("history unavailable");
        externalError();
      }
      if (funded) return toBeHex(!claimed && (tag === "latest" || elapsed >= 30) ? 1 : 0, 32);
      const positive = data === swap.encodeFunctionData("swaps", [control.evmSwapKey]) && tag === toQuantity(control.claimBlock - 1);
      return toBeHex(positive && TEST_SCENARIO !== "zeros" ? 1 : 0, 32);
    }
  },
};
