import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = resolve(fileURLToPath(new URL("../migrations/", import.meta.url)));

export function loadMigrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort()
    .map((name) => ({ name, path: resolve(MIGRATIONS_DIR, name) }));
}

class SqliteD1Statement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new SqliteD1Statement(this.sqlite, this.sql, params);
  }

  async first() {
    const row = this.sqlite.prepare(this.sql).get(...this.params);
    return row ?? null;
  }

  async all() {
    const results = this.sqlite.prepare(this.sql).all(...this.params);
    return { results };
  }

  async run() {
    const info = this.sqlite.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(info.changes ?? 0) } };
  }
}

export function openSqliteD1(databasePath = ":memory:") {
  if (databasePath !== ":memory:") mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  const sqlite = new DatabaseSync(databasePath);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  // Like D1, apply every migration only once (ALTER TABLE is not repeatable).
  sqlite.exec("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)");
  for (const migration of loadMigrationFiles()) {
    if (sqlite.prepare("SELECT 1 FROM local_migrations WHERE name = ?").get(migration.name)) continue;
    sqlite.exec(readFileSync(migration.path, "utf8"));
    sqlite.prepare("INSERT INTO local_migrations (name) VALUES (?)").run(migration.name);
  }
  return {
    sqlite,
    prepare(sql) {
      return new SqliteD1Statement(sqlite, sql);
    },
    async batch(statements) {
      if (!statements.length) return [];
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          const info = sqlite.prepare(statement.sql).run(...statement.params);
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          // Transaction may already be rolled back.
        }
        throw error;
      }
    },
    close() {
      sqlite.close();
    },
  };
}
