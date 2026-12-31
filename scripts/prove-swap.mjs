#!/usr/bin/env node
// The missing proof: ONE real BTC <-> USDC swap, Bitcoin mainnet + Base mainnet,
// both halves driven as one swap. Two peers in one process — a direct handshake,
// no relay, no operator.
//
// Roles, forced by who holds the secret (the maker):
//   maker locks BTC to the taker's claim pubkey (refund to maker, +BTC_REFUND_BLOCKS)
//   taker signs a quote; maker verifies it with its own heights
//   maker locks BTC
//   taker locks USDC on Base (claim: maker, refund: taker, timelock = takerRefundAt)
//   maker claims USDC — revealing the secret in calldata
//   taker reads the secret and claims BTC
//
// Dry by default: no key is read, nothing is sent. `--execute` needs all four
// keys. `--refund` does the same locks and nobody claims — it waits hours.
//
//   node scripts/prove-swap.mjs
//   MAKER_BTC_KEY=0x.. MAKER_EVM_KEY=0x.. TAKER_EVM_KEY=0x.. TAKER_BTC_CLAIM_KEY=0x.. \
//     node scripts/prove-swap.mjs --execute
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { ethers } from "ethers";
import * as btc from "@scure/btc-signer";
import { TOKENS, CHAIN_ID, DEFAULT_RPCS } from "../src/constants.mjs";
import { CHAINS } from "../src/settle.mjs";
import { MIN_GAP_SECONDS, BLOCK_SECONDS, takerDeadline } from "../src/settle-htlc.mjs";
import { SCHEMA_VERSION } from "../src/board.mjs";
import { buildQuote, verifyQuote } from "../src/quote.mjs";
import {
  htlcAddress, verifyAddress, readScript, newSecret, pubkey, asBytes, hex,
  tipHeight as btcTipHeight, utxos, broadcast, txStatus, claimTx as btcClaimTx,
  refundTx as btcRefundTx,
} from "../src/btc.mjs";
import {
  swapKeyV3, isLocked, lockTx, claimTx as evmClaimTx, refundTx as evmRefundTx,
  claimWindowOk, preimageFromClaimTx,
} from "../src/evm-htlc.mjs";
import {
  connect, approve, sendWithFreshNonce, ERC20_ABI,
} from "../src/fill.mjs";

const BTC = CHAINS.bitcoin;
const BASE = CHAINS.base;
const USDC = TOKENS.USDC;
const execute = process.argv.includes("--execute");
const refundMode = process.argv.includes("--refund");

const BTC_SATS = BigInt(process.env.BTC_SATS ?? 10000);
const BTC_FEE_SATS = BigInt(process.env.BTC_FEE_SATS ?? 300);
const BTC_REFUND_BLOCKS = Number(process.env.BTC_REFUND_BLOCKS ?? 18);
const USDC_AMOUNT = process.env.USDC_AMOUNT ?? "0.05";
const USDC_UNITS = ethers.parseUnits(USDC_AMOUNT, USDC.decimals);
const USDC_NUM = Number(USDC_UNITS); // swapKey/evm-htlc take a safe integer amount

const say = (...a) => console.log(...a);
const fail = (m) => { console.error("\nFAILED:", m); process.exit(1); };
if (!Number.isSafeInteger(USDC_NUM) || USDC_NUM <= 0) fail("USDC_AMOUNT is out of range for this proof script.");

// --- keys -------------------------------------------------------------------
const KEYS = {
  makerBtc: "MAKER_BTC_KEY",
  makerEvm: "MAKER_EVM_KEY",
  takerEvm: "TAKER_EVM_KEY",
  takerBtc: "TAKER_BTC_CLAIM_KEY",
};
let raw = {};
if (execute) {
  for (const name of Object.values(KEYS)) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(process.env[name] ?? "")) {
      fail(`${name} must be set to 0x + 64 hex chars with --execute`);
    }
    raw[name] = process.env[name];
  }
} else {
  // Placeholders, so the dry run can build every address and the signed quote.
  // They are constants, not keys: nothing here reads env, and nothing is sent.
  raw = {
    MAKER_BTC_KEY: "0x" + "11".repeat(32),
    MAKER_EVM_KEY: "0x" + "22".repeat(32),
    TAKER_EVM_KEY: "0x" + "33".repeat(32),
    TAKER_BTC_CLAIM_KEY: "0x" + "44".repeat(32),
  };
}
const makerBtcKey = raw[KEYS.makerBtc];
const takerBtcKey = raw[KEYS.takerBtc];

// --- the EVM swap contract ---------------------------------------------------
// Not in src/constants.mjs on purpose: it is ours and optional until deployed.
const swapAddress = (() => {
  const env = process.env.NURI_ERC20SWAP;
  if (env) {
    if (!ethers.isAddress(env)) fail("NURI_ERC20SWAP is not an Ethereum address");
    return ethers.getAddress(env);
  }
  const file = new URL("../proofs/erc20swap-deploy.json", import.meta.url);
  if (!existsSync(file)) {
    fail("No ERC20Swap address: set NURI_ERC20SWAP or deploy first with npm run deploy:erc20swap -- --execute.");
  }
  const address = JSON.parse(readFileSync(file, "utf8")).address;
  if (!ethers.isAddress(address)) fail("proofs/erc20swap-deploy.json does not hold a valid address; set NURI_ERC20SWAP.");
  return ethers.getAddress(address);
})();

const provider = await connect();
const makerEvm = new ethers.Wallet(raw[KEYS.makerEvm], provider);
const takerEvm = new ethers.Wallet(raw[KEYS.takerEvm], provider);
if (makerEvm.address === takerEvm.address) fail("maker and taker need different EVM wallets");

const pubkeyBytes = (priv) => asBytes(pubkey(priv));
const makerBtcAddr = btc.p2wpkh(pubkeyBytes(makerBtcKey), btc.NETWORK).address;
const makerBtcScript = btc.p2wpkh(pubkeyBytes(makerBtcKey), btc.NETWORK).script;
const takerBtcAddr = btc.p2wpkh(pubkeyBytes(takerBtcKey), btc.NETWORK).address;

const btcTip = await btcTipHeight(BTC);
const baseTip = await provider.getBlockNumber();
// Deadlines are block heights judged in seconds, so a wrong seconds-per-block turns
// a safe deadline into a lost window — that is exactly how the first live attempt
// died. Measure the cadence and refuse when the chain disagrees with our constant.
const measuredBase = await (async () => {
  const [a, b] = await Promise.all([provider.getBlock(baseTip - 6000), provider.getBlock(baseTip)]);
  return (b.timestamp - a.timestamp) / 6000;
})();
if (measuredBase > BLOCK_SECONDS[BASE] * 2 || measuredBase < BLOCK_SECONDS[BASE] / 2) {
  fail(`Base is producing a block every ${measuredBase.toFixed(3)}s, but settle-htlc assumes ${BLOCK_SECONDS[BASE]}s. Refusing: the deadlines would be judged wrong.`);
}
say(`Bitcoin mainnet tip ${btcTip}, Base mainnet (chainId ${CHAIN_ID}) block ${baseTip}`);
say(`erc20swap ${swapAddress}`);
if (!execute) say("keys: placeholder values — dry run reads no key");

// --- maker: the secret, the intent, the BTC lock -----------------------------
const secret = newSecret();
const makerRefundAt = btcTip + BTC_REFUND_BLOCKS;
const terms = {
  hash: secret.hash,
  claimPubkey: pubkey(takerBtcKey),
  refundPubkey: pubkey(makerBtcKey),
  timeoutBlock: makerRefundAt,
};
const lock = htlcAddress(terms, BTC);
if (!verifyAddress(lock.address, terms, BTC)) fail("the HTLC address does not encode the agreed terms");
const back = readScript(lock.script);
if (back.hash !== terms.hash || back.timeoutBlock !== makerRefundAt) fail("the HTLC script does not read back");
if (verifyAddress(lock.address, { ...terms, timeoutBlock: makerRefundAt + 1 }, BTC)) {
  fail("a tampered timeout produced the same address — the check is worthless");
}

const now = Math.floor(Date.now() / 1000);
const intent = {
  v: SCHEMA_VERSION,
  settle: "htlc-v1",
  by: makerEvm.address,
  id: "0x" + secret.hash, // the hash identifies this one swap
  give: { chain: BTC, asset: "btc", amount: BTC_SATS.toString() },
  want: { chain: BASE, asset: USDC.address, amount: USDC_UNITS.toString() },
  expiry: now + 4 * 3600,
  terms: { hash: secret.hash, makerRefundAt },
  proof: "0x00",
};

// --- taker: the quote --------------------------------------------------------
const takerRefundAt = takerDeadline({
  makerRefundAt, giveHeight: btcTip, wantHeight: baseTip, giveChain: BTC, wantChain: BASE,
});
if (takerRefundAt === null) {
  fail(`the maker's refund deadline (${makerRefundAt}) leaves no safe room for the taker's on Base`);
}
const quote = await buildQuote(intent, {
  hash: secret.hash,
  btcClaimPubkey: pubkey(takerBtcKey),
  evmRefundAddress: takerEvm.address,
  evmTimeoutBlock: takerRefundAt,
  takerRefundAt,
  validUntil: now + 3600,
}, takerEvm);

// --- maker: verify the quote with its OWN heights ----------------------------
const verifyHeights = { [BTC]: await btcTipHeight(BTC), [BASE]: await provider.getBlockNumber() };
const checked = verifyQuote(quote, intent, { now: Math.floor(Date.now() / 1000), heights: verifyHeights });
if (!checked.ok) {
  const why = {
    unsafe_timelocks: "the taker's refund deadline is not early enough before the maker's.",
    expired: "the quote has expired.",
    bad_proof: "the quote is not signed by the taker's EVM address.",
    hash_disagrees_with_intent: "the quote is for a different secret hash.",
    summary_disagrees_with_intent: "the quote advertises a different deal than the intent.",
    wrong_intent: "the quote answers a different intent.",
    evm_timeout_mismatch: "the quote's EVM timelock and refund height disagree.",
  }[checked.reason] ?? `the quote was refused (${checked.reason}).`;
  fail(why);
}
if (quote.terms.btcClaimPubkey.replace(/^0x/, "").toLowerCase() !== pubkey(takerBtcKey)) {
  fail("the quote's claim pubkey is not the taker's BTC claim key.");
}
const makerIn = (makerRefundAt - verifyHeights[BTC]) * BLOCK_SECONDS[BTC];
const takerIn = (takerRefundAt - verifyHeights[BASE]) * BLOCK_SECONDS[BASE];
if (takerIn + MIN_GAP_SECONDS > makerIn) fail("timelocks are not safe with the maker's own chain heights.");

// --- the plan ----------------------------------------------------------------
const evmSwap = {
  preimageHash: "0x" + secret.hash,
  amount: USDC_NUM,
  token: USDC.address,
  claimAddress: makerEvm.address,
  refundAddress: takerEvm.address,
  timelock: takerRefundAt,
};
const key = swapKeyV3(evmSwap);

say("\nplan:");
say(`  maker EVM    ${makerEvm.address}`);
say(`  taker EVM    ${takerEvm.address}`);
say(`  maker BTC    ${makerBtcAddr}`);
say(`  taker BTC    ${takerBtcAddr}`);
say(`  preimage hash ${secret.hash}`);
say(`  htlc         ${lock.address}`);
say(`  BTC          ${BTC_SATS} sats, refund after block ${makerRefundAt} (${BTC_REFUND_BLOCKS} blocks ~${(BTC_REFUND_BLOCKS * 10 / 60).toFixed(1)}h), fee ${BTC_FEE_SATS} sats`);
say(`  USDC         ${USDC_AMOUNT} (${USDC_UNITS} units), taker locks on Base with timelock ${takerRefundAt} (~${Math.round((takerRefundAt - baseTip) * measuredBase / 60)} min away)`);
say(`  swap key     ${key}`);
say(`  refund mode  ${refundMode ? "yes — nobody claims, waits for both deadlines (hours)" : "no — normal claim path"}`);

const executeCmd = [
  "MAKER_BTC_KEY=0x<64 hex>",
  "MAKER_EVM_KEY=0x<64 hex>",
  "TAKER_EVM_KEY=0x<64 hex>",
  "TAKER_BTC_CLAIM_KEY=0x<64 hex>",
  "npm run prove:swap -- --execute" + (refundMode ? " --refund" : ""),
].join(" ");

if (!execute) {
  say("\nDry run. Nothing was broadcast, no key was read.");
  say(`To run for real: ${executeCmd}`);
  process.exit(0);
}

// --- balances before ---------------------------------------------------------
const btcSats = async (address) => (await utxos(BTC, address)).filter((u) => u.confirmed).reduce((s, u) => s + u.value, 0n);
const usdcBal = (who) => new ethers.Contract(USDC.address, ERC20_ABI, provider).balanceOf(who);
const readBalances = async () => ({
  makerUsdc: (await usdcBal(makerEvm.address)).toString(),
  takerUsdc: (await usdcBal(takerEvm.address)).toString(),
  makerBtc: (await btcSats(makerBtcAddr)).toString(),
  takerBtc: (await btcSats(takerBtcAddr)).toString(),
  makerEth: (await provider.getBalance(makerEvm.address)).toString(),
  takerEth: (await provider.getBalance(takerEvm.address)).toString(),
});
const before = await readBalances();
say("\nbalances before:", JSON.stringify(before));

// Pre-flight refusals, all before any funds move.
const spendable = (await utxos(BTC, makerBtcAddr)).filter((u) => u.confirmed);
const spendableSats = spendable.reduce((s, u) => s + u.value, 0n);
if (spendableSats < BTC_SATS + BTC_FEE_SATS) {
  fail(`the maker's BTC wallet has ${spendableSats} confirmed sats; needs ${BTC_SATS + BTC_FEE_SATS} (amount + fee).`);
}
if (BigInt(before.makerEth) === 0n) fail("the maker's EVM wallet has no ETH for gas on Base.");
if (BigInt(before.takerEth) === 0n) fail("the taker's EVM wallet has no ETH for gas on Base.");
if (BigInt(before.takerUsdc) < USDC_UNITS) {
  fail(`the taker has ${before.takerUsdc} USDC units; needs ${USDC_UNITS}.`);
}

// Recovery notes BEFORE any funds move. swaps/ is gitignored: a preimage in git
// is a preimage the whole world can claim with.
const remember = (note) => {
  const dir = new URL("../swaps/", import.meta.url);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = new URL(`swap-${secret.hash.slice(0, 12)}.json`, dir);
  writeFileSync(file, JSON.stringify(note, null, 2), { mode: 0o600 });
  say("wrote recovery note:", file.pathname.split("/").slice(-2).join("/"));
};
remember({
  what: "btc <-> usdc swap recovery note",
  mode: refundMode ? "refund" : "claim",
  created: new Date().toISOString(),
  preimage: secret.preimage,
  preimageHash: secret.hash,
  keys: {
    makerBtc: makerBtcKey,
    makerEvm: raw[KEYS.makerEvm],
    takerEvm: raw[KEYS.takerEvm],
    takerBtc: takerBtcKey,
  },
  addresses: { makerBtcAddr, takerBtcAddr, makerEvm: makerEvm.address, takerEvm: takerEvm.address },
  htlc: { chain: BTC, address: lock.address, script: lock.script, terms },
  evm: { swap: swapAddress, ...evmSwap, key },
  quote,
});
say("recovery note first. the swap starts now.");

// --- waits -------------------------------------------------------------------
const PATIENCE_MS = refundMode ? 6 * 3600 * 1000 : 90 * 60 * 1000;
const waitForBtcTx = async (txid, what) => {
  const until = Date.now() + PATIENCE_MS;
  let said = 0;
  while (Date.now() < until) {
    const s = await txStatus(BTC, txid).catch(() => null);
    if (s?.confirmed) return s.block_height;
    const mins = Math.round((Date.now() - (until - PATIENCE_MS)) / 60000);
    if (mins >= said + 10) {
      say(`  still waiting for ${what} to confirm (${mins} min; mainnet blocks ~10 min, tip ${await btcTipHeight(BTC).catch(() => "?")})`);
      said = mins;
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  fail(`${what} never confirmed in ${PATIENCE_MS / 60000} min: ${txid}`);
};
const waitUntil = async (check, what, patienceMs = PATIENCE_MS, intervalMs = 30000) => {
  const until = Date.now() + patienceMs;
  let said = 0;
  while (Date.now() < until) {
    const got = await check().catch(() => null);
    if (got) return got;
    const mins = Math.round((Date.now() - (until - patienceMs)) / 60000);
    if (mins >= said + 10) { say(`  still waiting for ${what} (${mins} min)`); said = mins; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  fail(`gave up waiting for ${what} after ${Math.round(patienceMs / 60000)} min`);
};

// --- maker funds BTC ------------------------------------------------
const fundHtlc = (from, amount, to) => {
  const total = from.reduce((s, u) => s + u.value, 0n);
  const tx = new btc.Transaction({ allowUnknownOutputs: false });
  for (const u of from) {
    tx.addInput({ txid: asBytes(u.txid), index: u.vout, witnessUtxo: { script: makerBtcScript, amount: u.value } });
  }
  tx.addOutputAddress(to, amount, btc.NETWORK);
  const change = total - amount - BTC_FEE_SATS;
  if (change > 546n) tx.addOutputAddress(makerBtcAddr, change, btc.NETWORK);
  tx.sign(asBytes(makerBtcKey));
  tx.finalize();
  return tx;
};
const fund = fundHtlc(spendable, BTC_SATS, lock.address);
const fundTxid = await broadcast(BTC, hex(fund.extract()));
const fundVout = fund.outputs.findIndex((o) => o.amount === BTC_SATS);
if (fundVout < 0) fail("the funding transaction does not carry the lock output");
// Only the output this run funded. Anything else at that address is not ours:
// someone could reuse the address once the script is public.
const isFundingUtxo = (u) => u.confirmed && u.txid === fundTxid && u.vout === fundVout && u.value === BTC_SATS;
say(`\nmaker funded BTC: ${fundTxid}`);
say(`waiting for the funding tx to confirm (mainnet, ~10 min per block)...`);
const fundHeight = await waitForBtcTx(fundTxid, "BTC funding");
say("BTC funding confirmed in block", fundHeight);

// --- taker checks the lock, then locks USDC ---------------------------------
if (!verifyAddress(lock.address, terms, BTC)) fail("the locked address does not match the agreed terms.");
if (back.hash !== secret.hash) fail("the locked script's hash is not the swap hash.");
const lockedUtxos = (await utxos(BTC, lock.address)).filter((u) => isFundingUtxo(u));
if (lockedUtxos.length !== 1) {
  fail(`expected exactly one confirmed output of ${BTC_SATS} sats at the HTLC, saw ${lockedUtxos.length} (${lockedUtxos.map((u) => u.value).join(",")}).`);
}
const tipBeforeLock = await btcTipHeight(BTC);
if (tipBeforeLock + 8 > makerRefundAt) {
  fail(`only ${makerRefundAt - tipBeforeLock} Bitcoin blocks left before the maker's refund deadline; too late to lock safely.`);
}
say("taker checked the lock: address, terms, hash and amount all match");

say("\ntaker approves USDC for exactly", USDC_UNITS.toString(), "units to", swapAddress);
const approval = await approve(USDC.address, USDC_UNITS, { wallet: takerEvm, spender: swapAddress });
if (approval.receipt.status !== 1) fail("the USDC approval reverted.");
say(`  approve tx ${approval.tx.hash}  block ${approval.receipt.blockNumber}`);

const lockReq = await lockTx({ swap: swapAddress, wallet: takerEvm, ...evmSwap });
const lockedEvm = await sendWithFreshNonce(takerEvm, lockReq);
if (lockedEvm.receipt.status !== 1) fail("the USDC lock reverted.");
const lockTxHash = lockedEvm.tx.hash;
const lockBlock = lockedEvm.receipt.blockNumber;
say(`  lock tx ${lockTxHash}  block ${lockBlock}`);
const stillLocked = await isLocked(provider, key, swapAddress);
if (!stillLocked) fail("the ERC20Swap contract does not record the lock after its receipt confirmed.");

const proofFile = `proofs/swap-${secret.hash.slice(0, 12)}.json`;
const writeProof = (extra, ok, what) => {
  mkdirSync("proofs", { recursive: true });
  writeFileSync(proofFile, JSON.stringify({
    what,
    chains: { bitcoin: BTC, base: BASE, chainId: CHAIN_ID },
    erc20Swap: swapAddress,
    token: USDC.address,
    maker: { evm: makerEvm.address, btc: makerBtcAddr },
    taker: { evm: takerEvm.address, btc: takerBtcAddr },
    preimageHash: secret.hash,
    // no preimage here: proofs/ is committed, and a published preimage steals the BTC.
    htlc: { address: lock.address, script: lock.script, terms },
    evmSwap: { ...evmSwap, amount: USDC_UNITS.toString(), token: USDC.address, claimAddress: makerEvm.address, refundAddress: takerEvm.address, key },
    quote,
    ...extra,
    bothLegsMoved: ok && !refundMode,
    bothRefunded: ok && refundMode,
    at: new Date().toISOString(),
  }, null, 2));
};

if (refundMode) {
  // --- refund path: nobody claims; both wait out their deadlines ---------------
  say("\nREFUND VARIANT: nobody claims. This takes hours on mainnet.");
  say(`waiting for Base block ${takerRefundAt} (~${Math.round((takerRefundAt - baseTip) * measuredBase / 60)} min) so the taker can refund USDC...`);
  await waitUntil(async () => {
    const n = await provider.getBlockNumber();
    return n >= takerRefundAt ? n : null;
  }, `Base block ${takerRefundAt}`, PATIENCE_MS, 60000);
  const takerRefundReq = await evmRefundTx({ swap: swapAddress, wallet: takerEvm, ...evmSwap });
  const evmRefund = await sendWithFreshNonce(takerEvm, takerRefundReq);
  if (evmRefund.receipt.status !== 1) fail("the EVM refund reverted.");
  say(`  taker refunded USDC: ${evmRefund.tx.hash}  block ${evmRefund.receipt.blockNumber}`);

  say(`\nwaiting for Bitcoin block ${makerRefundAt} (~${Math.max(0, makerRefundAt - (await btcTipHeight(BTC)))} blocks) so the maker can refund BTC...`);
  await waitUntil(async () => {
    const n = await btcTipHeight(BTC);
    return n >= makerRefundAt ? n : null;
  }, `Bitcoin block ${makerRefundAt}`, PATIENCE_MS, 60000);
  const refundUtxos = (await utxos(BTC, lock.address)).filter((u) => isFundingUtxo(u));
  if (refundUtxos.length !== 1) fail(`expected the BTC lock still holding ${BTC_SATS} sats at refund time.`);
  const btcR = btcRefundTx({
    chain: BTC, script: lock.script, utxos: refundUtxos, to: makerBtcAddr,
    feeSats: BTC_FEE_SATS, privateKey: makerBtcKey,
  });
  const btcRefundTxid = await broadcast(BTC, hex(btcR.extract()));
  say(`  maker refunded BTC: ${btcRefundTxid}`);
  const btcRefundHeight = await waitForBtcTx(btcRefundTxid, "BTC refund");

  const after = await readBalances();
  const htlcLeft = (await utxos(BTC, lock.address)).filter((u) => u.confirmed).length;
  const takerUsdcBack = BigInt(after.takerUsdc) === BigInt(before.takerUsdc);
  // Expected delta from what the two transactions actually did, not from the nominal
  // fees: funding drops change under 546 sats into the miner fee, so "two fees" is wrong.
  const fundIn = spendable.reduce((sum, u) => sum + u.value, 0n);
  const fundChange = fund.outputs.reduce((sum, o) => sum + (o.amount === BTC_SATS ? 0n : o.amount), 0n);
  const refundOut = BTC_SATS - BTC_FEE_SATS;
  const makerBtcBack = BigInt(after.makerBtc) === BigInt(before.makerBtc) - fundIn + fundChange + refundOut;
  const ok = htlcLeft === 0 && takerUsdcBack && makerBtcBack;
  writeProof({
    txs: {
      btcFund: fundTxid, evmApprove: approval.tx.hash, evmLock: lockTxHash,
      evmRefund: evmRefund.tx.hash, btcRefund: btcRefundTxid,
    },
    blocks: {
      btcFund: fundHeight, evmLock: lockBlock,
      evmRefund: evmRefund.receipt.blockNumber, btcRefund: btcRefundHeight,
    },
    balances: { before, after },
    checks: { htlcEmpty: htlcLeft === 0, takerUsdcRestored: takerUsdcBack, makerBtcMinusFee: makerBtcBack },
  }, ok, "one BTC <-> USDC on mainnet, refund path: both sides got their money back");
  say("\nbalances after:", JSON.stringify(after));
  say(`\n${ok ? "PROVEN" : "MISMATCH"}: refund path. proof written to ${proofFile}`);
  process.exit(ok ? 0 : 1);
}

// --- maker claims USDC, revealing the secret ---------------------------------
say("\nwaiting until ERC20Swap records the lock...");
await waitUntil(() => isLocked(provider, key, swapAddress), "the ERC20Swap lock", 5 * 60 * 1000, 3000);
// Not just tip < timelock: at 0.2 s blocks that is one block from a refund.
// Tip from every endpoint, the highest: a lagging endpoint overstates the time left.
// Every endpoint we might sign or read through, including the one connect() picked.
const tipUrls = [...new Set([provider._getConnection().url, ...DEFAULT_RPCS])];
const claimTips = await Promise.all(tipUrls.map(async (url) => {
  try { return await new ethers.JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true }).getBlockNumber(); }
  catch { return -1; }
}));
const tipBeforeClaim = Math.max(...claimTips);
if (tipBeforeClaim < 0) fail("no endpoint would report a block number; refusing to reveal the secret.");
// Conservative cadence: a slow mean measured minutes ago must not shrink the window
// once blocks speed up again, so never assume slower than the constant.
const claimCadence = Math.min(measuredBase, BLOCK_SECONDS[BASE]);
const rawClaimMin = process.env.CLAIM_MIN_SECONDS ?? "300";
const CLAIM_MIN_SECONDS = Number(rawClaimMin);
// A floor, not just "positive": a one-second window is not a claim window.
const CLAIM_FLOOR_SECONDS = 60;
if (!Number.isFinite(CLAIM_MIN_SECONDS) || CLAIM_MIN_SECONDS < CLAIM_FLOOR_SECONDS) {
  fail(`CLAIM_MIN_SECONDS must be at least ${CLAIM_FLOOR_SECONDS}s, got ${JSON.stringify(rawClaimMin)}.`);
}
if (!claimWindowOk(takerRefundAt, tipBeforeClaim, { secondsPerBlock: claimCadence, minSeconds: CLAIM_MIN_SECONDS })) {
  fail(`Base is at ${tipBeforeClaim} and the taker's refund opens at ${takerRefundAt}: under ${CLAIM_MIN_SECONDS}s left to claim and be mined. Refusing to reveal the secret.`);
}
const claimReq = await evmClaimTx({ swap: swapAddress, wallet: makerEvm, ...evmSwap, preimage: "0x" + secret.preimage });
const evmClaim = await sendWithFreshNonce(makerEvm, claimReq);
if (evmClaim.receipt.status !== 1) fail("the EVM claim reverted.");
const claimTxHash = evmClaim.tx.hash;
const claimBlock = evmClaim.receipt.blockNumber;
say(`maker claimed USDC: ${claimTxHash}  block ${claimBlock} (the secret is now in calldata)`);

// --- taker reads the secret and claims BTC ----------------------------------
const revealed = await preimageFromClaimTx(provider, claimTxHash);
if (!revealed) fail("the maker's transaction was not a claim; no secret found in calldata.");
if (revealed.replace(/^0x/, "").toLowerCase() !== secret.preimage) fail("the secret revealed on Base is not the one that unlocks the BTC HTLC.");
say("taker read the secret from Base:", revealed);

const claimUtxos = (await utxos(BTC, lock.address)).filter((u) => isFundingUtxo(u));
if (claimUtxos.length !== 1) fail(`expected one confirmed BTC output at the HTLC to claim, saw ${claimUtxos.length}.`);
const btcC = btcClaimTx({
  chain: BTC, script: lock.script, utxos: claimUtxos, to: takerBtcAddr,
  feeSats: BTC_FEE_SATS, preimage: revealed, privateKey: takerBtcKey,
});
const btcClaimTxid = await broadcast(BTC, hex(btcC.extract()));
say(`taker claimed BTC: ${btcClaimTxid}`);
say("waiting for the BTC claim to confirm (mainnet, ~10 min per block)...");
const btcClaimHeight = await waitForBtcTx(btcClaimTxid, "BTC claim");

// --- assertions --------------------------------------------------------------
let after = await readBalances();
const settled = () => BigInt(after.makerUsdc) === BigInt(before.makerUsdc) + USDC_UNITS
  && BigInt(after.takerUsdc) === BigInt(before.takerUsdc) - USDC_UNITS
  && BigInt(after.takerBtc) === BigInt(before.takerBtc) + BTC_SATS - BTC_FEE_SATS;
for (let i = 0; i < 15 && !settled(); i++) {
  await new Promise((r) => setTimeout(r, 4000));
  after = await readBalances();
}
const htlcLeft = (await utxos(BTC, lock.address)).filter((u) => u.confirmed).length;
const makerUsdcPlus = BigInt(after.makerUsdc) === BigInt(before.makerUsdc) + USDC_UNITS;
const takerUsdcMinus = BigInt(after.takerUsdc) === BigInt(before.takerUsdc) - USDC_UNITS;
const takerBtcPlus = BigInt(after.takerBtc) === BigInt(before.takerBtc) + BTC_SATS - BTC_FEE_SATS;
const ok = htlcLeft === 0 && makerUsdcPlus && takerUsdcMinus && takerBtcPlus;

writeProof({
  txs: {
    btcFund: fundTxid, evmApprove: approval.tx.hash, evmLock: lockTxHash,
    evmClaim: claimTxHash, btcClaim: btcClaimTxid,
  },
  blocks: {
    btcFund: fundHeight, evmLock: lockBlock, evmClaim: claimBlock, btcClaim: btcClaimHeight,
  },
  balances: { before, after },
  checks: {
    htlcEmpty: htlcLeft === 0,
    makerUsdcPlusAmount: makerUsdcPlus,
    takerUsdcMinusAmount: takerUsdcMinus,
    takerBtcPlusAmountMinusFee: takerBtcPlus,
  },
}, ok, "one real BTC <-> USDC swap on mainnet, both halves driven as one swap");

say("\nbalances after:", JSON.stringify(after));
say("\n" + (ok ? "PROVEN" : "MISMATCH") + ": the BTC and the USDC both moved.");
say("  btc fund   ", fundTxid, `block ${fundHeight}`);
say("  evm lock   ", lockTxHash, `block ${lockBlock}`);
say("  evm claim  ", claimTxHash, `block ${claimBlock}`);
say("  btc claim  ", btcClaimTxid, `block ${btcClaimHeight}`);
say("proof written to", proofFile);
process.exit(ok ? 0 : 1);
