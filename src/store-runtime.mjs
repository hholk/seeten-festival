export function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

export async function runStatements(db, statements) {
  if (!statements.length) return [];
  if (typeof db.batch === "function") {
    return (await db.batch(statements)) || [];
  }
  const results = [];
  for (const statement of statements) results.push(await statement.run());
  return results;
}

export class RateLimitUnavailableError extends Error {
  constructor() {
    super("rate_limit_store_unavailable");
    this.name = "RateLimitUnavailableError";
  }
}

export async function rateLimitHit(db, bucket, limit, windowMs, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const nextReset = nowIso(nowMs + windowMs);
  // Ein einziges atomares UPSERT: parallele Requests können weder
  // denselben Zählerstand lesen noch das Fenster doppelt zurücksetzen.
  // first() führt das UPSERT aus und liefert die geschriebene Zeile zurück.
  let row;
  try {
    row = await db
      .prepare(
        `INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET
           attempts = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.attempts + 1 END,
           reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
         RETURNING attempts, reset_at`,
      )
      .bind(bucket, nextReset, now, now)
      .first();
  } catch {
    throw new RateLimitUnavailableError();
  }
  // Fail closed: eine fehlende oder unplausible Zeile darf niemals Zugriff erlauben.
  const attempts = row?.attempts;
  const resetAt = row?.reset_at;
  const resetAtMs = typeof resetAt === "string" ? new Date(resetAt).getTime() : NaN;
  const valid =
    row !== null &&
    typeof row === "object" &&
    Number.isSafeInteger(attempts) &&
    attempts >= 1 &&
    Number.isFinite(resetAtMs) &&
    resetAtMs > nowMs &&
    new Date(resetAtMs).toISOString() === resetAt;
  if (!valid) throw new RateLimitUnavailableError();
  const retryAfter = Math.max(0, Math.ceil((resetAtMs - nowMs) / 1000));
  return {
    allowed: attempts <= limit,
    remaining: Math.max(0, limit - attempts),
    retryAfter: attempts > limit ? Math.max(1, retryAfter) : retryAfter,
  };
}

export async function getPublicRevision(db) {
  const row = await db.prepare("SELECT revision FROM public_revision WHERE id = 1").first();
  if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0) return null;
  return String(row.revision);
}


// Bounded, indexgestützter TTL-Cleanup. Budget gilt pro Tabelle und Aufruf.
export const MAINTENANCE_BUDGET = { sessions: 25, loginCodes: 25, rateLimits: 25 };
export const MAINTENANCE_INTERVAL_MS = 60 * 1000;

export async function runMaintenance(db, nowMs = Date.now(), budget = MAINTENANCE_BUDGET) {
  const now = nowIso(nowMs);
  const deleted = {};
  const statements = [];
  // Jede Löschung ist per Index + LIMIT-Subquery begrenzt (kein globaler Scan).
  statements.push({
    name: "sessions",
    statement: db
      .prepare(
        `DELETE FROM sessions WHERE token_hash IN (
           SELECT token_hash FROM sessions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.sessions),
  });
  statements.push({
    name: "loginCodes",
    statement: db
      .prepare(
        `DELETE FROM login_codes WHERE id IN (
           SELECT id FROM login_codes WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.loginCodes),
  });
  statements.push({
    name: "rateLimits",
    statement: db
      .prepare(
        `DELETE FROM rate_limits WHERE bucket IN (
           SELECT bucket FROM rate_limits WHERE reset_at <= ? ORDER BY reset_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.rateLimits),
  });
  for (const entry of statements) {
    try {
      const result = await entry.statement.run();
      deleted[entry.name] = Number(result?.meta?.changes || 0);
    } catch {
      // Cleanup darf Auth/Requests nie beeinträchtigen.
      deleted[entry.name] = 0;
    }
  }
  return deleted;
}

