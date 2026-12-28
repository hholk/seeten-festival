globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
import { registerCloudflareShim } from "../src/cloudflare-workers-shim.mjs";
registerCloudflareShim();
