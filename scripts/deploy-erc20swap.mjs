#!/usr/bin/env node
// Deploy contracts/ERC20Swap.sol to Base mainnet. Dry by default: no key is read,
// nothing is sent, and the exact --execute command is printed instead.
//
//   npm run deploy:erc20swap                          # dry run
//   DEPLOYER_KEY=0x... npm run deploy:erc20swap -- --execute
//
// --execute spends real gas from DEPLOYER_KEY. After deployment the code is read
// back and a view is called, so a proof file exists only if the ABI really works.
import { ethers } from "ethers";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { connect, sendWithFreshNonce } from "../src/fill.mjs";

const execute = process.argv.includes("--execute");
const fail = (m) => { console.error("FAILED:", m); process.exit(1); };

// Build first, in both modes: a dry run proves the artifact exists and compiles.
try {
  execFileSync("forge", ["build"], { stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  fail(`forge build failed:\n${e.stdout?.toString() ?? ""}${e.stderr?.toString() ?? e.message}`);
}
const artifact = JSON.parse(readFileSync("contracts/out/ERC20Swap.sol/ERC20Swap.json", "utf8"));
const creation = artifact.bytecode.object;
const deployed = artifact.deployedBytecode.object;
if (!creation || creation.length <= 2) fail("artifact has no bytecode");
console.log(`ERC20Swap creation bytecode: ${creation.length / 2 - 1} bytes`);
console.log(`ERC20Swap deployed bytecode: ${deployed.length / 2 - 1} bytes`);
console.log("constructor args: none");

const verifyCmd = (address) =>
  `forge verify-contract --chain 8453 --verifier-url https://api.basescan.org/api --env-key ETHERSCAN_API_KEY ${address} contracts/ERC20Swap.sol:ERC20Swap`;

if (!execute) {
  console.log("\nDry run. Nothing was sent, no key was read.");
  console.log("To run for real: DEPLOYER_KEY=0x<64 hex> npm run deploy:erc20swap -- --execute");
  console.log(`To verify afterwards: ${verifyCmd("<address>")}`);
  process.exit(0);
}

const key = process.env.DEPLOYER_KEY;
if (!/^0x[0-9a-fA-F]{64}$/.test(key ?? "")) fail("DEPLOYER_KEY must be set to 0x + 64 hex chars with --execute");

const p = await connect();
const wallet = new ethers.Wallet(key, p);
console.log(`\nBase chainId 8453, block ${await p.getBlockNumber()}`);
console.log(`deployer ${wallet.address}`);
const balance = await p.getBalance(wallet.address);
console.log(`deployer balance ${ethers.formatEther(balance)} ETH`);
if (balance === 0n) fail("deployer has no ETH for gas");

const factory = new ethers.ContractFactory(artifact.abi, creation, wallet);
const req = await factory.getDeployTransaction();
console.log("\ndeploying");
const { tx, receipt } = await sendWithFreshNonce(wallet, req);
console.log(`  tx ${tx.hash}  block ${receipt.blockNumber}  status ${receipt.status}`);
if (receipt.status !== 1) fail("deployment reverted");
const address = receipt.contractAddress;
if (!address) fail("receipt has no contract address");

// Read back: code must exist, and a view must answer — proof the ABI matches.
const code = await p.getCode(address);
if (code.length <= 2) fail("no code at the deployed address");
console.log(`  code at ${address}: ${code.length / 2 - 1} bytes`);
const swap = new ethers.Contract(address, artifact.abi, p);
const empty = await swap.swaps(ethers.ZeroHash);
if (empty !== false) fail("swaps(bytes32(0)) did not return false");
const version = await swap.version();
console.log(`  swaps(bytes32(0)) = ${empty}, version = ${version}`);

mkdirSync("proofs", { recursive: true });
writeFileSync("proofs/erc20swap-deploy.json", JSON.stringify({
  what: "ERC20Swap (Boltz boltz-core v2.1.3, unmodified) deployed to Base mainnet",
  chainId: 8453,
  address,
  txHash: tx.hash,
  block: receipt.blockNumber,
  deployer: wallet.address,
  gitCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  bytecodeHash: ethers.keccak256(code),
  deployedBytes: code.length / 2 - 1,
  readBack: { codePresent: true, swapsZeroHash: empty, version: Number(version) },
  at: new Date().toISOString(),
}, null, 2));
console.log("\nproof written to proofs/erc20swap-deploy.json");

if (process.env.ETHERSCAN_API_KEY) {
  console.log("\nsubmitting source verification to Basescan");
  const v = spawnSync("forge", [
    "verify-contract", "--chain", "8453",
    "--verifier-url", "https://api.basescan.org/api",
    "--env-key", "ETHERSCAN_API_KEY",
    address, "contracts/ERC20Swap.sol:ERC20Swap",
  ], { stdio: "inherit" });
  if (v.status !== 0) console.error(`verification failed; retry: ${verifyCmd(address)}`);
} else {
  console.log(`\nTo verify source on Basescan: ${verifyCmd(address)}`);
}

console.log(`\nAdd to src/constants.mjs:\nexport const ERC20SWAP = "${address}";`);
