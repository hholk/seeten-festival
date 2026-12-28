import { getPublicRevision } from "./store-runtime.mjs";
import { hmacHex } from "./web-security.mjs";
import { etagMatches, jsonResponse, securityHeaders } from "./http.mjs";

const PUBLIC_CACHE_HEADERS = { "Cache-Control": "public, max-age=0, must-revalidate" };

const PUBLIC_REPRESENTATION_VERSION = "v2";

async function publicEtag(secret, { variant, revision, mailReady = false }) {
  const material = `${PUBLIC_REPRESENTATION_VERSION}|${variant}|${revision}|${mailReady ? 1 : 0}`;
  return `"${await hmacHex(material, secret)}"`;
}

// Liest Daten und Revision konsistent: Revision vorher/nachher vergleichen;
// bei paralleler Änderung bounded neu laden. null = kein konsistenter Snapshot.
async function loadConsistentPublic(db, loadFn, startRevision = null, maxAttempts = 3) {
  let revision = startRevision === null ? await getPublicRevision(db) : startRevision;
  if (revision === null) return null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const data = await loadFn();
    const after = await getPublicRevision(db);
    if (after === null) return null;
    if (after === revision) return { revision, data };
    revision = after;
  }
  return null;
}

const PUBLIC_UNAVAILABLE = () =>
  jsonResponse(503, { error: "Öffentliche Daten werden gerade aktualisiert. Bitte erneut versuchen." });

async function publicJsonResponse(db, request, sessionSecret, { variant, mailReady = false, loadFn }) {
  let revision;
  try {
    revision = await getPublicRevision(db);
  } catch {
    revision = null;
  }
  if (revision === null) return PUBLIC_UNAVAILABLE();
  const precheckEtag = await publicEtag(sessionSecret, { variant, revision, mailReady });
  if (etagMatches(request, precheckEtag)) {
    return new Response(null, { status: 304, headers: securityHeaders({ ...PUBLIC_CACHE_HEADERS, ETag: precheckEtag }) });
  }
  let snapshot;
  try {
    snapshot = await loadConsistentPublic(db, loadFn, revision);
  } catch {
    snapshot = null;
  }
  if (!snapshot) {
    // Kein konsistenter Snapshot: niemals falschen Validator/Response liefern.
    return PUBLIC_UNAVAILABLE();
  }
  const etag = await publicEtag(sessionSecret, { variant, revision: snapshot.revision, mailReady });
  return jsonResponse(200, snapshot.data, { ...PUBLIC_CACHE_HEADERS, ETag: etag });
}


export async function respondWithPublicData(db, request, sessionSecret, options) {
  return publicJsonResponse(db, request, sessionSecret, options);
}
