import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { adminToken, createVerifier } from "./helpers.mjs";
import { createApp } from "../server.mjs";
import { handleMcpRoute } from "../src/mcp.mjs";


const SECRET = "test-session-secret-0123456789abcdef0123456789";
const PEPPER = "test-code-pepper-0123456789abcdef0123456789";

async function startHarness() {
  const { verifier, pair } = createVerifier();
  const sentEmails = [];
  const probe = createApp({
    databasePath: ":memory:",
    sessionSecret: SECRET,
    codePepper: PEPPER,
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: ["http://127.0.0.1:4173"],
    sendMail: async (mail) => sentEmails.push(mail),
  });
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const app = createApp({
    databasePath: ":memory:",
    sessionSecret: SECRET,
    codePepper: PEPPER,
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: [base, "http://127.0.0.1:4173"],
    sendMail: async (mail) => sentEmails.push(mail),
  });
  await new Promise((resolve) => app.listen(port, "127.0.0.1", resolve));
  return {
    base,
    app,
    sentEmails,
    pair,
    owner: { "cf-access-jwt-assertion": adminToken({ pair }) },
    async close() {
      await new Promise((resolve) => app.close(resolve));
    },
  };
}

function cookieHeader(response) {
  const list = response.headers.getSetCookie?.() ?? [];
  return list.map((value) => value.split(";")[0]).join("; ");
}

function pkce() {
  const verifier = crypto.randomBytes(40).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function dcr(base, redirectUri, extra = {}) {
  const response = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      client_name: "Test Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...extra,
    }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function authorizeUrl(base, { clientId, redirectUri, challenge, scope = "mcp:read", state = "state-123", extra = {} }) {
  const url = new URL(`${base}/authorize`);
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${base}/mcp`,
    scope,
    ...extra,
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  return url;
}

async function adminCodeLogin(base, sentEmails, email, returnTo = "/authorize") {
  const before = sentEmails.filter((mail) => mail.to === email).length;
  const request = await fetch(`${base}/oauth/admin/request-code`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ email, return_to: returnTo }),
  });
  const html = await request.text();
  const mails = sentEmails.filter((mail) => mail.to === email);
  if (mails.length === before) return { request, html, code: null, cookie: "", mails };
  const code = mails.at(-1).code;
  const verify = await fetch(`${base}/oauth/admin/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ email, code, return_to: returnTo }),
  });
  return { request, html, code, verify, cookie: cookieHeader(verify), verifyHtml: await verify.text() };
}

async function obtainTokens({
  base,
  sentEmails,
  email = "owner@example.test",
  scope = "mcp:read",
  clientName = "Test Client",
  redirectUri = "http://127.0.0.1:43210/cb",
  denied = false,
  login = true,
}) {
  const { verifier, challenge } = pkce();
  const client = await dcr(base, redirectUri, { client_name: clientName });
  assert.equal(client.status, 201, `DCR fehlgeschlagen: ${JSON.stringify(client.body)}`);
  const authUrl = authorizeUrl(base, { clientId: client.body.client_id, redirectUri, challenge, scope });
  let cookie = "";
  if (login) {
    const loginResult = await adminCodeLogin(base, sentEmails, email, `${authUrl.pathname}${authUrl.search}`);
    assert.ok(loginResult.cookie, `Admin-Login für ${email} fehlgeschlagen`);
    cookie = loginResult.cookie;
  }
  const consentGet = await fetch(authUrl, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const consentHtml = await consentGet.text();
  const handle = consentHtml.match(/name="handle" value="([^"]+)"/)?.[1];
  const consentCookie = cookieHeader(consentGet);
  const combinedCookie = [cookie, consentCookie].filter(Boolean).join("; ");
  const decision = denied ? "deny" : "approve";
  const consentBody = new URLSearchParams({ handle: handle || "", decision });
  for (const entry of String(scope).split(/\s+/).filter(Boolean)) consentBody.append("scope", entry);
  const consentPost = await fetch(authUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: base,
      ...(combinedCookie ? { cookie: combinedCookie } : {}),
    },
    body: consentBody,
  });
  const location = consentPost.headers.get("location") || "";
  let code = "";
  let callback = null;
  if (location) {
    const parsed = new URL(location);
    code = parsed.searchParams.get("code") || "";
    callback = parsed;
  }
  let token = null;
  if (!denied && code) {
    const tokenResponse = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.body.client_id,
        code_verifier: verifier,
        resource: `${base}/mcp`,
      }),
    });
    token = { status: tokenResponse.status, body: await tokenResponse.json() };
  }
  return {
    clientId: client.body.client_id,
    redirectUri,
    verifier,
    challenge,
    authUrl,
    cookie,
    consentGet,
    consentHtml,
    handle,
    consentPost,
    location,
    code,
    callback,
    token,
  };
}

function parseMcpResponse(response, text) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const line = text.split("\n").filter((entry) => entry.startsWith("data: ")).at(-1);
    return JSON.parse(line.slice(6));
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function mcpCall(base, token, method, params = {}, { id = 1, headers = {}, bodyOverride = null } = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: bodyOverride ?? JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  return { response, status: response.status, text, json: parseMcpResponse(response, text) };
}

async function toolCall(base, token, name, args = {}) {
  const call = await mcpCall(base, token, "tools/call", { name, arguments: args });
  const result = call.json?.result;
  let data = null;
  if (result) {
    if (result.structuredContent) data = result.structuredContent;
    else if (Array.isArray(result.content) && result.content[0]?.text) {
      try {
        data = JSON.parse(result.content[0].text);
      } catch {
        data = result.content[0].text;
      }
    }
  }
  return { ...call, result, data };
}

test("B: Discovery, 401-Challenge, Konfigurationsgrenze und Größenlimits", async () => {
  const h = await startHarness();
  try {
    const metadata = await fetch(`${h.base}/.well-known/oauth-authorization-server`);
    assert.equal(metadata.status, 200);
    const meta = await metadata.json();
    assert.equal(meta.issuer, h.base);
    assert.equal(meta.authorization_endpoint, `${h.base}/authorize`);
    assert.equal(meta.token_endpoint, `${h.base}/oauth/token`);
    assert.equal(meta.registration_endpoint, `${h.base}/oauth/register`);
    assert.ok(meta.scopes_supported.includes("mcp:read"));
    assert.ok(meta.scopes_supported.includes("mcp:todos.write"));
    assert.ok(meta.scopes_supported.includes("mcp:content.write"));
    assert.ok(meta.scopes_supported.includes("offline_access"));
    assert.ok(meta.code_challenge_methods_supported.includes("S256"));
    assert.equal(meta.client_id_metadata_document_supported, true, "CIMD muss mit global_fetch_strictly_public aktiviert sein");

    const prm = await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prm.status, 200);
    const prmJson = await prm.json();
    assert.equal(prmJson.resource, `${h.base}/mcp`);
    assert.deepEqual(prmJson.authorization_servers, [h.base]);
    assert.deepEqual(prmJson.scopes_supported, ["mcp:read"]);

    for (const method of ["GET", "POST"]) {
      const res = await fetch(`${h.base}/mcp`, {
        method,
        redirect: "manual",
        headers: { accept: "application/json, text/event-stream", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) : undefined,
      });
      assert.equal(res.status, 401, `${method} /mcp ohne Token muss 401 sein`);
      assert.equal(res.headers.get("location"), null, "MCP darf nicht zum Web-Login redirecten");
      assert.match(res.headers.get("www-authenticate") || "", /Bearer realm="OAuth"/);
      assert.match(res.headers.get("www-authenticate") || "", new RegExp(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/mcp"`));
      assert.match(res.headers.get("www-authenticate") || "", /scope="mcp:read"/);
    }
    const badToken = await mcpCall(h.base, "not-a-token", "tools/list");
    assert.equal(badToken.status, 401);
    const forged = await mcpCall(h.base, "cfut_forged", "tools/list");
    assert.equal(forged.status, 401);

    const configured = await handleMcpRoute(
      new Request(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      { DB: h.app.appDb, APP_ORIGIN: h.base },
      {},
    );
    assert.equal(configured.status, 503);
    assert.equal((await configured.json()).error, "mcp_not_configured");
    const authorizeMissing = await handleMcpRoute(new Request(`${h.base}/authorize`), { DB: h.app.appDb, APP_ORIGIN: h.base }, {});
    assert.equal(authorizeMissing.status, 503);
    assert.match(await authorizeMissing.text(), /nicht sicher konfiguriert/i);

    // P0: schwache/leere Secrets sperren ALLE MCP-/OAuth-Routen vor dem Provider.
    for (const weak of [
      { SESSION_SECRET: "", CODE_PEPPER: PEPPER },
      { SESSION_SECRET: "short", CODE_PEPPER: PEPPER },
      { SESSION_SECRET: SECRET, CODE_PEPPER: "" },
      { SESSION_SECRET: SECRET, CODE_PEPPER: "too-short" },
      { SESSION_SECRET: "x".repeat(31), CODE_PEPPER: PEPPER },
    ]) {
      const weakEnv = { DB: h.app.appDb, OAUTH_KV: h.app.appEnv.OAUTH_KV, APP_ORIGIN: h.base, ...weak };
      const mcpRes = await handleMcpRoute(new Request(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), weakEnv, {});
      assert.equal(mcpRes.status, 503, JSON.stringify(weak));
      assert.equal((await mcpRes.json()).error, "mcp_not_configured");
      const authRes = await handleMcpRoute(new Request(`${h.base}/authorize`), weakEnv, {});
      assert.equal(authRes.status, 503);
      assert.match(await authRes.text(), /nicht sicher konfiguriert/i);
      const tokenRes = await handleMcpRoute(new Request(`${h.base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=authorization_code" }), weakEnv, {});
      assert.equal(tokenRes.status, 503);
    }
    // Starke Secrets, aber fehlender KV: MCP-Routen bleiben sicher deaktiviert.
    const noKvEnv = { DB: h.app.appDb, APP_ORIGIN: h.base, SESSION_SECRET: SECRET, CODE_PEPPER: PEPPER };
    const noKvMcp = await handleMcpRoute(new Request(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), noKvEnv, {});
    assert.equal(noKvMcp.status, 503);
    assert.equal((await noKvMcp.json()).error, "mcp_not_configured");
    const noKvAuth = await handleMcpRoute(new Request(`${h.base}/authorize`), noKvEnv, {});
    assert.equal(noKvAuth.status, 503);
    assert.match(await noKvAuth.text(), /noch nicht aktiviert/i);

    // Mit leerem Schlüssel gefälschte Auth-Cookie darf nie als Admin gelten.
    const redirectUri = "http://127.0.0.1:43210/cb";
    const client = await dcr(h.base, redirectUri);
    const { challenge } = pkce();
    const authUrl = authorizeUrl(h.base, { clientId: client.body.client_id, redirectUri, challenge });
    const payload = Buffer.from(
      JSON.stringify({ e: "owner@example.test", exp: Math.floor(Date.now() / 1000) + 300, n: "forged" }),
    ).toString("base64url");
    const forgedEmpty = `${payload}.${crypto.createHmac("sha256", "").update(`mcp-auth:${payload}`).digest("hex")}`;
    const forgedRes = await handleMcpRoute(
      new Request(authUrl, { headers: { cookie: `seeten_mcp_auth=${forgedEmpty}` } }),
      h.app.appEnv,
      {},
    );
    assert.equal(forgedRes.status, 200);
    const forgedHtml = await forgedRes.text();
    assert.match(forgedHtml, /Admin-Anmeldung/);
    assert.doesNotMatch(forgedHtml, /Einwilligung/);

    // P0: gestreamter Riesen-Body ohne Content-Length wird früh abgebrochen (413), nicht gepuffert.
    let pulled = 0;
    let cancelled = false;
    const giantStream = new ReadableStream({
      pull(controller) {
        if (pulled > 4 * 1024 * 1024) {
          controller.close();
          return;
        }
        pulled += 8 * 1024;
        controller.enqueue(new Uint8Array(8 * 1024).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamReq = new Request(`${h.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: giantStream,
      duplex: "half",
    });
    const streamRes = await handleMcpRoute(streamReq, h.app.appEnv, {});
    assert.equal(streamRes.status, 413);
    assert.equal((await streamRes.json()).error, "request_too_large");
    assert.equal(cancelled, true, "Stream muss beim Größenlimit abgebrochen werden");
    assert.ok(pulled <= 80 * 1024, `Nicht mehr als Limit lesen (gelesen: ${pulled})`);

    // Gelogene kleine Content-Length bei tatsächlich riesigem Body.
    const lyingStream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x62));
      },
    });
    const lyingReq = new Request(`${h.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "10" },
      body: lyingStream,
      duplex: "half",
    });
    const lyingRes = await handleMcpRoute(lyingReq, h.app.appEnv, {});
    assert.equal(lyingRes.status, 413);

    // Content-Type wird an allen POST-Endpunkten geprüft.
    const wrongTypeMcp = await handleMcpRoute(new Request(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }), h.app.appEnv, {});
    assert.equal(wrongTypeMcp.status, 415);
    const wrongTypeRegister = await handleMcpRoute(new Request(`${h.base}/oauth/register`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }), h.app.appEnv, {});
    assert.equal(wrongTypeRegister.status, 415);
    const wrongTypeForm = await handleMcpRoute(new Request(`${h.base}/authorize`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), h.app.appEnv, {});
    assert.equal(wrongTypeForm.status, 415);
    const oversizedForm = await handleMcpRoute(new Request(`${h.base}/oauth/admin/request-code`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `email=${"a".repeat(9000)}` }), h.app.appEnv, {});
    assert.equal(oversizedForm.status, 413);

    // Oversized JSON-RPC request (>64 KB) wird abgelehnt, bevor Tools laufen.
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_event", arguments: { pad: "x".repeat(70000) } } });
    const oversized = await mcpCall(h.base, "irrelevant", "tools/call", {}, { bodyOverride: huge });
    assert.ok([401, 413].includes(oversized.status));
  } finally {
    await h.close();
  }
});

test("B: OAuth 2.1 Autorisierungscode + PKCE S256, Konsens, Replay, Refresh und Revoke", async () => {
  const h = await startHarness();
  try {
    // DCR validiert Redirect-URIs streng (kein Open Redirect, kein Remote-HTTP, keine Fragmente/Userinfo).
    for (const bad of [
      "http://example.test/cb",
      "javascript:alert(1)",
      "https://example.test/cb#frag",
      "https://user:pass@example.test/cb",
    ]) {
      const rejected = await dcr(h.base, bad);
      assert.equal(rejected.status, 400, `Redirect ${bad} muss abgelehnt werden`);
    }
    const redirectUri = "http://127.0.0.1:43210/cb";
    const client = await dcr(h.base, redirectUri, { client_name: "Mein <Chat> & Co" });
    assert.equal(client.status, 201);
    const { verifier, challenge } = pkce();

    // Ungültiger redirect_uri / unbekannter Client: lokale Fehlerseite, KEIN Redirect.
    const evilRedirect = await fetch(
      authorizeUrl(h.base, { clientId: client.body.client_id, redirectUri: "https://evil.example/cb", challenge }),
      { redirect: "manual" },
    );
    assert.equal(evilRedirect.status, 400);
    assert.equal(evilRedirect.headers.get("location"), null);
    const unknownClient = await fetch(
      authorizeUrl(h.base, { clientId: "unknown-client", redirectUri, challenge }),
      { redirect: "manual" },
    );
    assert.equal(unknownClient.status, 400);
    assert.equal(unknownClient.headers.get("location"), null);
    // Exakte Redirect-Allowlist: anderer Pfad/Host derselben Loopback-Adresse wird lokal abgelehnt.
    const wrongPathUri = "http://127.0.0.1:43210/other";
    const wrongPath = await fetch(
      authorizeUrl(h.base, { clientId: client.body.client_id, redirectUri: wrongPathUri, challenge }),
      { redirect: "manual" },
    );
    assert.equal(wrongPath.status, 400);
    assert.equal(wrongPath.headers.get("location"), null);
    for (const [extra, expectedError] of [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
    ]) {
      const rejected = await fetch(
        authorizeUrl(h.base, { clientId: client.body.client_id, redirectUri, challenge, extra }),
        { redirect: "manual" },
      );
      assert.equal(rejected.status, 302, JSON.stringify(extra));
      const errLoc = new URL(rejected.headers.get("location"));
      assert.equal(errLoc.origin + errLoc.pathname, redirectUri, "nur validierte Redirect-URI");
      assert.equal(errLoc.searchParams.get("error"), expectedError);
      assert.equal(errLoc.searchParams.get("state"), "state-123");
      assert.equal(errLoc.searchParams.get("code"), null);
    }

    const authUrl = authorizeUrl(h.base, {
      clientId: client.body.client_id,
      redirectUri,
      challenge,
      scope: "mcp:read mcp:todos.write",
      state: "state-xyz",
    });
    // Ohne Admin-Anmeldung: Login-Seite, kein Redirect zu Access.
    const anonymous = await fetch(authUrl, { redirect: "manual" });
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.headers.get("location"), null);
    assert.match(await anonymous.text(), /Admin-Anmeldung/);

    const login = await adminCodeLogin(h.base, h.sentEmails, "owner@example.test", `${authUrl.pathname}${authUrl.search}`);
    assert.equal(login.request.status, 200);
    assert.equal(login.verify.status, 303);
    assert.match(login.cookie, /seeten_mcp_auth=/);
    const setCookie = login.verify.headers.getSetCookie?.().join(" ") || "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);

    // Bereits verwendeter OTP-Code ist einmalig.
    const replayOtp = await fetch(`${h.base}/oauth/admin/verify`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ email: "owner@example.test", code: login.code, return_to: "/authorize" }),
    });
    assert.equal(replayOtp.status, 400);

    const consentGet = await fetch(authUrl, { redirect: "manual", headers: { cookie: login.cookie } });
    assert.equal(consentGet.status, 200);
    assert.match(consentGet.headers.get("x-frame-options") || "", /DENY/i);
    assert.match(consentGet.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    assert.match(consentGet.headers.get("content-security-policy") || "", /form-action 'self' http:\/\/127\.0\.0\.1:43210/);
    const consentHtml = await consentGet.text();
    assert.match(consentHtml, /Mein &lt;Chat&gt; &amp; Co/, "Client-Name muss escaped sein");
    assert.match(consentHtml, /127\.0\.0\.1:43210/);
    assert.match(consentHtml, /Lokaler Client/);
    assert.match(consentHtml, /Todos &amp; Listen bearbeiten/);
    const handle = consentHtml.match(/name="handle" value="([^"]+)"/)?.[1];
    assert.ok(handle);
    const consentCookie = cookieHeader(consentGet);
    const combined = `${login.cookie}; ${consentCookie}`;

    // CSRF: falsche Herkunft beim Einwilligungs-POST wird abgelehnt.
    const wrongOrigin = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example", cookie: combined },
      body: new URLSearchParams({ handle, decision: "approve", scope: "mcp:read" }),
    });
    assert.equal(wrongOrigin.status, 403);

    // Leere Scope-Auswahl führt zu keiner Autorisierung.
    const noScope = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base, cookie: combined },
      body: new URLSearchParams({ handle, decision: "approve" }),
    });
    assert.equal(noScope.status, 400);

    // Ablehnen: Redirect mit access_denied, state und iss.
    const denyGet = await fetch(authUrl, { redirect: "manual", headers: { cookie: login.cookie } });
    const denyHandle = (await denyGet.text()).match(/name="handle" value="([^"]+)"/)?.[1];
    const denyPost = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: h.base,
        cookie: `${login.cookie}; ${cookieHeader(denyGet)}`,
      },
      body: new URLSearchParams({ handle: denyHandle, decision: "deny" }),
    });
    assert.equal(denyPost.status, 302);
    const deniedUrl = new URL(denyPost.headers.get("location"));
    assert.equal(deniedUrl.origin + deniedUrl.pathname, redirectUri);
    assert.equal(deniedUrl.searchParams.get("error"), "access_denied");
    assert.equal(deniedUrl.searchParams.get("state"), "state-xyz");
    assert.equal(deniedUrl.searchParams.get("iss"), h.base);

    // Erneuter GET + Approve mit Teilmengen-Scope.
    const approveGet = await fetch(authUrl, { redirect: "manual", headers: { cookie: login.cookie } });
    const approveHandle = (await approveGet.text()).match(/name="handle" value="([^"]+)"/)?.[1];
    const approveCookie = `${login.cookie}; ${cookieHeader(approveGet)}`;
    const approvePost = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base, cookie: approveCookie },
      body: new URLSearchParams({ handle: approveHandle, decision: "approve", scope: "mcp:read" }),
    });
    assert.equal(approvePost.status, 302);
    const callback = new URL(approvePost.headers.get("location"));
    assert.equal(callback.origin + callback.pathname, redirectUri);
    assert.equal(callback.searchParams.get("state"), "state-xyz");
    assert.equal(callback.searchParams.get("iss"), h.base);
    const authCode = callback.searchParams.get("code");
    assert.ok(authCode);

    // Replay desselben Consent-Handles schlägt fehl.
    const handleReplay = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base, cookie: approveCookie },
      body: new URLSearchParams({ handle: approveHandle, decision: "approve", scope: "mcp:read" }),
    });
    assert.ok([400, 403].includes(handleReplay.status));

    // PKCE-Mismatch / falsche Redirect-URI / falscher Client.
    const exchange = async (overrides = {}) => {
      const response = await fetch(`${h.base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: redirectUri,
          client_id: client.body.client_id,
          code_verifier: verifier,
          resource: `${h.base}/mcp`,
          ...overrides,
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    const wrongVerifier = await exchange({ code_verifier: pkce().verifier });
    assert.equal(wrongVerifier.status, 400);
    assert.equal(wrongVerifier.body.error, "invalid_grant");

    const tokenRes = await exchange();
    assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.body));
    assert.equal(String(tokenRes.body.token_type).toLowerCase(), "bearer");
    assert.equal(tokenRes.body.scope, "mcp:read");
    assert.equal(tokenRes.body.resource, `${h.base}/mcp`);
    assert.ok(tokenRes.body.expires_in >= 60 && tokenRes.body.expires_in <= 900);
    assert.ok(tokenRes.body.access_token.length > 20);
    assert.ok(tokenRes.body.refresh_token.length > 20);

    // Kein Klartext-Token im KV-Speicher (nur Hashes/verschlüsselte Props).
    const kv = h.app.appEnv.OAUTH_KV;
    const rawAll = kv.snapshotKeys().map((key) => JSON.stringify(kv.rawGet(key))).join("\n");
    assert.equal(rawAll.includes(tokenRes.body.access_token), false);
    assert.equal(rawAll.includes(tokenRes.body.refresh_token), false);
    assert.equal(rawAll.includes(authCode), false);

    // Refresh rotiert das Refresh-Token.
    const refreshRes = await fetch(`${h.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenRes.body.refresh_token,
        client_id: client.body.client_id,
        resource: `${h.base}/mcp`,
      }),
    });
    const refreshed = await refreshRes.json();
    assert.equal(refreshRes.status, 200, JSON.stringify(refreshed));
    assert.notEqual(refreshed.access_token, tokenRes.body.access_token);
    assert.notEqual(refreshed.refresh_token, tokenRes.body.refresh_token);
    // Das vorherige Refresh-Token bleibt bis zur ersten Nutzung des neuen gültig (Retry-Schutz).
    const secondRefresh = await fetch(`${h.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshed.refresh_token,
        client_id: client.body.client_id,
        resource: `${h.base}/mcp`,
      }),
    });
    assert.equal(secondRefresh.status, 200);
    const staleRefresh = await fetch(`${h.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenRes.body.refresh_token,
        client_id: client.body.client_id,
        resource: `${h.base}/mcp`,
      }),
    });
    assert.equal(staleRefresh.status, 400);

    // Neuer Access-Token funktioniert; Revoke macht ihn ungültig.
    const beforeRevoke = await mcpCall(h.base, refreshed.access_token, "tools/list");
    assert.equal(beforeRevoke.status, 200);
    const revokeRes = await fetch(`${h.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ token: refreshed.access_token, client_id: client.body.client_id }),
    });
    assert.ok([200, 204].includes(revokeRes.status));
    const afterRevoke = await mcpCall(h.base, refreshed.access_token, "tools/list");
    assert.equal(afterRevoke.status, 401);

    // Code-Replay nach Einlösung wird abgelehnt (und darf keine neuen Tokens ausstellen).
    const codeReplay = await exchange();
    assert.equal(codeReplay.status, 400);
    assert.equal(codeReplay.body.error, "invalid_grant");
  } finally {
    await h.close();
  }
});

test("B: Admin-OTP nur für aktive Admins, Access-JWT nur signiert, kein Header-Vertrauen", async () => {
  const h = await startHarness();
  try {
    const redirectUri = "http://127.0.0.1:43211/cb";
    const client = await dcr(h.base, redirectUri);
    const { challenge } = pkce();
    const authUrl = authorizeUrl(h.base, { clientId: client.body.client_id, redirectUri, challenge, scope: "mcp:read" });

    // Gast/Unbekannt: generische Antwort, keine Mail, kein Adminzugang.
    const guest = await adminCodeLogin(h.base, h.sentEmails, "gast@example.test", "/authorize");
    assert.equal(guest.request.status, 200);
    assert.equal(guest.code, null);
    assert.match(guest.html, /Falls diese E-Mail-Adresse zu einem aktiven Admin-Konto gehört/);
    const guestVerify = await fetch(`${h.base}/oauth/admin/verify`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ email: "gast@example.test", code: "123456", return_to: "/authorize" }),
    });
    assert.equal(guestVerify.status, 400);
    assert.equal(cookieHeader(guestVerify), "");

    // Falsche Herkunft beim Code-Request.
    const badOrigin = await fetch(`${h.base}/oauth/admin/request-code`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: new URLSearchParams({ email: "owner@example.test", return_to: "/authorize" }),
    });
    assert.equal(badOrigin.status, 403);

    // Open-Redirect-Schutz im return_to.
    const login = await adminCodeLogin(h.base, h.sentEmails, "owner@example.test", "//evil.example/phish");
    assert.equal(login.verify.status, 303);
    assert.equal(login.verify.headers.get("location"), "/authorize");

    // Gefälschtes Access-JWT (falsche Signatur) wird nicht vertraut -> Login-Seite.
    const { pair: otherPair } = createVerifier();
    const forgedAccess = await fetch(authUrl, {
      redirect: "manual",
      headers: { "cf-access-jwt-assertion": adminToken({ pair: otherPair, email: "owner@example.test" }) },
    });
    assert.equal(forgedAccess.status, 200);
    assert.match(await forgedAccess.text(), /Admin-Anmeldung/);
    // Header allein mit beliebiger E-Mail ist wertlos.
    const rawHeader = await fetch(authUrl, {
      redirect: "manual",
      headers: { "cf-access-jwt-assertion": "owner@example.test" },
    });
    assert.equal(rawHeader.status, 200);
    assert.match(await rawHeader.text(), /Admin-Anmeldung/);

    // Falsche aud/iss, abgelaufen oder alg=none werden ebenfalls nicht akzeptiert.
    const invalidClaims = [
      adminToken({ pair: h.pair, email: "owner@example.test", aud: "other-aud" }),
      adminToken({ pair: h.pair, email: "owner@example.test", iss: "https://evil.cloudflareaccess.com" }),
      adminToken({ pair: h.pair, email: "owner@example.test", exp: -10 }),
      `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ email: "owner@example.test", aud: "test-aud", iss: "https://test.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.`,
    ];
    for (const token of invalidClaims) {
      const res = await fetch(authUrl, { redirect: "manual", headers: { "cf-access-jwt-assertion": token } });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Admin-Anmeldung/, "Ungültige Access-Claims dürfen nicht einloggen");
    }

    // Gültiges signiertes Access-JWT mit korrekter aud/iss und aktivem Admin: direkt Consent.
    const validAccess = await fetch(authUrl, {
      redirect: "manual",
      headers: { "cf-access-jwt-assertion": adminToken({ pair: h.pair, email: "owner@example.test" }) },
    });
    assert.equal(validAccess.status, 200);
    assert.match(await validAccess.text(), /Einwilligung|erlauben/);
    assert.doesNotMatch(await (await fetch(authUrl, { redirect: "manual", headers: { "cf-access-jwt-assertion": adminToken({ pair: h.pair, email: "gast@example.test" }) } })).text(), /Einwilligung/);

    // P0: Zweck-Trennung – Gast-OTP für Admin-E-Mail öffnet keinen MCP-Zugang.
    const guestCodeReq = await fetch(`${h.base}/api/auth/request-code`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "owner@example.test" }),
    });
    assert.equal(guestCodeReq.status, 200);
    const guestPurposeCode = h.sentEmails.at(-1).code;
    const guestCodeAtMcp = await fetch(`${h.base}/oauth/admin/verify`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ email: "owner@example.test", code: guestPurposeCode, return_to: "/authorize" }),
    });
    assert.equal(guestCodeAtMcp.status, 400);
    assert.equal(cookieHeader(guestCodeAtMcp), "");

    // MCP-Admin-Code funktioniert nicht für den Gäste-Login und bleibt für MCP gültig.
    const mcpCodeReq = await fetch(`${h.base}/oauth/admin/request-code`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ email: "owner@example.test", return_to: "/authorize" }),
    });
    assert.equal(mcpCodeReq.status, 200);
    const mcpPurposeCode = h.sentEmails.at(-1).code;
    const mcpCodeAtGuest = await fetch(`${h.base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "owner@example.test", code: mcpPurposeCode }),
    });
    assert.equal(mcpCodeAtGuest.status, 401);
    const mcpCodeAtMcp = await fetch(`${h.base}/oauth/admin/verify`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ email: "owner@example.test", code: mcpPurposeCode, return_to: "/authorize" }),
    });
    assert.equal(mcpCodeAtMcp.status, 303);
    assert.match(cookieHeader(mcpCodeAtMcp), /seeten_mcp_auth=/);

    // Rate Limit: max. 5 Code-Anfragen pro E-Mail im Fenster.
    for (let i = 0; i < 4; i += 1) {
      const res = await adminCodeLogin(h.base, h.sentEmails, "rate@example.test", "/authorize");
      assert.equal(res.request.status, 200);
    }
    // rate@example.test ist kein Admin -> es wurden keine Mails versendet; Rate-Limit greift trotzdem.
    let limited = null;
    for (let i = 0; i < 4; i += 1) {
      const response = await fetch(`${h.base}/oauth/admin/request-code`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
        body: new URLSearchParams({ email: "rate@example.test", return_to: "/authorize" }),
      });
      if (response.status === 429) {
        limited = response;
        break;
      }
    }
    assert.ok(limited, "Rate Limit muss 429 liefern");
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  } finally {
    await h.close();
  }
});

test("B: MCP-Tools, Scopes/Step-up, PII-Redaktion, Idempotenz, CAS und Audit", async () => {
  const h = await startHarness();
  try {
    const readOnly = await obtainTokens({ base: h.base, sentEmails: h.sentEmails, scope: "mcp:read" });
    assert.equal(readOnly.token.status, 200);
    const readToken = readOnly.token.body.access_token;

    // Legacy-Client 2025-06-18: initialize, tools/list, tools/call.
    const init = await mcpCall(h.base, readToken, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, "Seeten-Festival");
    assert.equal(init.json.result.protocolVersion, "2025-06-18");

    const list = await mcpCall(h.base, readToken, "tools/list");
    assert.equal(list.status, 200);
    const tools = list.json.result.tools;
    const names = tools.map((tool) => tool.name);
    for (const expected of ["get_event", "get_overview", "get_plan_summary", "list_todos", "get_todo", "list_registrations", "get_invitation_status", "list_content", "preview_delete_todo_list", "create_todo", "update_todo", "create_todo_list", "update_todo_list", "update_content", "update_event"]) {
      assert.ok(names.includes(expected), `Tool ${expected} fehlt`);
    }
    for (const forbidden of ["delete_todo", "delete_todo_list", "add_admin", "remove_admin", "send_newsletter", "send_invitation", "execute_sql", "fetch_url"]) {
      assert.equal(names.includes(forbidden), false, `Destruktives/unsicheres Tool ${forbidden} darf nicht existieren`);
    }
    const readTool = tools.find((tool) => tool.name === "get_event");
    assert.equal(readTool.annotations.readOnlyHint, true);
    assert.equal(readTool.annotations.destructiveHint, false);
    const writeTool = tools.find((tool) => tool.name === "create_todo");
    assert.equal(writeTool.annotations.readOnlyHint, false);
    assert.equal(writeTool.annotations.destructiveHint, false);
    assert.equal(writeTool.inputSchema.additionalProperties, false);

    const event = await toolCall(h.base, readToken, "get_event");
    assert.equal(event.status, 200);
    assert.equal(event.data.name, "Seeten-Festival");
    assert.equal("privateInfo" in event.data, false);
    assert.equal("contactEmail" in event.data, false);

    // Gast-Registrierung mit PII anlegen; Tools dürfen keine E-Mail/Namen/Notizen leaken.
    const guestMailBefore = h.sentEmails.length;
    const reqCode = await fetch(`${h.base}/api/auth/request-code`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "geheim@example.test" }),
    });
    assert.equal(reqCode.status, 200);
    const guestCode = h.sentEmails.at(-1).code;
    const guestLogin = await fetch(`${h.base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "geheim@example.test", code: guestCode }),
    });
    const guestCookie = cookieHeader(guestLogin);
    const guestSave = await fetch(`${h.base}/api/me/registration`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: h.base, cookie: guestCookie },
      body: JSON.stringify({
        displayName: "Geheime Person",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        foodNotes: "Allergie-Geheimnis",
        notes: "Private Nachricht",
        arrivalDay: "2027-07-30",
        arrivalSlot: "morning",
        departureDay: "2027-08-01",
        departureSlot: "afternoon",
        privacyAccepted: true,
      }),
    });
    assert.equal(guestSave.status, 200);
    assert.ok(h.sentEmails.length > guestMailBefore);

    for (const [tool, args] of [
      ["list_registrations", {}],
      ["get_invitation_status", {}],
      ["get_overview", {}],
      ["get_plan_summary", {}],
    ]) {
      const res = await toolCall(h.base, readToken, tool, args);
      assert.equal(res.status, 200, `${tool} fehlgeschlagen`);
      for (const secret of ["geheim@example.test", "Geheime Person", "Allergie-Geheimnis", "Private Nachricht"]) {
        assert.equal(res.text.includes(secret), false, `${tool} darf ${secret} nicht ausgeben`);
      }
    }
    const regs = await toolCall(h.base, readToken, "list_registrations");
    assert.equal(regs.data.total, 1);
    assert.equal(regs.data.registrations[0].attendance, "zugesagt");
    assert.equal(regs.data.registrations[0].guestsCount, 3);
    assert.equal("email" in regs.data.registrations[0], false);
    assert.equal("displayName" in regs.data.registrations[0], false);
    const plan = await toolCall(h.base, readToken, "get_plan_summary");
    assert.equal(plan.data.totals.totalAttendees, 3);
    assert.equal(plan.data.totals.fullyPlannedAttendees, 3);

    // Read-only-Token darf nicht schreiben -> MCP-Step-up (403 insufficient_scope).
    const deniedWrite = await mcpCall(h.base, readToken, "tools/call", {
      name: "create_todo",
      arguments: { title: "Ohne Schreibscope", listId: "open" },
    });
    assert.equal(deniedWrite.status, 403);
    assert.equal(deniedWrite.json.error, "insufficient_scope");
    assert.match(deniedWrite.response.headers.get("www-authenticate") || "", /scope="mcp:read mcp:todos.write"/);

    // Neuer Grant mit Schreib-Scopes.
    const writeGrant = await obtainTokens({
      base: h.base,
      sentEmails: h.sentEmails,
      scope: "mcp:read mcp:todos.write mcp:content.write mcp:event.write",
    });
    assert.equal(writeGrant.token.status, 200);
    const writeToken = writeGrant.token.body.access_token;

    // Größenlimit mit gültigem Token: >64 KB wird mit 413 abgelehnt.
    const bigBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_event", arguments: { pad: "x".repeat(70000) } } });
    const bigCall = await mcpCall(h.base, writeToken, "tools/call", {}, { bodyOverride: bigBody });
    assert.equal(bigCall.status, 413);

    // Eingabevalidierung: zusätzliche Felder (actor/email), fehlender Idempotenzschlüssel und SQL-Strings.
    const missingKey = await toolCall(h.base, writeToken, "create_todo", { title: "Ohne Schlüssel", listId: "open" });
    assert.ok(missingKey.result?.isError || missingKey.json?.error, "Idempotenzschlüssel muss Pflicht sein");
    const extraField = await toolCall(h.base, writeToken, "create_todo", {
      title: "Injektion",
      listId: "open",
      actor: "owner@example.test",
      idempotencyKey: "idem-extra-0001",
    });
    assert.ok(extraField.result?.isError || extraField.json?.error || extraField.data?.error, "Unbekannte Felder müssen abgelehnt werden");
    const badList = await toolCall(h.base, writeToken, "create_todo", {
      title: "SQL",
      listId: "open'; DROP TABLE todos;--",
      idempotencyKey: "idem-badlist-0001",
    });
    assert.ok(badList.result?.isError || badList.data?.error);
    const tables = await h.app.appDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").first();
    assert.ok(tables);

    // create_todo mit Pflicht-Idempotenzschlüssel: Doppelaufruf erzeugt keine zweite Karte.
    const createPayload = {
      title: "MCP-Karte",
      listId: "open",
      priority: "high",
      labels: ["food"],
      checklist: [{ text: "Kabel prüfen" }],
      idempotencyKey: "idem-create-0001",
    };
    const created = await toolCall(h.base, writeToken, "create_todo", createPayload);
    assert.equal(created.status, 200, created.text);
    assert.equal(created.result.isError, undefined);
    const todoId = created.data.todo.id;
    assert.equal(created.data.todo.checklist.length, 1);
    const replay = await toolCall(h.base, writeToken, "create_todo", createPayload);
    assert.equal(replay.data.idempotentReplay, true);
    assert.equal(replay.data.todo.id, todoId);
    const countTodos = (await h.app.appDb.prepare("SELECT COUNT(*) n FROM todos WHERE title = 'MCP-Karte'").first()).n;
    assert.equal(Number(countTodos), 1);
    // Gleicher Schlüssel mit anderem Inhalt => Konflikt, keine stille Wiederverwendung.
    const differentPayload = await toolCall(h.base, writeToken, "create_todo", {
      ...createPayload,
      title: "Anderes Ziel",
    });
    assert.equal(differentPayload.data.error, "idempotency_conflict");
    assert.equal((await h.app.appDb.prepare("SELECT COUNT(*) n FROM todos WHERE title = 'Anderes Ziel'").first()).n, 0);
    // Gleicher Schlüssel mit anderem Werkzeug => Konflikt.
    const reusedKey = await toolCall(h.base, writeToken, "create_todo_list", {
      title: "Andere Liste",
      idempotencyKey: "idem-create-0001",
    });
    assert.equal(reusedKey.data.error, "idempotency_conflict");

    // Parallele Updates mit derselben Revision: genau einer gewinnt, einer bekommt Konflikt.
    const revision = created.data.todo.revision;
    const [u1, u2] = await Promise.all([
      toolCall(h.base, writeToken, "update_todo", { id: todoId, expectedRevision: revision, details: "A" }),
      toolCall(h.base, writeToken, "update_todo", { id: todoId, expectedRevision: revision, details: "B" }),
    ]);
    const outcomes = [u1, u2].map((entry) => ({ error: entry.data?.error || null, conflict: entry.data?.conflict === true }));
    assert.equal(outcomes.filter((entry) => !entry.error).length, 1);
    assert.equal(outcomes.filter((entry) => entry.error === "conflict").length, 1);
    const freshTodo = await h.app.appDb.prepare("SELECT revision FROM todos WHERE id = ?").bind(todoId).first();
    assert.equal(Number(freshTodo.revision), revision + 1);

    // Listen: anlegen (Idempotenz Pflicht), archivieren (reversibel), Vorschau ohne Seiteneffekt.
    const listCreated = await toolCall(h.base, writeToken, "create_todo_list", {
      title: "MCP Liste",
      idempotencyKey: "idem-list-0001",
    });
    const newList = listCreated.data.list;
    const listReplay = await toolCall(h.base, writeToken, "create_todo_list", {
      title: "MCP Liste",
      idempotencyKey: "idem-list-0001",
    });
    assert.equal(listReplay.data.idempotentReplay, true);
    assert.equal(listReplay.data.list.id, newList.id);
    const listDifferent = await toolCall(h.base, writeToken, "create_todo_list", {
      title: "MCP Liste anders",
      idempotencyKey: "idem-list-0001",
    });
    assert.equal(listDifferent.data.error, "idempotency_conflict");
    const archived = await toolCall(h.base, writeToken, "update_todo_list", {
      id: newList.id,
      expectedRevision: newList.revision,
      archived: true,
    });
    assert.ok(archived.data.list.archived_at);
    const preview = await toolCall(h.base, writeToken, "preview_delete_todo_list", { listId: "open" });
    assert.equal(preview.data.destructive, true);
    assert.equal(preview.data.targetListId, "doing");
    const openList = await h.app.appDb.prepare("SELECT COUNT(*) n FROM todo_lists WHERE id = 'open'").first();
    assert.equal(Number(openList.n), 1, "Vorschau darf nichts löschen");

    // Inhalte: Pflicht-Revision, atomarer CAS, parallele Schreiber clobbern nicht.
    const contentBefore = await toolCall(h.base, readToken, "list_content");
    const contentRev = contentBefore.data.revision;
    assert.ok(contentRev);
    const noRevisionContent = await toolCall(h.base, writeToken, "update_content", {
      key: "landing_disclaimer",
      value: "<p>Ohne Revision</p>",
    });
    assert.ok(noRevisionContent.result?.isError || noRevisionContent.json?.error, "expectedRevision muss Pflicht sein");
    const [c1, c2] = await Promise.all([
      toolCall(h.base, writeToken, "update_content", {
        key: "landing_disclaimer",
        value: "<p>Kandidat A</p>",
        expectedRevision: contentRev,
      }),
      toolCall(h.base, writeToken, "update_content", {
        key: "landing_disclaimer",
        value: "<p>Kandidat B</p>",
        expectedRevision: contentRev,
      }),
    ]);
    const contentOutcomes = [c1, c2].map((entry) => ({ error: entry.data?.error || null, content: entry.data?.content || null }));
    assert.equal(contentOutcomes.filter((entry) => !entry.error).length, 1, JSON.stringify(contentOutcomes));
    assert.equal(contentOutcomes.filter((entry) => entry.error === "conflict").length, 1);
    const storedContent = (await toolCall(h.base, readToken, "list_content")).data;
    const winner = contentOutcomes.find((entry) => !entry.error).content;
    assert.equal(storedContent.content.landing_disclaimer, winner);
    assert.notEqual(storedContent.revision, contentRev);
    // Sanitizer arbeitet weiterhin; HTML-Bereinigung vor CAS.
    const sanitizedContent = await toolCall(h.base, writeToken, "update_content", {
      key: "landing_disclaimer",
      value: "<p>Hinweis <strong>neu</strong></p><script>alert(1)</script>",
      expectedRevision: storedContent.revision,
    });
    assert.equal(sanitizedContent.data.content, "<p>Hinweis <strong>neu</strong></p>");
    const badContentKey = await toolCall(h.base, writeToken, "update_content", {
      key: "secret",
      value: "x",
      expectedRevision: sanitizedContent.data.revision,
    });
    assert.ok(badContentKey.result?.isError || badContentKey.json?.error);

    // Event: Pflicht-Revision, atomarer CAS, keine Zugriffs-Schalter über MCP.
    const eventBefore = await toolCall(h.base, readToken, "get_event");
    const eventRev = eventBefore.data.revision;
    assert.ok(eventRev);
    const policyToggle = await toolCall(h.base, writeToken, "update_event", {
      expectedRevision: eventRev,
      registrationOpen: false,
    });
    assert.ok(policyToggle.result?.isError || policyToggle.json?.error, "registrationOpen/invitationOnly dürfen nicht über MCP änderbar sein");
    const noRevisionEvent = await toolCall(h.base, writeToken, "update_event", { publicNote: "Ohne Revision" });
    assert.ok(noRevisionEvent.result?.isError || noRevisionEvent.json?.error);
    const badDays = await toolCall(h.base, writeToken, "update_event", {
      expectedRevision: eventRev,
      days: ["2027-07-30", "2027-07-31", "2027-08-02"],
    });
    assert.equal(badDays.data.error, "validation_error");
    const [e1, e2] = await Promise.all([
      toolCall(h.base, writeToken, "update_event", { expectedRevision: eventRev, publicNote: "Kandidat A" }),
      toolCall(h.base, writeToken, "update_event", { expectedRevision: eventRev, publicNote: "Kandidat B" }),
    ]);
    const eventOutcomes = [e1, e2].map((entry) => ({ error: entry.data?.error || null, publicNote: entry.data?.publicNote || null }));
    assert.equal(eventOutcomes.filter((entry) => !entry.error).length, 1, JSON.stringify(eventOutcomes));
    assert.equal(eventOutcomes.filter((entry) => entry.error === "conflict").length, 1);
    const eventAfter = await toolCall(h.base, readToken, "get_event");
    assert.equal(eventAfter.data.publicNote, eventOutcomes.find((entry) => !entry.error).publicNote);
    assert.equal(eventAfter.data.revision, eventRev + 1);
    const goodEvent = await toolCall(h.base, writeToken, "update_event", {
      expectedRevision: eventAfter.data.revision,
      publicNote: "MCP Hinweis",
      mealTimes: { breakfast: "08:30", lunch: "13:00", dinner: "19:00" },
    });
    assert.equal(goodEvent.data.publicNote, "MCP Hinweis");
    assert.equal(goodEvent.data.mealTimes.breakfast, "08:30");
    assert.equal(goodEvent.data.revision, eventRev + 2);

    // Audit: Actor kommt aus dem Token, keine Inhalte/Codes in Ziel/Logs.
    const audits = (await h.app.appDb.prepare("SELECT actor, action, target FROM audit_log WHERE action LIKE 'mcp_%'").all()).results;
    assert.ok(audits.some((row) => row.action === "mcp_todo_created" && row.target === todoId && row.actor === "owner@example.test"));
    assert.ok(audits.some((row) => row.action === "mcp_content_updated" && row.target === "landing_disclaimer"));
    const auditText = JSON.stringify(audits);
    assert.equal(auditText.includes("Kabel prüfen"), false);
    assert.equal(auditText.includes("Hinweis"), false);
    assert.equal(auditText.includes("geheim@example.test"), false);
    assert.equal(auditText.includes("123456"), false);
  } finally {
    await h.close();
  }
});

test("B: Rollen/Revocation, Per-Admin-Verbindungen und Token-Manipulation", async () => {
  const h = await startHarness();
  try {
    // Zweiter Admin (nicht Owner) über Owner-API.
    const added = await fetch(`${h.base}/admin/api/admins`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base, ...h.owner },
      body: JSON.stringify({ email: "helfer@example.test" }),
    });
    assert.equal(added.status, 201);
    const helperAdmin = await added.json();

    const helperGrant = await obtainTokens({
      base: h.base,
      sentEmails: h.sentEmails,
      email: "helfer@example.test",
      scope: "mcp:read mcp:todos.write",
    });
    assert.equal(helperGrant.token.status, 200);
    const token = helperGrant.token.body.access_token;
    const readOk = await toolCall(h.base, token, "list_todos");
    assert.equal(readOk.status, 200);

    // Admin-Status zeigt eigene Verbindung ohne Secrets; Owner sieht sie nicht als seine.
    const helperHeaders = { "cf-access-jwt-assertion": adminToken({ pair: h.pair, email: "helfer@example.test" }) };
    const statusRes = await fetch(`${h.base}/admin/api/mcp/status`, { headers: helperHeaders });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()).mcp;
    assert.equal(status.available, true);
    assert.equal(status.name, "Seeten-Festival");
    assert.match(status.endpoint, /\/mcp$/);
    assert.equal(status.grants.length, 1);
    assert.equal(status.grants[0].clientName, "Test Client");
    assert.equal(status.grants[0].redirectHost, "127.0.0.1:43210");
    assert.equal("access_token" in status.grants[0], false);
    assert.equal("refresh_token" in status.grants[0], false);
    const ownerStatus = await (await fetch(`${h.base}/admin/api/mcp/status`, { headers: h.owner })).json();
    assert.equal(ownerStatus.mcp.grants.length, 0, "Verbindungen sind pro Admin getrennt");

    // Admin deaktivieren -> Token sofort ungültig (403), auch für tools/list.
    const deactivated = await fetch(`${h.base}/admin/api/admins/${helperAdmin.id}`, {
      method: "DELETE",
      headers: { origin: h.base, ...h.owner },
    });
    assert.equal(deactivated.status, 200);
    const revokedCall = await toolCall(h.base, token, "list_todos");
    assert.equal(revokedCall.status, 403);
    assert.equal(revokedCall.json.error, "admin_revoked");
    const revokedList = await mcpCall(h.base, token, "tools/list");
    assert.equal(revokedList.status, 403);

    // Owner-Verbindung: Per-Admin-Widerruf beendet Token sofort.
    const ownerGrant = await obtainTokens({ base: h.base, sentEmails: h.sentEmails, scope: "mcp:read" });
    const ownerToken = ownerGrant.token.body.access_token;
    assert.equal((await mcpCall(h.base, ownerToken, "tools/list")).status, 200);
    const ownerStatus2 = await (await fetch(`${h.base}/admin/api/mcp/status`, { headers: h.owner })).json();
    assert.equal(ownerStatus2.mcp.grants.length, 1);
    const grantId = ownerStatus2.mcp.grants[0].id;
    // Reaktivierter Zweit-Admin kann fremde Owner-Verbindung nicht widerrufen.
    const reactivated = await fetch(`${h.base}/admin/api/admins`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base, ...h.owner },
      body: JSON.stringify({ email: "helfer@example.test" }),
    });
    assert.equal(reactivated.status, 201);
    const foreignRevoke = await fetch(`${h.base}/admin/api/mcp/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base, ...helperHeaders },
      body: JSON.stringify({ grantId }),
    });
    assert.equal(foreignRevoke.status, 404);
    const stillThere = await (await fetch(`${h.base}/admin/api/mcp/status`, { headers: h.owner })).json();
    assert.equal(stillThere.mcp.grants.length, 1);
    const revoke = await fetch(`${h.base}/admin/api/mcp/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base, ...h.owner },
      body: JSON.stringify({ grantId }),
    });
    assert.equal(revoke.status, 200);
    assert.equal((await mcpCall(h.base, ownerToken, "tools/list")).status, 401);
    const afterForeign = await (await fetch(`${h.base}/admin/api/mcp/status`, { headers: h.owner })).json();
    assert.equal(afterForeign.mcp.grants.length, 0);

    // Token-Manipulation: falsche Audience und abgelaufener Token werden abgelehnt.
    const tamperGrant = await obtainTokens({ base: h.base, sentEmails: h.sentEmails, scope: "mcp:read" });
    const tamperToken = tamperGrant.token.body.access_token;
    const kv = h.app.appEnv.OAUTH_KV;
    const tokenHash = crypto.createHash("sha256").update(tamperToken).digest("hex");
    const tokenKey = kv.snapshotKeys().find((key) => key.startsWith("token:") && key.endsWith(`:${tokenHash}`));
    assert.ok(tokenKey, "Token-Record muss über den Hash auffindbar sein");
    const record = kv.rawGet(tokenKey);
    const data = JSON.parse(record.value);
    assert.equal("audience" in data, true);
    const original = record.value;
    kv.rawPut(tokenKey, { ...record, value: JSON.stringify({ ...data, audience: "https://other.example/mcp" }) });
    const wrongAud = await mcpCall(h.base, tamperToken, "tools/list");
    assert.equal(wrongAud.status, 401);
    kv.rawPut(tokenKey, { ...record, value: JSON.stringify({ ...data, expiresAt: Math.floor(Date.now() / 1000) - 10 }) });
    const expired = await mcpCall(h.base, tamperToken, "tools/list");
    assert.equal(expired.status, 401);
    kv.rawPut(tokenKey, { ...record, value: original });

    // Kein Gast-Token: Gast-OTP aus dem Gästebereich öffnet keinen Admin-MCP.
    const guestCookieLogin = await adminCodeLogin(h.base, h.sentEmails, "gast2@example.test");
    assert.equal(guestCookieLogin.code, null);
    await fetch(`${h.base}/api/auth/request-code`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "gast2@example.test" }),
    });
    await fetch(`${h.base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.base },
      body: JSON.stringify({ email: "gast2@example.test", code: h.sentEmails.at(-1).code }),
    });
    const guestMe = await fetch(`${h.base}/api/me`, { headers: { cookie: guestCookieLogin.cookie || "seeten_session=none" } });
    assert.equal(guestMe.status, 401);
  } finally {
    await h.close();
  }
});


test("B: Offizieller MCP-SDK-Client (Streamable HTTP) initialize/list/call mit Token", async () => {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const h = await startHarness();
  try {
    const grant = await obtainTokens({ base: h.base, sentEmails: h.sentEmails, scope: "mcp:read" });
    assert.equal(grant.token.status, 200);
    const transport = new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), {
      authProvider: { token: async () => grant.token.body.access_token },
    });
    const client = new Client({ name: "seeten-sdk-test", version: "1.0.0" });
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "Seeten-Festival");
    const listed = await client.listTools();
    assert.ok(listed.tools.length >= 10);
    assert.ok(listed.tools.some((tool) => tool.name === "get_event" && tool.annotations?.readOnlyHint === true));
    const called = await client.callTool({ name: "get_event", arguments: {} });
    assert.equal(called.isError, undefined);
    const parsed = JSON.parse(called.content[0].text);
    assert.equal(parsed.name, "Seeten-Festival");
    await client.close();
  } finally {
    await h.close();
  }
});

test("B: Öffentliche OAuth-Rate-Limits (DCR/Token/Authorize), fail-closed und kein KV-Write bei Excess", async () => {
  const h = await startHarness();
  try {
    const kv = h.app.appEnv.OAUTH_KV;
    const clientKeys = () => kv.snapshotKeys().filter((key) => key.startsWith("client:")).length;
    const redirectUri = "http://127.0.0.1:43210/cb";
    for (let i = 0; i < 10; i += 1) {
      const res = await dcr(h.base, redirectUri, { client_name: `Rate Client ${i}` });
      assert.equal(res.status, 201, `DCR ${i + 1} muss erlaubt sein`);
    }
    assert.equal(clientKeys(), 10);
    const blockedDcr = await dcr(h.base, redirectUri, { client_name: "Rate Client 11" });
    assert.equal(blockedDcr.status, 429);
    assert.equal(blockedDcr.body.error, "temporarily_unavailable");
    assert.ok(Number(blockedDcr.body.retryAfterSeconds) >= 1);
    assert.equal(clientKeys(), 10, "Geblockte DCR darf keinen KV-Client schreiben");

    // Token-Endpunkt: nach 60 Anfragen im Fenster wird die 61. mit 429 abgewiesen, ohne KV-Token.
    let lastStatus = 0;
    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(`${h.base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "invalid", redirect_uri: redirectUri, client_id: "none", code_verifier: "x" }),
      });
      lastStatus = res.status;
      assert.notEqual(res.status, 429, `Token-Anfrage ${i + 1} darf noch nicht limitiert sein`);
      await res.text();
    }
    assert.ok([400, 401].includes(lastStatus));
    const blockedToken = await fetch(`${h.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.base },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "invalid" }),
    });
    assert.equal(blockedToken.status, 429);
    assert.ok(Number(blockedToken.headers.get("retry-after")) >= 1);
    assert.equal((await blockedToken.json()).error, "temporarily_unavailable");
    assert.equal(kv.snapshotKeys().filter((key) => key.startsWith("token:")).length, 0);

    // Authorize: nach 30 Anfragen wird die 31. mit 429 HTML abgewiesen (kein Redirect).
    let lastAuthStatus = 0;
    for (let i = 0; i < 30; i += 1) {
      const res = await fetch(`${h.base}/authorize?response_type=code&client_id=unknown&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=abc&code_challenge_method=S256&state=s`, { redirect: "manual" });
      lastAuthStatus = res.status;
      assert.notEqual(res.status, 429);
      await res.text();
    }
    assert.equal(lastAuthStatus, 400);
    const blockedAuth = await fetch(`${h.base}/authorize?response_type=code&client_id=unknown`, { redirect: "manual" });
    assert.equal(blockedAuth.status, 429);
    assert.equal(blockedAuth.headers.get("location"), null);
    assert.match(await blockedAuth.text(), /Zu viele Anfragen/);
  } finally {
    await h.close();
  }

  // Fail closed bei nicht verfügbarem Rate-Limit-Speicher.
  const h2 = await startHarness();
  try {
    h2.app.appDb.sqlite.exec("DROP TABLE rate_limits");
    const res = await fetch(`${h2.base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h2.base },
      body: JSON.stringify({
        client_name: "Fail Closed",
        redirect_uris: ["http://127.0.0.1:43210/cb"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "temporarily_unavailable");
    assert.equal(h2.app.appEnv.OAUTH_KV.snapshotKeys().filter((key) => key.startsWith("client:")).length, 0);
  } finally {
    await h2.close();
  }
});

test("B: Event-CAS Snapshot/Web-Retry und MCP-Parallelschreiber clobbern keine Felder", async () => {
  const h = await startHarness();
  try {
    const db = h.app.appDb;
    const { saveEventCas, updateEventCas, getEvent, getEventRevision } = await import("../src/d1-store.mjs");
    // Keine settings-Zeile: nur initiale Revision 1 ist gültig.
    const wrongInitial = await updateEventCas(db, { claim: "Falsch" }, 2, Date.now());
    assert.equal(wrongInitial.ok, false);
    assert.equal(wrongInitial.conflict, true);
    assert.equal(await getEventRevision(db), 1);
    assert.equal((await getEvent(db)).claim, "Ein Wochenende in und vor der Halle. Zelt aufbauen, Musik an, bleiben.");

    const first = await updateEventCas(db, { claim: "MCP Start" }, 1, Date.now());
    assert.equal(first.ok, true);
    assert.equal(first.revision, 2);
    assert.equal(await getEventRevision(db), 2);

    // Wettlauf Web (Teilupdate mit Retry) gegen MCP-CAS mit gleicher Ausgangsrevision.
    const [webResult, mcpResult] = await Promise.all([
      saveEventCas(db, { publicNote: "Web-Hinweis" }, Date.now()),
      updateEventCas(db, { claim: "MCP Parallel" }, 2, Date.now()),
    ]);
    assert.equal(webResult.ok, true, "Web-Teilupdate muss per Retry durchgehen");
    const finalEvent = await getEvent(db);
    assert.equal(finalEvent.publicNote, "Web-Hinweis", "Web-Feld darf nicht verloren gehen");
    if (mcpResult.ok) {
      assert.equal(finalEvent.claim, "MCP Parallel");
      assert.equal(mcpResult.revision, 3);
    } else {
      assert.equal(mcpResult.conflict, true);
      assert.equal(finalEvent.claim, "MCP Start", "Konfliktierter MCP-Schreiber darf nichts clobbern");
    }
    const successfulWrites = 1 + (mcpResult.ok ? 1 : 0);
    assert.equal(await getEventRevision(db), 2 + successfulWrites);

    // Zwei parallele Web-Teilupdates auf unterschiedliche Felder: beide erhalten.
    const [w1, w2] = await Promise.all([
      saveEventCas(db, { publicNote: "Web A" }, Date.now()),
      saveEventCas(db, { locationDetail: "Halle links" }, Date.now()),
    ]);
    assert.equal(w1.ok, true);
    assert.equal(w2.ok, true);
    const merged = await getEvent(db);
    assert.equal(merged.publicNote, "Web A");
    assert.equal(merged.locationDetail, "Halle links");
    assert.equal(await getEventRevision(db), 2 + successfulWrites + 2);
  } finally {
    await h.close();
  }
});

test("B: consumeLoginCode ist atomar für Zweck und Ablauf", async () => {
  const h = await startHarness();
  try {
    const { createLoginCode, consumeLoginCode } = await import("../src/d1-store.mjs");
    const db = h.app.appDb;
    const now = Date.now();
    const guestId = await createLoginCode(db, { email: "atomic@example.test", codeHash: "h1", expiresAt: new Date(now + 2000).toISOString(), purpose: "guest" }, now);
    const adminId = await createLoginCode(db, { email: "atomic@example.test", codeHash: "h2", expiresAt: new Date(now + 20000).toISOString(), purpose: "mcp_admin" }, now);
    // Zweckbindung: Admin-Code ist kein Gast-Code und umgekehrt.
    assert.equal(await consumeLoginCode(db, adminId, now + 1000, "guest"), false);
    assert.equal(await consumeLoginCode(db, guestId, now + 1000, "mcp_admin"), false);
    // Ablauf: abgelaufener Code ist nicht konsumierbar.
    assert.equal(await consumeLoginCode(db, guestId, now + 3000, "guest"), false);
    // Einmaligkeit: genau ein Konsum gelingt.
    assert.equal(await consumeLoginCode(db, adminId, now + 3000, "mcp_admin"), true);
    assert.equal(await consumeLoginCode(db, adminId, now + 4000, "mcp_admin"), false);
  } finally {
    await h.close();
  }
});
