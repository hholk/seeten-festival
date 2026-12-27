import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { CfAccessVerifier } from "../src/cf-access-web.mjs";
import { signJwt } from "./helpers.mjs";

// Behaves like the Workers runtime, which rejects a bound `this` and redirect: "error".
test("Access-Prüfung lädt die Schlüssel auch unter den Regeln der Workers-Laufzeit", async (t) => {
  const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "k1" };
  t.mock.method(globalThis, "fetch", async function (url, options) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    if (options.redirect === "error") throw new TypeError("Invalid redirect value");
    return Response.json({ keys: [jwk] });
  });
  const verifier = new CfAccessVerifier({ teamDomain: "https://team.test", audience: "aud" });
  const token = signJwt(
    { email: "owner@example.test", aud: ["aud"], iss: "https://team.test", exp: Math.floor(Date.now() / 1000) + 60 },
    pair,
    "k1",
  );
  const result = await verifier.verifyToken(token);
  assert.equal(result.ok, true, result.reason);
});
