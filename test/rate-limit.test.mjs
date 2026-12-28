import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { openSqliteD1 } from "../src/sqlite-d1.mjs";
import { rateLimitHit, RateLimitUnavailableError } from "../src/d1-store.mjs";
import { handleApiRequest } from "../src/app.mjs";
import { adminToken, cookieFrom, createVerifier, makeHarness, request, TEST_CODE_PEPPER, TEST_ORIGIN, TEST_SESSION_SECRET } from "./helpers.mjs";

function countStatements(db) {
  const counts = { statements: 0, writes: 0, reads: 0 };
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
    return {
      bind: (...params) => {
        const bound = statement.bind(...params);
        const track = (fn, isRead) => async () => {
          counts.statements++;
          if (isRead) counts.reads++;
          else counts.writes++;
          return fn();
        };
        return {
          first: track(() => bound.first(), false),
          all: track(() => bound.all(), true),
          run: track(() => bound.run(), false),
        };
      },
    };
  };
  return counts;
}

test("rateLimitHit bleibt unter 20 parallelen Treffern atomar (max 5 erlaubt, 1 UPSERT pro Treffer)", async () => {
  const db = openSqliteD1(":memory:");
  const counts = countStatements(db);
  try {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => rateLimitHit(db, "concurrent", 5, 60_000, 1_000)),
    );
    assert.equal(results.filter((r) => r.allowed).length, 5);
    const row = db.sqlite.prepare("SELECT attempts, reset_at FROM rate_limits WHERE bucket = ?").get("concurrent");
    assert.equal(Number(row.attempts), 20);
    assert.equal(row.reset_at, new Date(1_000 + 60_000).toISOString());
    // Jeder Treffer ist genau ein Statement; .first() auf UPSERT RETURNING ist write+return.
    assert.equal(counts.statements, 20);
    assert.equal(counts.writes, 20);
    assert.equal(counts.reads, 0);
    const blocked = results.find((r) => !r.allowed);
    assert.ok(blocked.retryAfter > 0);
  } finally {
    db.close();
  }
});

test("rateLimitHit fail-closed bei null/ungültigen DB-Antworten", async () => {
  const nowMs = 1_000;
  const validReset = new Date(nowMs + 60_000).toISOString();
  const badRows = [
    null,
    undefined,
    {},
    { attempts: 1 },
    { attempts: 1, reset_at: "keine-datum" },
    { attempts: 1, reset_at: new Date(nowMs - 1_000).toISOString() },
    { attempts: "1", reset_at: validReset },
    { attempts: 1.5, reset_at: validReset },
    { attempts: 0, reset_at: validReset },
    { attempts: -1, reset_at: validReset },
    { attempts: Number.NaN, reset_at: validReset },
    { attempts: Number.MAX_SAFE_INTEGER + 1, reset_at: validReset },
  ];
  for (const row of badRows) {
    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => row,
        }),
      }),
    };
    await assert.rejects(
      rateLimitHit(db, "broken", 5, 60_000, nowMs),
      (error) => error instanceof RateLimitUnavailableError,
      `row=${JSON.stringify(row)}`,
    );
  }
  const throwingDb = {
    prepare: () => ({
      bind: () => ({
        first: async () => {
          throw new Error("D1 unavailable");
        },
      }),
    }),
  };
  await assert.rejects(
    rateLimitHit(throwingDb, "broken", 5, 60_000, nowMs),
    (error) => error instanceof RateLimitUnavailableError,
  );
});

test("API: rateLimitHit-Ausfall liefert 503 und versendet kein OTP / keine Session", async () => {
  const realDb = openSqliteD1(":memory:");
  const failingDb = {
    prepare(sql) {
      if (/INTO\s+rate_limits/i.test(sql)) {
        return { bind: () => ({ first: async () => null }) };
      }
      return realDb.prepare(sql);
    },
    batch: (statements) => realDb.batch(statements),
  };
  const sentEmails = [];
  const env = {
    DB: failingDb,
    SESSION_SECRET: TEST_SESSION_SECRET,
    CODE_PEPPER: TEST_CODE_PEPPER,
    ADMIN_EMAIL: "owner@example.test",
    APP_ORIGIN: TEST_ORIGIN,
    COOKIE_SECURE: "false",
    TRUST_PROXY: "false",
    sendMail: async (mail) => {
      sentEmails.push(mail);
    },
  };
  try {
    const requestCode = await handleApiRequest(
      new Request(`${TEST_ORIGIN}/api/auth/request-code`, {
        method: "POST",
        headers: { origin: TEST_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: "failclosed@example.com" }),
      }),
      env,
    );
    assert.equal(requestCode.status, 503);
    assert.match((await requestCode.json()).error, /nicht verfügbar/);
    assert.equal(sentEmails.length, 0);

    const login = await handleApiRequest(
      new Request(`${TEST_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { origin: TEST_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: "failclosed@example.com", code: "123456" }),
      }),
      env,
    );
    assert.equal(login.status, 503);
    assert.equal(login.headers.get("set-cookie"), null);
    assert.equal(realDb.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
    assert.equal(realDb.sqlite.prepare("SELECT COUNT(*) AS n FROM login_codes").get().n, 0);
  } finally {
    realDb.close();
  }
});

test("rateLimitHit setzt das Fenster an der Grenze genau einmal zurück", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const first = await Promise.all(
      Array.from({ length: 8 }, () => rateLimitHit(db, "reset", 5, 60_000, 1_000)),
    );
    assert.equal(first.filter((r) => r.allowed).length, 5);
    // Exakt am reset_at (1_000 + 60_000) beginnt ein neues Fenster.
    const second = await Promise.all(
      Array.from({ length: 8 }, () => rateLimitHit(db, "reset", 5, 60_000, 61_000)),
    );
    assert.equal(second.filter((r) => r.allowed).length, 5);
    const row = db.sqlite.prepare("SELECT attempts, reset_at FROM rate_limits WHERE bucket = ?").get("reset");
    assert.equal(Number(row.attempts), 8);
    assert.equal(row.reset_at, new Date(61_000 + 60_000).toISOString());
  } finally {
    db.close();
  }
});

test("API: parallele Code-Anfragen für dieselbe E-Mail erlauben höchstens 5 und liefern Retry-After", async () => {
  const h = await makeHarness();
  try {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(h.base, "/api/auth/request-code", { method: "POST", body: { email: "burst@example.com" } }),
      ),
    );
    assert.equal(responses.filter((r) => r.status === 200).length, 5);
    const limited = responses.filter((r) => r.status === 429);
    assert.equal(limited.length, 3);
    for (const r of limited) assert.ok(Number(r.headers.get("retry-after")) >= 1);
    assert.equal(h.sentEmails.length, 5);
  } finally {
    await h.close();
  }
});

test("API: verteiltes Login-Ausprobieren über viele IPs wird pro E-Mail begrenzt", async () => {
  const { verifier } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier, trustProxy: true });
  try {
    const statuses = [];
    for (let i = 0; i < 21; i += 1) {
      const res = await request(h.base, "/api/auth/login", {
        method: "POST",
        headers: { "cf-connecting-ip": `203.0.113.${i + 1}` },
        body: { email: "distributed@example.com", code: "FALSCHERCODE" },
      });
      statuses.push(res.status);
    }
    assert.equal(statuses.filter((s) => s === 401).length, 20);
    assert.equal(statuses[20], 429);
  } finally {
    await h.close();
  }
});

test("API: OTP ist auch bei paralleler Verwendung nur einmal gültig", async () => {
  const h = await makeHarness();
  try {
    const reqCode = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "once@example.com" },
    });
    assert.equal(reqCode.status, 200);
    const code = h.sentEmails[0].code;
    const logins = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(h.base, "/api/auth/login", { method: "POST", body: { email: "once@example.com", code } }),
      ),
    );
    assert.equal(logins.filter((r) => r.status === 200).length, 1);
    assert.equal(logins.filter((r) => r.status === 401).length, 9);
  } finally {
    await h.close();
  }
});

test("API: parallele Code-Anfragen hinterlassen nur einen aktiven OTP-Code", async () => {
  const h = await makeHarness();
  try {
    const [a, b] = await Promise.all([
      request(h.base, "/api/auth/request-code", { method: "POST", body: { email: "race@example.com" } }),
      request(h.base, "/api/auth/request-code", { method: "POST", body: { email: "race@example.com" } }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(h.sentEmails.length, 2);
    const db = new DatabaseSync(join(h.dir, "seeten.sqlite"));
    const active = db
      .prepare("SELECT COUNT(*) AS n FROM login_codes WHERE email = ? AND consumed_at IS NULL")
      .get("race@example.com").n;
    db.close();
    assert.equal(Number(active), 1);

    const codes = [...new Set(h.sentEmails.map((m) => m.code))];
    let successes = 0;
    for (const code of codes) {
      const res = await request(h.base, "/api/auth/login", {
        method: "POST",
        body: { email: "race@example.com", code },
      });
      if (res.status === 200) {
        assert.match(cookieFrom(res.response), /^seeten_session=/);
        successes++;
      }
    }
    assert.equal(successes, 1);
  } finally {
    await h.close();
  }
});

test("API: parallele Einladungserstellung für dieselbe E-Mail erzeugt genau eine Einladung und Registration", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(h.base, "/admin/api/invitations", {
          method: "POST",
          headers: owner,
          body: { email: "dup@example.com", name: `Versuch ${i}` },
        }),
      ),
    );
    assert.equal(responses.filter((r) => r.status === 201).length, 1);
    assert.equal(responses.filter((r) => r.status === 409).length, 4);
    const list = await request(h.base, "/admin/api/invitations", { headers: owner });
    assert.equal(list.data.invitations.filter((i) => i.email === "dup@example.com").length, 1);
    const db = new DatabaseSync(join(h.dir, "seeten.sqlite"));
    const regs = db.prepare("SELECT COUNT(*) AS n FROM registrations").get().n;
    db.close();
    assert.equal(Number(regs), 1);
  } finally {
    await h.close();
  }
});
