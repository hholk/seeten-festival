import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, copyFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteD1 } from "../src/sqlite-d1.mjs";

test("F: realistische Alt-DB (Schema 0002) migriert verlustfrei auf 0010 inkl. Integrität und Restore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seeten-release-migration-"));
  const dbPath = join(dir, "legacy.sqlite");
  const backupPath = join(dir, "backup.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON");
    raw.exec("CREATE TABLE local_migrations (name TEXT PRIMARY KEY)");
    for (const name of ["0001_init.sql", "0002_admin_features.sql"]) {
      raw.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
      raw.prepare("INSERT INTO local_migrations (name) VALUES (?)").run(name);
    }
    const now = "2026-05-01T10:00:00.000Z";
    raw.prepare("INSERT INTO admins (id, email, role, active, created_at, created_by, updated_at) VALUES (?, ?, 'owner', 1, ?, 'system', ?)").run("adm-1", "owner@example.test", now, now);
    raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('event', ?, ?)").run(
      JSON.stringify({ name: "Seeten-Festival", dates: "Freitag, 30. Juli – Sonntag, 1. August 2027", publicNote: "Altbestand" }),
      now,
    );
    raw.prepare("INSERT INTO invitations (id, email, name, code_issued_at, created_by, created_at, updated_at, revoked_at) VALUES (?, ?, ?, ?, 'owner@example.test', ?, ?, ?)").run("inv-active", "gast@example.com", "Altgast", now, now, now, null);
    raw.prepare("INSERT INTO invitations (id, email, name, code_issued_at, created_by, created_at, updated_at, revoked_at) VALUES (?, ?, ?, ?, 'owner@example.test', ?, ?, ?)").run("inv-revoked", "weg@example.com", "Weg", now, now, now, now);
    raw.prepare("INSERT INTO registrations (id, invitation_id, display_name, attendance, camping, food_preference, food_notes, arrival, departure, guests_count, notes, privacy_accepted_at, created_at, updated_at) VALUES (?, ?, ?, 'zugesagt', 'halle', 'vegetarisch', 'keine Nüsse', 'Freitagabend', 'Sonntagmittag', 3, 'Altnotiz', ?, ?, ?)").run("reg-1", "inv-active", "Altgast", now, now, now);
    raw.prepare("INSERT INTO sessions (token_hash, invitation_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run("sess-hash", "inv-active", "2027-01-01T00:00:00.000Z", now, now);
    raw.prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)").run("code-1", "gast@example.com", "hash", "2027-01-01T00:00:00.000Z", now);
    raw.prepare("INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 2, ?)").run("bucket-1", "2027-01-01T00:00:00.000Z");
    raw.prepare("INSERT INTO audit_log (actor, action, target, created_at) VALUES (?, ?, ?, ?)").run("owner@example.test", "legacy_action", "inv-active", now);
    raw.prepare("INSERT INTO todos (id, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at) VALUES (?, ?, 'Max', '2027-07-20', 'open', 'Altbeschreibung', 'high', 'owner@example.test', ?, ?)").run("todo-old-1", "Alte Karte", "2026-04-01T10:00:00.000Z", now);
    raw.prepare("INSERT INTO todos (id, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at) VALUES (?, ?, '', NULL, 'done', '', 'low', 'owner@example.test', ?, ?)").run("todo-old-2", "Alte erledigte Karte", "2026-04-02T10:00:00.000Z", now);
    raw.close();

    const migrated = openSqliteD1(dbPath);
    assert.equal(Number(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM local_migrations").get().n), 14);
    assert.equal(migrated.sqlite.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(migrated.sqlite.prepare("PRAGMA foreign_key_check").all().length, 0);

    const reg = migrated.sqlite.prepare("SELECT * FROM registrations WHERE id = 'reg-1'").get();
    assert.equal(reg.display_name, "Altgast");
    assert.equal(Number(reg.guests_count), 3);
    assert.equal(Number(reg.adults), 3, "0003 muss adults aus guests_count übernehmen");
    assert.equal(Number(reg.children), 0);
    assert.equal(reg.camping, "halle");
    assert.equal(reg.food_preference, "vegetarisch");
    assert.equal(reg.arrival, "Freitagabend", "Alt-Freitext bleibt erhalten");
    assert.equal(reg.departure, "Sonntagmittag");
    assert.equal(reg.arrival_day, "", "kein stilles Raten aus Alt-Freitext");
    assert.equal(reg.arrival_slot, "");
    assert.equal(Number(reg.revision), 1);
    const inv = migrated.sqlite.prepare("SELECT * FROM invitations WHERE id = 'inv-active'").get();
    assert.equal(inv.email, "gast@example.com");
    assert.equal(inv.newsletter, "on", "0003 Default-Opt-in erhält Bestand");
    assert.equal(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1);
    assert.equal(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM login_codes").get().n, 1);
    assert.equal(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits").get().n, 1);
    assert.equal(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'legacy_action'").get().n, 1);
    const event = JSON.parse(migrated.sqlite.prepare("SELECT value FROM settings WHERE key = 'event'").get().value);
    assert.equal(event.publicNote, "Altbestand");
    const todo = migrated.sqlite.prepare("SELECT * FROM todos WHERE id = 'todo-old-1'").get();
    assert.equal(todo.title, "Alte Karte");
    assert.equal(todo.assignee, "Max");
    assert.equal(todo.priority, "high");
    assert.equal(todo.status, "open");
    assert.equal(Number(todo.revision), 1);
    assert.equal(migrated.sqlite.prepare("SELECT COUNT(*) AS n FROM todo_lists").get().n, 3);
    // Public-Revision-Trigger funktioniert auf migrierter DB.
    migrated.sqlite.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'event'").run(JSON.stringify({ ...event, publicNote: "Neu" }), now);
    assert.equal(Number(migrated.sqlite.prepare("SELECT revision FROM public_revision WHERE id = 1").get().revision), 1);
    migrated.close();

    // Synthetischer Restore: Backup vor Löschung, Daten weg, Backup zurück, Integrität erhalten.
    await copyFile(dbPath, backupPath);
    const mutated = openSqliteD1(dbPath);
    mutated.sqlite.prepare("DELETE FROM invitations WHERE id = 'inv-active'").run();
    assert.equal(mutated.sqlite.prepare("SELECT COUNT(*) AS n FROM registrations").get().n, 0, "FK ON DELETE CASCADE");
    assert.equal(mutated.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
    mutated.close();
    await copyFile(backupPath, dbPath);
    const restored = openSqliteD1(dbPath);
    assert.equal(restored.sqlite.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(restored.sqlite.prepare("SELECT COUNT(*) AS n FROM invitations").get().n, 2);
    assert.equal(restored.sqlite.prepare("SELECT COUNT(*) AS n FROM registrations").get().n, 1);
    assert.equal(restored.sqlite.prepare("SELECT COUNT(*) AS n FROM todos").get().n, 2);
    assert.equal(restored.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1);
    restored.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
