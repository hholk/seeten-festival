import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteD1, loadMigrationFiles } from "../src/sqlite-d1.mjs";
import { runMaintenance, listTodos, getStats, listNewsletterRecipients, createTodo } from "../src/d1-store.mjs";
import { adminToken, createVerifier, makeHarness, request } from "./helpers.mjs";

function instrument(db) {
  const stats = { queries: 0, maxParams: 0, sqls: [] };
  const original = db.prepare.bind(db);
  const wrap = (bound, sql, params) => {
    const track = (fn) => async () => {
      stats.queries += 1;
      stats.maxParams = Math.max(stats.maxParams, params.length);
      stats.sqls.push(sql);
      return fn();
    };
    return {
      sql,
      params,
      first: track(() => bound.first()),
      all: track(() => bound.all()),
      run: track(() => bound.run()),
    };
  };
  db.prepare = (sql) => {
    const stmt = original(sql);
    return {
      sql,
      params: [],
      bind: (...params) => wrap(stmt.bind(...params), sql, params),
      first: () => wrap(stmt, sql, []).first(),
      all: () => wrap(stmt, sql, []).all(),
      run: () => wrap(stmt, sql, []).run(),
    };
  };
  return stats;
}

test("C1: /api/public liefert ETag, 304 bei unverändert, 200 bei Änderung – privat bleibt no-store", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const cold = await request(h.base, "/api/public", { origin: null });
    assert.equal(cold.status, 200);
    assert.match(cold.headers.get("cache-control"), /public/);
    const etag = cold.headers.get("etag");
    assert.ok(etag && etag.startsWith('"'));
    assert.match(cold.data.event.dates, /30\. Juli.*1\. August 2027/);
    assert.equal("privateInfo" in cold.data.event, false);
    assert.equal("contactEmail" in cold.data.event, false);

    const warm = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": etag } });
    assert.equal(warm.status, 304);
    assert.equal(warm.headers.get("etag"), etag);
    assert.equal(warm.data, "");

    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const changed = await request(h.base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: { publicNote: "Geändert für Cache-Test" },
    });
    assert.equal(changed.status, 200);
    const stale = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": etag } });
    assert.equal(stale.status, 200);
    assert.notEqual(stale.headers.get("etag"), etag);
    assert.equal(stale.data.event.publicNote, "Geändert für Cache-Test");

    const content = await request(h.base, "/api/content", { origin: null });
    assert.equal(content.status, 200);
    assert.ok(content.headers.get("etag"));
    const content304 = await request(h.base, "/api/content", {
      origin: null,
      headers: { "if-none-match": content.headers.get("etag") },
    });
    assert.equal(content304.status, 304);

    // Private/auth-Endpunkte: strikt no-store, kein ETag, keine Shared-Cache-Freigabe.
    const meAnon = await request(h.base, "/api/me", { origin: null });
    assert.equal(meAnon.status, 401);
    assert.match(meAnon.headers.get("cache-control"), /no-store/);
    assert.equal(meAnon.headers.get("etag"), null);
    const adminMe = await request(h.base, "/admin/api/me", { headers: owner });
    assert.equal(adminMe.status, 200);
    assert.match(adminMe.headers.get("cache-control"), /no-store/);
  } finally {
    await h.close();
  }
});

test("C1: /api/public bündelt Landing-Daten in einer Anfrage (kalt 4, warm 1 DB-Query)", async () => {
  const h = await makeHarness();
  try {
    const stats = instrument(h.server.appDb);
    const cold = await request(h.base, "/api/public", { origin: null });
    assert.equal(cold.status, 200);
    const coldQueries = stats.queries;
    assert.ok(coldQueries <= 4, `kalt zu viele Queries: ${coldQueries}`);
    stats.queries = 0;
    const warm = await request(h.base, "/api/public", {
      origin: null,
      headers: { "if-none-match": cold.headers.get("etag") },
    });
    assert.equal(warm.status, 304);
    assert.equal(stats.queries, 1, "304 braucht nur die Revisionsabfrage");
  } finally {
    await h.close();
  }
});

test("C2: bounded TTL-Cleanup löscht nur abgelaufene Daten, nutzt Indexe und ist wiederholbar", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
    const expired = new Date(nowMs - 60_000).toISOString();
    const future = new Date(nowMs + 60_000).toISOString();
    db.sqlite.exec("PRAGMA foreign_keys = OFF");
    for (let i = 0; i < 60; i += 1) {
      db.sqlite
        .prepare("INSERT INTO sessions (token_hash, invitation_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
        .run(`old-${i}`, "inv", expired, expired, expired);
    }
    for (let i = 0; i < 5; i += 1) {
      db.sqlite
        .prepare("INSERT INTO sessions (token_hash, invitation_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
        .run(`valid-${i}`, "inv", future, expired, expired);
    }
    for (let i = 0; i < 30; i += 1) {
      db.sqlite
        .prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
        .run(`code-old-${i}`, `old${i}@example.com`, "h", expired, expired);
    }
    for (let i = 0; i < 10; i += 1) {
      db.sqlite
        .prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
        .run(`code-valid-${i}`, `v${i}@example.com`, "h", future, expired);
    }
    for (let i = 0; i < 30; i += 1) {
      db.sqlite
        .prepare("INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?)")
        .run(`rl-old-${i}`, expired);
    }
    for (let i = 0; i < 5; i += 1) {
      db.sqlite
        .prepare("INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?)")
        .run(`rl-valid-${i}`, future);
    }

    const first = await runMaintenance(db, nowMs, { sessions: 25, loginCodes: 25, rateLimits: 25 });
    assert.deepEqual(first, { sessions: 25, loginCodes: 25, rateLimits: 25 });
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash LIKE 'old-%'").get().n), 35);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash LIKE 'valid-%'").get().n), 5);

    for (let i = 0; i < 5; i += 1) await runMaintenance(db, nowMs, { sessions: 25, loginCodes: 25, rateLimits: 25 });
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash LIKE 'old-%'").get().n), 0);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash LIKE 'valid-%'").get().n), 5);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE id LIKE 'code-old-%'").get().n), 0);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE id LIKE 'code-valid-%'").get().n), 10);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket LIKE 'rl-old-%'").get().n), 0);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket LIKE 'rl-valid-%'").get().n), 5);

    for (const [sql, index] of [
      ["EXPLAIN QUERY PLAN SELECT token_hash FROM sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?", "idx_sessions_expires"],
      ["EXPLAIN QUERY PLAN SELECT id FROM login_codes WHERE expires_at <= ? ORDER BY expires_at LIMIT ?", "idx_login_codes_expires"],
      ["EXPLAIN QUERY PLAN SELECT bucket FROM rate_limits WHERE reset_at <= ? ORDER BY reset_at LIMIT ?", "idx_rate_limits_reset"],
    ]) {
      const details = db.sqlite.prepare(sql).all("2026-06-01", 25).map((r) => r.detail).join(" | ");
      assert.match(details, new RegExp(index));
    }
  } finally {
    db.close();
  }
});

test("C2: Cleanup über Auth-Endpunkt ist begrenzt und macht Auth nicht unsicher", async () => {
  let current = 4_000_000_000_000;
  const h = await makeHarness({ now: () => current });
  try {
    const db = h.server.appDb;
    const expired = new Date(current - 10_000).toISOString();
    for (let i = 0; i < 30; i += 1) {
      db.sqlite
        .prepare("INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?)")
        .run(`cleanup-old-${i}`, expired);
    }
    const res = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "cleanup@example.com", code: "123456" },
    });
    assert.equal(res.status, 401);
    const removed = Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket LIKE 'cleanup-old-%'").get().n);
    assert.ok(removed < 30, "Cleanup muss begrenzt gelaufen sein");
    assert.ok(30 - removed <= 25, "Budget max. 25 pro Lauf");
  } finally {
    await h.close();
  }
});

test("C3: Migration legt bei null Listen eine Default-Liste an und hängt Orphans verlustfrei um", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seeten-c-migration-"));
  const dbPath = join(dir, "legacy.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON");
    raw.exec("CREATE TABLE local_migrations (name TEXT PRIMARY KEY)");
    for (const migration of loadMigrationFiles().filter((m) => /^000[1-6]_/.test(m.name))) {
      raw.exec(readFileSync(migration.path, "utf8"));
      raw.prepare("INSERT INTO local_migrations (name) VALUES (?)").run(migration.name);
    }
    // Altfehler: alle Listen bereits gelöscht, Todo zeigt auf verwaiste Liste.
    raw.exec("DELETE FROM todo_lists");
    raw.prepare(
      "INSERT INTO todos (id, title, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("orphan-1", "Erhalten", "ghost-list", "owner@example.test", "2026-01-01", "2026-01-01");
    raw.close();

    const migrated = openSqliteD1(dbPath);
    const lists = migrated.sqlite.prepare("SELECT id, title FROM todo_lists").all();
    assert.deepEqual(lists.map((l) => l.id), ["open"]);
    const todo = migrated.sqlite.prepare("SELECT title, status FROM todos WHERE id = 'orphan-1'").get();
    assert.equal(todo.title, "Erhalten");
    assert.equal(todo.status, "open");

    // Direktes DELETE einer nichtleeren Liste ist verboten; API-Pfad verschiebt zuerst.
    assert.throws(() => migrated.sqlite.exec("DELETE FROM todo_lists WHERE id = 'open'"), /todo_list_not_empty|last_todo_list/);
    migrated.sqlite
      .prepare("INSERT INTO todo_lists (id, title, position, created_at, updated_at) VALUES ('extra', 'Extra', 1, '2026-01-01', '2026-01-01')")
      .run();
    migrated.sqlite.exec("DELETE FROM todo_lists WHERE id = 'extra'"); // leer ist löschbar
    migrated.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C4: Statement-Budget bleibt bei 100/1000 Gästen und Todos konstant bzw. D1-parametergrenzenkonform", async () => {
  for (const n of [100, 1000]) {
    const db = openSqliteD1(":memory:");
    try {
      const insertTodo = db.sqlite.prepare(
        "INSERT INTO todos (id, title, status, position, created_by, created_at, updated_at) VALUES (?, ?, 'open', ?, 'a@example.test', ?, ?)",
      );
      for (let i = 0; i < n; i += 1) {
        const iso = new Date(1_700_000_000_000 + i).toISOString();
        insertTodo.run(`t-${i}`, `Karte ${i}`, i, iso, iso);
      }
      const stats = instrument(db);
      await listTodos(db);
      assert.equal(stats.queries, 1 + Math.ceil(n / 80), `listTodos(${n})`);
      assert.ok(stats.maxParams <= 80, `D1-Parametergrenze (<=100) bei ${stats.maxParams}`);

      const insertInv = db.sqlite.prepare(
        "INSERT INTO invitations (id, email, name, code_issued_at, created_by, created_at, updated_at) VALUES (?, ?, '', '2026-01-01', 'x', '2026-01-01', '2026-01-01')",
      );
      const insertReg = db.sqlite.prepare(
        "INSERT INTO registrations (id, invitation_id, display_name, created_at, updated_at) VALUES (?, ?, '', '2026-01-01', '2026-01-01')",
      );
      for (let i = 0; i < n; i += 1) {
        insertInv.run(`inv-${i}`, `g${i}@example.com`);
        insertReg.run(`reg-${i}`, `inv-${i}`);
      }
      stats.queries = 0;
      stats.maxParams = 0;
      await getStats(db);
      assert.equal(stats.queries, 2, `getStats(${n}) bleibt konstant`);
      stats.queries = 0;
      const recipients = await listNewsletterRecipients(db);
      assert.equal(recipients.length, n);
      assert.equal(stats.queries, 1, `listNewsletterRecipients(${n})`);
    } finally {
      db.close();
    }
  }
});

test("C4: Newsletter-Snapshot bleibt in D1-Parametergrenzen (Chunks à 20)", async () => {
  const { openSqliteD1: open } = await import("../src/sqlite-d1.mjs");
  const { createNewsletterCampaign, claimNewsletterRecipients } = await import("../src/d1-store.mjs");
  const db = open(":memory:");
  try {
    const stats = instrument(db);
    const recipients = Array.from({ length: 45 }, (_, i) => ({ invitation_id: `r-${i}` }));
    const res = await createNewsletterCampaign(
      db,
      {
        id: "camp-45",
        actor: "owner@example.test",
        subject: "S",
        text: "T",
        html: "",
        eventName: "E",
        audience: "all",
        recipients,
      },
      1000,
    );
    assert.equal(res.ok, true);
    assert.ok(stats.maxParams <= 60, `Chunk-Parameter ${stats.maxParams}`);
    const claimStats = stats.queries;
    await claimNewsletterRecipients(db, "camp-45", 40, "claim-1", 2000);
    assert.ok(stats.queries - claimStats <= 6, "Claim bleibt bounded");
  } finally {
    db.close();
  }
});
