import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server.mjs";

export const TEST_SESSION_SECRET = "test-session-secret-0123456789abcdef0123456789abcdef";
export const TEST_CODE_PEPPER = "test-code-pepper-0123456789abcdef0123456789abcdef";
export const TEST_ORIGIN = "http://127.0.0.1:4173";

export async function makeHarness(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "seeten-test-"));
  const sentEmails = [];
  const server = createApp({
    databasePath: options.databasePath === ":memory:" ? ":memory:" : join(dir, "seeten.sqlite"),
    sessionSecret: TEST_SESSION_SECRET,
    codePepper: TEST_CODE_PEPPER,
    adminEmail: options.adminEmail ?? "owner@example.test",
    allowedOrigins: [TEST_ORIGIN],
    cfVerifier: options.cfVerifier,
    secureCookies: Boolean(options.secureCookies),
    sendMail: options.sendMail === false ? null : (options.sendMail ?? (async (mail) => { sentEmails.push(mail); })),
    googleVerifier: options.googleVerifier,
    fetchImpl: options.fetchImpl,
    googleOAuthClientId: options.googleOAuthClientId ?? "",
    googleOAuthClientSecret: options.googleOAuthClientSecret ?? "",
    googleOAuthRedirectUri: options.googleOAuthRedirectUri ?? "",
    now: options.now,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    port,
    dir,
    server,
    sentEmails,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function request(base, path, { method = "GET", body, headers = {}, cookie, origin = TEST_ORIGIN } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      accept: "application/json",
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { response, data, status: response.status, headers: response.headers };
}

export async function requestWithCookies(base, path, { method = "GET", body, headers = {}, cookies = {}, origin = TEST_ORIGIN } = {}) {
  const cookie = Object.entries(cookies)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  const response = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      accept: "application/json",
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { response, data, status: response.status, headers: response.headers };
}

export function cookieFrom(response, name = "seeten_session") {
  const setCookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie")].filter(Boolean);
  for (const header of setCookies) {
    const first = header.split(";")[0];
    if (first.startsWith(`${name}=`)) return first;
  }
  return "";
}

export function createVerifier({ now = () => Date.now(), keyPair, kid = "test-key" } = {}) {
  const pair = keyPair ?? crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = pair.publicKey.export({ format: "jwk" });
  const jwks = { keys: [{ ...publicJwk, kid, use: "sig", alg: "RS256" }] };
  const verifier = {
    configured: () => true,
    async verifyHeaders(headers) {
      const token = typeof headers?.get === "function"
        ? headers.get("cf-access-jwt-assertion")
        : headers?.["cf-access-jwt-assertion"];
      return verifyToken(token, { now, pair, kid });
    },
    pair,
  };
  return { verifier, pair, jwks };
}

export function signJwt(payload, pair, kid = "test-key") {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${body}`), pair.privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

export async function verifyToken(token, { now, pair, kid }) {
  if (!token) return { ok: false, reason: "missing_token" };
  const [headerPart, payloadPart, signaturePart] = String(token).split(".");
  if (!headerPart || !payloadPart || !signaturePart) return { ok: false, reason: "malformed_token" };
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  if (header.alg !== "RS256" || header.kid !== kid) return { ok: false, reason: "unknown_key" };
  const valid = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${headerPart}.${payloadPart}`),
    pair.publicKey,
    Buffer.from(signaturePart, "base64url"),
  );
  if (!valid) return { ok: false, reason: "signature" };
  if (payload.aud !== "test-aud" && !(Array.isArray(payload.aud) && payload.aud.includes("test-aud"))) return { ok: false, reason: "audience" };
  if (payload.iss !== "https://test.cloudflareaccess.com") return { ok: false, reason: "issuer" };
  const nowSeconds = Math.floor(now() / 1000);
  if (payload.exp <= nowSeconds) return { ok: false, reason: "expired" };
  if (typeof payload.email !== "string" || !payload.email) return { ok: false, reason: "email" };
  return { ok: true, email: payload.email };
}

export function adminToken({ email = "owner@example.test", pair, now = Date.now(), exp = 3600, aud = "test-aud", iss = "https://test.cloudflareaccess.com", kid = "test-key" } = {}) {
  return signJwt(
    { email, aud, iss, exp: Math.floor(now / 1000) + exp, iat: Math.floor(now / 1000), sub: `user-${email}`, type: "app" },
    pair,
    kid,
  );
}
