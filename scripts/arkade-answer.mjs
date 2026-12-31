// Run the pinned solver's native Nostr bidder and directed ingress in the
// same process. No second wallet, config copy or parallel HTTP daemon.
import { resolve } from "node:path";
import { relayUrl } from "../src/arkade-open-rfq.mjs";

const solver = resolve(process.env.ARKADE_SOLVER_DIR ?? "/root/arkade-solver");
const app = solver + "/packages/solver-app/dist";
const { registerConfigProfile } = await import(app + "/config/load.js");
const relay = relayUrl(process.env.NOSTR_RELAY);
if (process.env.RELAY_URLS) throw new Error("unset RELAY_URLS to use only NOSTR_RELAY");
if (!process.env.SOLVER_CONFIG || process.env.SOLVER_CONFIG_JSON)
  throw new Error("set SOLVER_CONFIG to the solver configuration path");
process.env.SOLVER_CONFIG = resolve(process.env.SOLVER_CONFIG);
registerConfigProfile(doc => {
  if (doc.relay?.openRfqMaxBidsPerMinute === 0) throw new Error("open bidding is disabled in this config");
  // Keep the private config intact and publish v1 separately. The pinned
  // automatic publisher omits EVM markets from its legacy advertisement.
  doc.relay = {
    ...doc.relay, protocol: "nostr", url: relay, urls: [], adPublish: "off",
    healthPath: doc.relay?.healthPath ?? resolve(doc.storage?.dir ?? ".data", "relay-health"),
  };
  return doc;
});
process.chdir(solver);
process.argv = [process.execPath, app + "/cli.js", "relay"];
await import(app + "/cli.js");
