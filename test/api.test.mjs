import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { adminToken, cookieFrom, createVerifier, makeHarness, request, TEST_ORIGIN } from "./helpers.mjs";
import { createApp } from "../server.mjs";
import { CfAccessVerifier } from "../src/cf-access.mjs";

test("öffentliche Eventdaten enthalten keine privaten Felder", async () => {
  const h = await makeHarness();
  try {
    const { status, data } = await request(h.base, "/api/event", { origin: null });
    assert.equal(status, 200);
    assert.equal(data.event.name, "Seeten-Festival");
    assert.equal(data.event.capacity, 100);
    assert.equal("privateInfo" in data.event, false);
    assert.equal("contactEmail" in data.event, false);
  } finally {
    await h.close();
  }
});

test("Gast kann sich mit E-Mail und Einladungscode anmelden und Daten abrufen", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "Gast@Example.com", name: "Gast" },
    });
    assert.equal(created.status, 201);
    assert.match(created.data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(created.data.invitation.email, "gast@example.com");

    const wrong = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "gast@example.com", code: "AAAA-AAAA-AAAA" },
    });
    assert.equal(wrong.status, 401);

    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "GAST@example.com", code: created.data.code.toLowerCase() },
    });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login.response);
    assert.match(cookie, /^seeten_session=/);
    assert.match(login.headers.get("set-cookie"), /HttpOnly/);

    const me = await request(h.base, "/api/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.data.email, "gast@example.com");
    assert.equal(me.data.registration.attendance, "noch_offen");
    assert.equal(me.data.registration.privacy_accepted_at, null);
  } finally {
    await h.close();
  }
});

test("Gast speichert Anmeldung und Daten bleiben nach Neustart erhalten", async () => {
  const { verifier, pair } = createVerifier();
  const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp(join(process.env.TMPDIR || "/tmp", "seeten-persist-")));
  const dbPath = join(dir, "seeten.sqlite");
  try {
    let h = await makeHarness({ databasePath: ":memory:", cfVerifier: verifier });
    // Use a dedicated server with a file database for persistence.
    await h.close();
    const first = createApp({
      databasePath: dbPath,
      sessionSecret: "persist-session-secret-0123456789abcdef0123456789",
      codePepper: "persist-code-pepper-0123456789abcdef0123456789",
      adminEmail: "owner@example.test",
      cfVerifier: verifier,
      allowedOrigins: [TEST_ORIGIN],
    });
    await new Promise((resolve) => first.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${first.address().port}`;
    const created = await request(base, "/admin/api/invitations", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": adminToken({ pair }) },
      body: { email: "persist@example.com", name: "Persist" },
    });
    const login = await request(base, "/api/auth/login", {
      method: "POST",
      body: { email: "persist@example.com", code: created.data.code },
    });
    const cookie = cookieFrom(login.response);
    const saved = await request(base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: { displayName: "Persist", attendance: "zugesagt", camping: "zelt", arrival: "Freitag", departure: "Sonntag", notes: "Hallo", privacyAccepted: true },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.registration.attendance, "zugesagt");
    await new Promise((resolve) => first.close(resolve));

    const second = createApp({
      databasePath: dbPath,
      sessionSecret: "persist-session-secret-0123456789abcdef0123456789",
      codePepper: "persist-code-pepper-0123456789abcdef0123456789",
      adminEmail: "owner@example.test",
      cfVerifier: verifier,
      allowedOrigins: [TEST_ORIGIN],
    });
    await new Promise((resolve) => second.listen(0, "127.0.0.1", resolve));
    const base2 = `http://127.0.0.1:${second.address().port}`;
    const me = await request(base2, "/api/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.data.registration.attendance, "zugesagt");
    assert.equal(me.data.registration.camping, "zelt");
    await new Promise((resolve) => second.close(resolve));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("widerrufene Einladung und neuer Code sperren alte Sitzungen", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "test@example.com" },
    });
    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "test@example.com", code: created.data.code },
    });
    const cookie = cookieFrom(login.response);
    const id = created.data.invitation.id;

    const rotated = await request(h.base, `/admin/api/invitations/${id}/rotate-code`, {
      method: "POST",
      headers: owner,
      body: {},
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.data.code, created.data.code);
    assert.equal((await request(h.base, "/api/me", { cookie })).status, 401);
    assert.equal((await request(h.base, "/api/auth/login", { method: "POST", body: { email: "test@example.com", code: created.data.code } })).status, 401);
    assert.equal((await request(h.base, "/api/auth/login", { method: "POST", body: { email: "test@example.com", code: rotated.data.code } })).status, 200);

    const login2 = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "test@example.com", code: rotated.data.code },
    });
    const cookie2 = cookieFrom(login2.response);
    await request(h.base, `/admin/api/invitations/${id}/revoke`, { method: "POST", headers: owner, body: {} });
    assert.equal((await request(h.base, "/api/me", { cookie: cookie2 })).status, 401);
  } finally {
    await h.close();
  }
});

test("fehlgeschlagene Gast-Logins werden pro IP und E-Mail begrenzt", async () => {
  const { verifier } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    let last;
    for (let i = 0; i < 11; i += 1) {
      last = await request(h.base, "/api/auth/login", {
        method: "POST",
        body: { email: "rate@example.com", code: "FALSCHERCODE" },
      });
    }
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get("retry-after")) > 0);
  } finally {
    await h.close();
  }
});

test("Admin-API ist ohne gültiges Cloudflare-Access-JWT gesperrt", async () => {
  const { verifier } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    assert.equal((await request(h.base, "/admin/api/me", { origin: null })).status, 403);
    const missing = await request(h.base, "/admin/api/overview", { headers: { "cf-access-jwt-assertion": "kein.jwt" } });
    assert.equal(missing.status, 403);
  } finally {
    await h.close();
  }
});

test("Admin-JWT wird kryptografisch geprüft: Signatur, Aussteller, Zielgruppe und Ablauf", async () => {
  const { pair, jwks } = createVerifier();
  const teamDomain = "https://test.cloudflareaccess.com";
  let now = Date.now();
  const verifier = new CfAccessVerifier({
    teamDomain,
    audience: "test-aud",
    now: () => now,
    fetchImpl: async (url) => {
      assert.equal(url, `${teamDomain}/cdn-cgi/access/certs`);
      return new Response(JSON.stringify(jwks), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const valid = adminToken({ pair, now });
  assert.equal((await verifier.verifyToken(valid)).ok, true);

  const [h, p, s] = valid.split(".");
  const tampered = `${h}.${p}.${s.slice(0, -2)}${s.endsWith("AA") ? "BB" : "AA"}`;
  assert.equal((await verifier.verifyToken(tampered)).ok, false);
  assert.equal((await verifier.verifyToken(adminToken({ pair, now, aud: "wrong" }))).reason, "audience");
  assert.equal((await verifier.verifyToken(adminToken({ pair, now, iss: "https://evil.cloudflareaccess.com" }))).reason, "issuer");
  assert.equal((await verifier.verifyToken(adminToken({ pair, now, exp: -120 }))).reason, "expired");
  const otherPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  assert.equal((await verifier.verifyToken(adminToken({ pair: otherPair, now }))).reason, "signature");
});

test("Owner kann Admins einrichten; Admin darf Gäste verwalten, aber keine Admins", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair, email: "owner@example.test" }) };
    const added = await request(h.base, "/admin/api/admins", {
      method: "POST",
      headers: owner,
      body: { email: "helper@example.com" },
    });
    assert.equal(added.status, 201);
    const helper = { "cf-access-jwt-assertion": adminToken({ pair, email: "helper@example.com" }) };
    const me = await request(h.base, "/admin/api/me", { headers: helper });
    assert.equal(me.status, 200);
    assert.equal(me.data.role, "admin");
    assert.equal((await request(h.base, "/admin/api/invitations", { method: "POST", headers: helper, body: { email: "guest@example.com" } })).status, 201);
    assert.equal((await request(h.base, "/admin/api/admins", { method: "POST", headers: helper, body: { email: "second@example.com" } })).status, 403);
    assert.equal((await request(h.base, "/admin/api/overview", { headers: { "cf-access-jwt-assertion": adminToken({ pair, email: "stranger@example.com" }) } })).status, 403);
  } finally {
    await h.close();
  }
});

test("Origin-Prüfung schützt zustandsändernde Admin- und Gast-Requests", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const evil = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      origin: "https://evil.example",
      body: { email: "guest@example.com" },
    });
    assert.equal(evil.status, 403);
    const badType = await request(h.base, "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: { email: "x@example.com", code: "x" },
    });
    assert.equal(badType.status, 415);
  } finally {
    await h.close();
  }
});

test("CSV-Export ist nur mit Admin-JWT erreichbar und schützt Formeln", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    await request(h.base, "/admin/api/invitations", { method: "POST", headers: owner, body: { email: "csv@example.com", name: "=SUM(A1)" } });
    assert.equal((await request(h.base, "/admin/api/export.csv", { origin: null })).status, 403);
    const response = await fetch(`${h.base}/admin/api/export.csv`, { headers: owner });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/csv/);
    assert.match(await response.text(), /'=SUM\(A1\)/);
  } finally {
    await h.close();
  }
});
