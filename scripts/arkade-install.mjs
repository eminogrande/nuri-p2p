// Install the three client scripts into the pinned solver checkout, rewriting the
// hardcoded nuri-p2p repo root to THIS checkout so a stranger on their own machine
// can run the clients without root and without editing the tracked sources.
//
// The tracked scripts keep the historical default "/root/nuri-p2p" so the test
// loader (test/helpers/arkade-loader.mjs) keeps matching it. Only the INSTALLED
// copies are rewritten. Usage:
//
//   node scripts/arkade-install.mjs            # uses this repo's location + $ARKADE_SOLVER_DIR
//   ARKADE_SOLVER_DIR=/path/to/solver node scripts/arkade-install.mjs
//
// Then verify with cmp against the source, allowing for the rewritten root:
//   the three files differ from the source only on the repo-root lines.
import { readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOLVER = process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver";
if (!existsSync(`${SOLVER}/packages/solver-app/dist/index.js`)) {
  console.error(`FAILED: pinned solver build not found at ${SOLVER}; set ARKADE_SOLVER_DIR`);
  process.exit(1);
}

// The literal root the sources use. Replaced only in the installed copies.
const SRC_ROOT = "/root/nuri-p2p";
const copies = [
  ["scripts/arkade-wallets.mjs", "nuri-arkade.mjs"],
  ["scripts/arkade-client.mjs", "nuri-swap.mjs"],
  ["scripts/arkade-receive.mjs", "nuri-receive.mjs"],
];

let rewritten = 0;
for (const [src, dest] of copies) {
  const body = readFileSync(`${REPO}/${src}`, "utf8");
  // Split on the literal root so we can prove the ONLY change is the path prefix.
  const parts = body.split(SRC_ROOT);
  rewritten += parts.length - 1;
  writeFileSync(`${SOLVER}/${dest}`, parts.join(REPO), { mode: 0o600 });
  console.log(`installed ${dest} -> ${SOLVER} (${parts.length - 1} repo-root references)`);
}

// The open-RFQ driver is symlinked so it always tracks this repo.
const link = `${SOLVER}/nuri-open-rfq.mjs`;
if (existsSync(link)) rmSync(link);
symlinkSync(`${REPO}/scripts/arkade-open-rfq.mjs`, link);
console.log(`linked nuri-open-rfq.mjs -> ${REPO}/scripts/arkade-open-rfq.mjs`);
console.log(`repo root ${REPO}; ${rewritten} repo-root references rewritten across three installed clients`);
