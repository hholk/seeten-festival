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

test("C1: /api/public bündelt Landing-Daten in einer Anfrage (kalt 5, warm 1 DB-Query)", async () => {
  const h = await makeHarness();
  try {
    const stats = instrument(h.server.appDb);
    const cold = await request(h.base, "/api/public", { origin: null });
    assert.equal(cold.status, 200);
    const coldQueries = stats.queries;
    assert.ok(coldQueries <= 5, `kalt zu viele Queries: ${coldQueries}`);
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

test("C1-Fix: monotone Trigger-Revision bei gleicher/backdatieter Zeit und Zeilenlöschung", async () => {
  const { setSetting, getEvent, getPublicRevision } = await import("../src/d1-store.mjs");
  const h = await makeHarness();
  try {
    const db = h.server.appDb;
    const initial = await request(h.base, "/api/public", { origin: null });
    assert.equal(initial.status, 200);
    const event0 = await getEvent(db);
    const fixedTime = Date.parse("2026-12-28T10:00:00.000Z");
    const rev0 = await getPublicRevision(db);
    await setSetting(db, "event", { ...event0, publicNote: "first" }, fixedTime);
    const rev1 = await getPublicRevision(db);
    assert.equal(Number(rev1), Number(rev0) + 1, "Mutation muss Revision atomar erhöhen");
    const first = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": initial.headers.get("etag") } });
    assert.equal(first.status, 200);
    assert.equal(first.data.event.publicNote, "first");

    // Exakt gleiche Millisekunde, anderer Inhalt → neuer ETag, kein 304.
    const event1 = await getEvent(db);
    await setSetting(db, "event", { ...event1, publicNote: "second" }, fixedTime);
    assert.equal(Number(await getPublicRevision(db)), Number(rev1) + 1);
    const second = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": first.headers.get("etag") } });
    assert.equal(second.status, 200);
    assert.equal(second.data.event.publicNote, "second");
    assert.notEqual(second.headers.get("etag"), first.headers.get("etag"));

    // Backdatierte Uhrzeit darf den Validator nicht einfrieren.
    const event2 = await getEvent(db);
    await setSetting(db, "event", { ...event2, publicNote: "third" }, fixedTime - 86_400_000);
    const third = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": second.headers.get("etag") } });
    assert.equal(third.status, 200);
    assert.equal(third.data.event.publicNote, "third");

    // Löschen einer nicht-maximalen Content-Zeile erhöht die Revision ebenfalls.
    db.sqlite
      .prepare("INSERT INTO content_blocks (content_key, value_html, updated_by, updated_at) VALUES ('landing_camp', '<p>A</p>', 'x', '2026-01-01')")
      .run();
    db.sqlite
      .prepare("INSERT INTO content_blocks (content_key, value_html, updated_by, updated_at) VALUES ('landing_hero', '<p>B</p>', 'x', '2026-01-02')")
      .run();
    const beforeDelete = await request(h.base, "/api/public", { origin: null });
    db.sqlite.prepare("DELETE FROM content_blocks WHERE content_key = 'landing_camp'").run();
    const afterDelete = await request(h.base, "/api/public", {
      origin: null,
      headers: { "if-none-match": beforeDelete.headers.get("etag") },
    });
    assert.equal(afterDelete.status, 200);
    assert.notEqual(afterDelete.headers.get("etag"), beforeDelete.headers.get("etag"));

    // Unbeteiligte Settings ändern die Public-Revision nicht.
    const revBeforeUnrelated = await getPublicRevision(db);
    await setSetting(db, "unrelated_debug_key", { x: 1 }, fixedTime);
    assert.equal(await getPublicRevision(db), revBeforeUnrelated);

    // O(1)-Singleton-Lesezugriff über Primärschlüssel.
    const plan = db.sqlite.prepare("EXPLAIN QUERY PLAN SELECT revision FROM public_revision WHERE id = 1").all().map((r) => r.detail).join(" | ");
    assert.match(plan, /public_revision/);
    assert.match(plan, /INTEGER PRIMARY KEY|rowid/);
  } finally {
    await h.close();
  }
});

test("C1-Fix: parallele Änderung während Response führt zu konsistentem Retry oder 503 ohne falschen ETag", async () => {
  const { setSetting, getEvent } = await import("../src/d1-store.mjs");
  const h = await makeHarness();
  try {
    const db = h.server.appDb;
    const initial = await request(h.base, "/api/public", { origin: null });
    const event0 = await getEvent(db);
    const originalPrepare = db.prepare.bind(db);
    let mutations = 0;
    let mutateOnRead = 0;
    db.prepare = (sql) => {
      const stmt = originalPrepare(sql);
      if (!sql.includes("FROM content_blocks")) return stmt;
      const afterRead = async (result) => {
        if (mutateOnRead !== 0) {
          if (mutateOnRead > 0) mutateOnRead -= 1;
          mutations += 1;
          await setSetting(db, "event", { ...event0, publicNote: `race-${mutations}` }, Date.now());
        }
        return result;
      };
      return {
        bind: (...params) => {
          const bound = stmt.bind(...params);
          return {
            first: async () => afterRead(await bound.first()),
            run: () => bound.run(),
            all: async () => afterRead(await bound.all()),
          };
        },
        first: async () => afterRead(await stmt.first()),
        run: () => stmt.run(),
        all: async () => afterRead(await stmt.all()),
      };
    };

    // Einmalige parallele Änderung während des Ladens → bounded Retry, konsistenter 200 + ETag.
    mutateOnRead = 1;
    const raced = await request(h.base, "/api/public", { origin: null });
    assert.equal(raced.status, 200);
    assert.equal(raced.data.event.publicNote, "race-1");
    assert.notEqual(raced.headers.get("etag"), initial.headers.get("etag"));
    const confirm = await request(h.base, "/api/public", {
      origin: null,
      headers: { "if-none-match": raced.headers.get("etag") },
    });
    assert.equal(confirm.status, 304);

    // Dauerhafte Änderung während jeder Lesung → 503 no-store, kein ETag.
    mutateOnRead = -1;
    const unstable = await request(h.base, "/api/public", { origin: null });
    assert.equal(unstable.status, 503);
    assert.match(unstable.headers.get("cache-control"), /no-store/);
    assert.equal(unstable.headers.get("etag"), null);
  } finally {
    await h.close();
  }
});

test("D-Guard: fehlende/ungültige public_revision liefert 503 no-store ohne ETag", async () => {
  const h = await makeHarness();
  try {
    const ok = await request(h.base, "/api/public", { origin: null });
    assert.equal(ok.status, 200);
    const db = h.server.appDb;

    // Fehlende Row
    db.sqlite.prepare("DELETE FROM public_revision").run();
    const missing = await request(h.base, "/api/public", { origin: null, headers: { "if-none-match": ok.headers.get("etag") } });
    assert.equal(missing.status, 503);
    assert.match(missing.headers.get("cache-control"), /no-store/);
    assert.equal(missing.headers.get("etag"), null);

    // Unplausible Revision (negativ / Text)
    db.sqlite.prepare("INSERT INTO public_revision (id, revision) VALUES (1, -5)").run();
    const negative = await request(h.base, "/api/public", { origin: null });
    assert.equal(negative.status, 503);
    assert.equal(negative.headers.get("etag"), null);
    db.sqlite.prepare("UPDATE public_revision SET revision = 'kaputt' WHERE id = 1").run();
    const garbage = await request(h.base, "/api/event", { origin: null });
    assert.equal(garbage.status, 503);
    assert.match(garbage.headers.get("cache-control"), /no-store/);
    assert.equal(garbage.headers.get("etag"), null);

    // Wiederherstellen und content_key-Umbenennung muss Revision erhöhen.
    db.sqlite.prepare("UPDATE public_revision SET revision = 5 WHERE id = 1").run();
    const before = await request(h.base, "/api/public", { origin: null });
    assert.equal(before.status, 200);
    db.sqlite
      .prepare("INSERT INTO content_blocks (content_key, value_html, updated_by, updated_at) VALUES ('landing_camp', '<p>A</p>', 'x', '2026-01-01')")
      .run();
    const afterInsert = await request(h.base, "/api/public", { origin: null });
    db.sqlite.prepare("UPDATE content_blocks SET content_key = 'landing_hero' WHERE content_key = 'landing_camp'").run();
    const afterRename = await request(h.base, "/api/public", {
      origin: null,
      headers: { "if-none-match": afterInsert.headers.get("etag") },
    });
    assert.equal(afterRename.status, 200);
    assert.notEqual(afterRename.headers.get("etag"), afterInsert.headers.get("etag"));
    assert.ok({ before, afterInsert, afterRename });
  } finally {
    await h.close();
  }
});
