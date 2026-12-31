import fs from "node:fs";
import { getBytes, keccak256, toBeHex, toQuantity } from "ethers";
import { V6, USDC, swap } from "../../src/arkade-safety.mjs";

const { TEST_NOTES, TEST_SCENARIO } = process.env;
const { runtime } = JSON.parse(fs.readFileSync("src/abi/erc20swap-v6.json"));
const control = JSON.parse(fs.readFileSync("proofs/arkade-swap-d4352cb6a710.json"));
const key = "22".repeat(32), script = "5120" + key;
const signer = "0x" + "11".repeat(20);
const now = Math.floor(Date.now() / 1000), height = 78000000;
let approved = false, funded = false, elapsed = 0;
Date.now = () => (now + elapsed) * 1000;
if (TEST_SCENARIO === "payout") globalThis.setTimeout = cb => { elapsed += 30; cb(); };
const externalError = () => { throw Error("https://dummy.invalid/provider-marker signed-marker"); };
const event = name => {
  const saved = fs.readdirSync(TEST_NOTES).some(file => file.endsWith(".json") && (fs.statSync(TEST_NOTES + "/" + file).mode & 0o777) === 0o600);
  console.log("WALLET", name, saved ? "saved" : "missing");
};
export const readFileSync = path => path.endsWith("keys.json") ? "{}" : fs.readFileSync(path, "utf8");
export const mkdirSync = externalError, writeFileSync = externalError;
export const deriveNostrIdentity = externalError;
export function claimSwapScript() { event("claim"); externalError(); }
export function findLockups() {
  if (TEST_SCENARIO !== "payout") externalError();
  return [{ txid: key, vout: 0, value: 350, createdAt: new Date(now * 1000), expiresAt: now + 999 }];
}
export const openContext = async () => ({
  identity: { xOnlyPublicKey: () => getBytes("0x" + key) }, unilateralDelays: {},
  wallet: { arkServerPublicKey: getBytes("0x" + key), getAddress: () => "local", getBalance: () => ({ available: 500 }),
    send() { event("fund"); funded = true; return "test-id"; } },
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
    solver_pubkey: key, valid_until: now + 900, refund_locktime: now + (r.amountSats ? 33000 : 12000),
    profile: { evm_contract_address: V6, evm_chain_id: 8453, payment_hash: r.paymentHash,
      ...(r.amountSats ? { evm_refund_address: signer, evm_timeout_block: height + 100000 } : { evm_claim_address: signer }),
      receiver_pk_script: script, solver_refund_pk_script: script, lockup_address: "covenant", min_confirmations: 151, min_age_seconds: 30 },
  }) };
};
export const ethers = {
  Wallet: class {
    constructor(_, provider) { this.address = signer; this.provider = provider; }
    sendTransaction() { event("claim"); externalError(); }
  },
  Contract: class {
    allowance() { return approved || TEST_SCENARIO === "payout" ? 160000n : 0n; }
    approve = { populateTransaction: () => ({ to: USDC }) };
  },
  JsonRpcProvider: class {
    getBlock(tag) {
      return { timestamp: now + elapsed - (tag === "latest" ? 0 : 30),
        number: tag === "latest" ? height + 5 * elapsed : tag, baseFeePerGas: 1n };
    }
    getCode(to) { return to === V6 ? runtime : "0x01"; }
    send(method, params) {
      if (method === "eth_chainId") {
        console.log("identity read");
        if (TEST_SCENARIO === "offline") externalError();
        return TEST_SCENARIO === "wrong" || approved ? "0x1" : "0x2105";
      }
      const [{ to, data }, tag] = params;
      if (to === USDC || data === swap.encodeFunctionData("version")) return toBeHex(6, 32);
      if (swap.parseTransaction({ data }).name === "hashValues") return keccak256("0x" + data.slice(10));
      if ((funded || TEST_SCENARIO === "resume") && tag !== "latest") {
        console.log("history unavailable");
        externalError();
      }
      if (tag === "latest") return toBeHex(1, 32);
      const positive = data === swap.encodeFunctionData("swaps", [control.evmSwapKey]) && tag === toQuantity(control.claimBlock - 1);
      return toBeHex(positive && TEST_SCENARIO !== "zeros" ? 1 : 0, 32);
    }
  },
};
export async function sendWithFreshNonce(_, tx) {
  event(tx.to === USDC ? "approve" : "lock");
  if (tx.to === USDC) approved = true;
  else funded = true;
  return { tx: { hash: "test-id" }, receipt: { status: 1 } };
}
