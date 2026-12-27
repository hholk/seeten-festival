import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_PATH = resolve(fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url)));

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
  sqlite.exec(readFileSync(MIGRATION_PATH, "utf8"));
  return {
    sqlite,
    prepare(sql) {
      return new SqliteD1Statement(sqlite, sql);
    },
    close() {
      sqlite.close();
    },
  };
}
