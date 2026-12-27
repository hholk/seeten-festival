import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { adminToken, cookieFrom, createVerifier, makeHarness, request, TEST_ORIGIN } from "./helpers.mjs";
import { createApp } from "../server.mjs";
import { CfAccessVerifier } from "../src/cf-access-web.mjs";

test("öffentliche Eventdaten enthalten Termin, Ort, keine Preise und keine privaten Felder", async () => {
  const h = await makeHarness();
  try {
    const { status, data } = await request(h.base, "/api/event", { origin: null });
    assert.equal(status, 200);
    assert.equal(data.event.name, "Seeten-Festival");
    assert.match(data.event.dates, /30\. Juli.*1\. August 2027/);
    assert.match(data.event.location, /Remseder Straße 21/);
    assert.match(data.event.locationDetail, /Linker Teil der Halle \(nördlich\).*Party-Location/);
    assert.match(data.event.description, /linke, nördliche Hallenteil ist unsere wetterfeste Party-Location/);
    assert.match(data.event.publicNote, /private Feier/);
    assert.equal("price" in data.event, false);
    assert.equal("privateInfo" in data.event, false);
    assert.equal("contactEmail" in data.event, false);
  } finally {
    await h.close();
  }
});

test("Gast fordert 6-stelligen Code per E-Mail an, meldet sich an und speichert Schlaf- & Essenswünsche", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const reqCode = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "Freund@Example.com" },
    });
    assert.equal(reqCode.status, 200);
    assert.equal(h.sentEmails.length, 1);
    assert.equal(h.sentEmails[0].to, "freund@example.com");
    assert.match(h.sentEmails[0].code, /^[0-9]{6}$/);

    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "freund@example.com", code: h.sentEmails[0].code },
    });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login.response);
    assert.match(cookie, /^seeten_session=/);

    // OTP is single-use
    const reuse = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "freund@example.com", code: h.sentEmails[0].code },
    });
    assert.equal(reuse.status, 401);

    const saved = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Max Mustermann",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        camping: "halle",
        foodPreference: "vegetarisch",
        foodNotes: "laktosefrei",
        arrival: "Donnerstag",
        departure: "Sonntag",
        notes: "Bringe Nudelsalat mit",
        privacyAccepted: true,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.registration.camping, "halle");
    assert.equal(saved.data.registration.food_preference, "vegetarisch");
    assert.equal(saved.data.registration.food_notes, "laktosefrei");
    assert.equal(saved.data.registration.guests_count, 3);
    assert.equal(saved.data.registration.children, 1);

    const overview = await request(h.base, "/admin/api/overview", {
      headers: { "cf-access-jwt-assertion": adminToken({ pair }) },
    });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.stats.accepted, 1);
    assert.equal(overview.data.stats.acceptedPeople, 3);
    assert.equal(overview.data.stats.acceptedChildren, 1);
    assert.equal(overview.data.stats.campingTypes.halle, 1);
    assert.equal(overview.data.stats.foodTypes.vegetarisch, 1);
    assert.equal(overview.data.stats.dietaryNotesCount, 1);
  } finally {
    await h.close();
  }
});

test("Gast kann sich mit Admin-Einladungscode anmelden und Daten bleiben nach Neustart erhalten", async () => {
  const { verifier, pair } = createVerifier();
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "seeten-persist-"));
  const dbPath = join(dir, "seeten.sqlite");
  try {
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
    assert.equal(created.status, 201);
    const login = await request(base, "/api/auth/login", {
      method: "POST",
      body: { email: "persist@example.com", code: created.data.code },
    });
    const cookie = cookieFrom(login.response);
    const saved = await request(base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Persist",
        attendance: "zugesagt",
        camping: "zelt",
        foodPreference: "vegan",
        arrival: "Freitag",
        departure: "Sonntag",
        notes: "Hallo",
        privacyAccepted: true,
      },
    });
    assert.equal(saved.status, 200);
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
    assert.equal(me.data.registration.food_preference, "vegan");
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
    assert.equal((await request(h.base, "/api/me", { cookie })).status, 401);
    assert.equal((await request(h.base, "/api/auth/login", { method: "POST", body: { email: "test@example.com", code: created.data.code } })).status, 401);
    const login2 = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "test@example.com", code: rotated.data.code },
    });
    assert.equal(login2.status, 200);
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

test("Cloudflare Access akzeptiert auch das CF_Authorization-Cookie", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const token = adminToken({ pair });
    const response = await request(h.base, "/admin/api/overview", { headers: { cookie: `CF_Authorization=${token}` } });
    assert.equal(response.status, 200);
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

test("Admin-JWT wird kryptografisch via Web Crypto geprüft", async () => {
  const { pair, jwks } = createVerifier();
  const teamDomain = "https://test.cloudflareaccess.com";
  const now = Date.now();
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

test("Origin-Prüfung und CSV-Export mit Formelschutz funktionieren", async () => {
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
    await request(h.base, "/admin/api/invitations", { method: "POST", headers: owner, body: { email: "csv@example.com", name: "=SUM(A1)" } });
    assert.equal((await request(h.base, "/admin/api/export.csv", { origin: null })).status, 403);
    const response = await fetch(`${h.base}/admin/api/export.csv`, { headers: owner });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/csv/);
    const csv = await response.text();
    assert.match(csv, /'=SUM\(A1\)/);
    assert.match(csv, /schlafen/);
    assert.match(csv, /essen/);
  } finally {
    await h.close();
  }
});
