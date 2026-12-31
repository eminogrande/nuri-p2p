// Run the real CLI files without installing or opening a solver checkout.
// Exercise the real nonce retry loop with inert provider methods in the stubs.
export async function resolve(specifier, context, next) {
  if (!/\/scripts\/arkade-(client|receive)\.mjs$/.test(context.parentURL)) return next(specifier, context);
  if (specifier === "./nuri-open-rfq.mjs")
    return next(new URL("../../scripts/arkade-open-rfq.mjs", import.meta.url).href, context);
  if (process.env.TEST_OPEN && specifier === "@arkade-os/swap/advanced")
    return next(process.env.ARKADE_SOLVER_DIR + "/node_modules/@arkade-os/swap/dist/advanced.js", context);
  if (specifier.startsWith("/root/nuri-p2p/src/")) {
    return next(new URL("../../src/" + specifier.split("/").pop(), import.meta.url).href, context);
  }
  if (specifier === "@scure/base" || specifier === "@noble/hashes/sha2.js") return next(specifier, context);
  return { url: new URL("./arkade-stubs.mjs", import.meta.url).href, shortCircuit: true };
}

export async function load(url, context, next) {
  const result = await next(url, context);
  if (!/\/scripts\/arkade-(client|receive)\.mjs$/.test(url)) return result;
  // Redirect the private note directory even when the real checkout is present.
  return { ...result, source: result.source.toString().replaceAll("/root/nuri-p2p/swaps", process.env.TEST_NOTES) };
}
