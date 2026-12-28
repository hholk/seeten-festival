import { registerHooks } from "node:module";

let registered = false;

export function registerCloudflareShim() {
  if (registered || typeof registerHooks !== "function") return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return { url: new URL("./cloudflare-workers-stub.mjs", import.meta.url).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
