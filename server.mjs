import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { registerCloudflareShim } from "./src/cloudflare-workers-shim.mjs";
registerCloudflareShim();
const { handleApiRequest, MAX_BODY_BYTES, securityHeaders } = await import("./src/app.mjs");
const { handleMcpRoute, isMcpPath } = await import("./src/mcp.mjs");
const { createMemoryKv } = await import("./src/mcp-kv.mjs");
import { CfAccessVerifier } from "./src/cf-access-web.mjs";
import { openSqliteD1 } from "./src/sqlite-d1.mjs";
import { isStrongEnoughSecret } from "./src/web-security.mjs";

const DEFAULT_PORT = 4173;
const DEFAULT_HOST = "127.0.0.1";
const ROOT = resolve(fileURLToPath(new URL("./public", import.meta.url)));

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function resolveRequestPath(urlPath, root = ROOT) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  if (decoded.split(/[/\\]/).some((segment) => segment === "..")) return null;
  const base = resolve(root);
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  const absolute = resolve(base, relative);
  if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) return null;
  return absolute;
}

class RequestBodyTooLargeError extends Error {
  constructor(limit) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = "RequestBodyTooLargeError";
    this.limit = limit;
  }
}

function readRequestBody(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(request.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      // Drain without buffering so the connection stays usable for the 413 response.
      request.resume();
      reject(new RequestBodyTooLargeError(maxBytes));
      return;
    }
    if (request.readableEnded) {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      fn(value);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        // Stop buffering; discard remaining chunks while the 413 response is written.
        request.resume();
        finish(reject, new RequestBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks, total));
    const onError = (error) => finish(reject, error);
    const onAborted = () => finish(reject, new Error("Request aborted"));
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("aborted", onAborted);
  });
}

async function nodeToWebRequest(request, fallbackOrigin) {
  const host = request.headers.host || new URL(fallbackOrigin).host;
  const protocol = new URL(fallbackOrigin).protocol;
  const url = `${protocol}//${host}${request.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else headers.set(key, value);
  }
  if (request.socket?.remoteAddress) {
    headers.set("x-client-ip", request.socket.remoteAddress);
  }
  const method = request.method ?? "GET";
  if (["GET", "HEAD"].includes(method)) {
    return new Request(url, { method, headers });
  }
  const body = await readRequestBody(request);
  return new Request(url, { method, headers, body });
}

async function sendWebResponse(nodeResponse, webResponse, isHead = false) {
  const headers = {};
  const setCookies = typeof webResponse.headers.getSetCookie === "function"
    ? webResponse.headers.getSetCookie()
    : [];
  for (const [key, value] of webResponse.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue;
    headers[key] = value;
  }
  if (setCookies.length) headers["Set-Cookie"] = setCookies;
  const body = Buffer.from(await webResponse.arrayBuffer());
  headers["Content-Length"] = String(body.length);
  nodeResponse.writeHead(webResponse.status, headers);
  if (isHead) nodeResponse.end();
  else nodeResponse.end(body);
}

export function createApp({
  root = ROOT,
  databasePath = ":memory:",
  sessionSecret = "test-session-secret-".padEnd(48, "x"),
  codePepper = "test-code-pepper-".padEnd(48, "y"),
  adminEmail = "owner@example.test",
  cfVerifier = null,
  allowedOrigins = ["http://127.0.0.1:4173", "http://localhost:4173"],
  secureCookies = false,
  trustProxy = false,
  sendMail = null,
  now = () => Date.now(),
} = {}) {
  if (!isStrongEnoughSecret(sessionSecret) || !isStrongEnoughSecret(codePepper)) {
    throw new Error("SESSION_SECRET and CODE_PEPPER must each be at least 32 characters");
  }
  const db = openSqliteD1(databasePath);
  const env = {
    DB: db,
    SESSION_SECRET: sessionSecret,
    CODE_PEPPER: codePepper,
    ADMIN_EMAIL: adminEmail,
    APP_ORIGIN: allowedOrigins.join(","),
    COOKIE_SECURE: String(Boolean(secureCookies)),
    TRUST_PROXY: String(Boolean(trustProxy)),
    OAUTH_KV: createMemoryKv({ now }),
    ...(sendMail ? { sendMail } : {}),
  };
  const verifier = cfVerifier ?? new CfAccessVerifier({ teamDomain: "", audience: "", now });

  const server = http.createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      if (method !== "HEAD" && !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        response.writeHead(405, securityHeaders({ Allow: "GET, HEAD, POST, PUT, PATCH, DELETE" }));
        response.end("Method Not Allowed");
        return;
      }
      const pathname = (request.url ?? "/").split(/[?#]/, 1)[0];
      if (isMcpPath(pathname)) {
        const webReq = await nodeToWebRequest(request, allowedOrigins[0] || `http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
        const webRes = await handleMcpRoute(webReq, env, { waitUntil() {} }, { cfVerifier: verifier, now });
        if (webRes) {
          await sendWebResponse(response, webRes, method === "HEAD");
          return;
        }
      }
      if (pathname.startsWith("/api/") || pathname === "/admin/api" || pathname.startsWith("/admin/api/")) {
        const webReq = await nodeToWebRequest(request, allowedOrigins[0] || `http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
        const webRes = await handleApiRequest(webReq, env, { cfVerifier: verifier, now });
        if (webRes) {
          await sendWebResponse(response, webRes, method === "HEAD");
          return;
        }
      }

      let file;
      if (["/", "/index.html"].includes(pathname)) file = join(root, "index.html");
      else if (["/anmeldung", "/anmeldung/"].includes(pathname)) file = join(root, "anmeldung", "index.html");
      else if (["/abmelden", "/abmelden/"].includes(pathname)) file = join(root, "abmelden", "index.html");
      else if (["/admin", "/admin/"].includes(pathname)) file = join(root, "admin", "index.html");
      else if (["/impressum", "/impressum/"].includes(pathname)) file = join(root, "impressum", "index.html");
      else if (["/datenschutz", "/datenschutz/"].includes(pathname)) file = join(root, "datenschutz", "index.html");
      else {
        const requested = resolveRequestPath(pathname, root);
        if (!requested) {
          response.writeHead(400, securityHeaders());
          response.end("Bad Request");
          return;
        }
        file = requested;
      }

      try {
        const info = await stat(file);
        if (!info.isFile()) throw new Error("not file");
        const body = await readFile(file);
        const isHtml = extname(file) === ".html";
        response.writeHead(
          200,
          securityHeaders({
            "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
            "Content-Length": body.length,
            "Cache-Control": isHtml ? "no-cache" : "public, max-age=300",
          }),
        );
        if (method === "HEAD") response.end();
        else response.end(body);
      } catch {
        response.writeHead(404, securityHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
        response.end("Not Found");
      }
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        if (!response.headersSent) {
          response.writeHead(
            413,
            securityHeaders({
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            }),
          );
          response.end(JSON.stringify({ error: "Anfrage zu groß." }));
        } else {
          response.end();
        }
        return;
      }
      console.error("request failed", error?.message || error);
      if (!response.headersSent) {
        response.writeHead(500, securityHeaders({ "Content-Type": "application/json; charset=utf-8" }));
        response.end(JSON.stringify({ error: "Interner Serverfehler." }));
      } else {
        response.end();
      }
    }
  });
  server.on("close", () => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  });
  server.appDb = db;
  server.appEnv = env;
  return server;
}

export function loadConfigFromEnv(env = process.env) {
  const production = env.NODE_ENV === "production";
  const port = Number(env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT ungültig");
  const allowedOrigins = (env.APP_ORIGIN || `http://${DEFAULT_HOST}:${port}`)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const secureCookies = env.COOKIE_SECURE
    ? env.COOKIE_SECURE === "true"
    : production || allowedOrigins.some((origin) => origin.startsWith("https://"));
  return {
    host: env.HOST || DEFAULT_HOST,
    port,
    production,
    databasePath: env.DATABASE_PATH || join(resolve(env.DATA_DIR || ".local"), "seeten.sqlite"),
    sessionSecret: env.SESSION_SECRET || "",
    codePepper: env.CODE_PEPPER || "",
    adminEmail: env.ADMIN_EMAIL || "",
    cfTeamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
    cfAudience: env.CF_ACCESS_AUD || "",
    allowedOrigins,
    secureCookies,
    trustProxy: env.TRUST_PROXY === "true",
  };
}

if (process.argv[1]?.endsWith("server.mjs")) {
  const config = loadConfigFromEnv();
  if (!isStrongEnoughSecret(config.sessionSecret) || !isStrongEnoughSecret(config.codePepper)) {
    console.error("SESSION_SECRET and CODE_PEPPER must each be at least 32 characters");
    process.exit(1);
  }
  const verifier = new CfAccessVerifier({ teamDomain: config.cfTeamDomain, audience: config.cfAudience });
  const localServer = createApp({
    databasePath: config.databasePath,
    sessionSecret: config.sessionSecret,
    codePepper: config.codePepper,
    adminEmail: config.adminEmail,
    cfVerifier: verifier,
    allowedOrigins: config.allowedOrigins,
    secureCookies: config.secureCookies,
    trustProxy: config.trustProxy,
  });
  localServer.listen(config.port, config.host, () => {
    console.log(`Seeten-Festival läuft auf http://${config.host}:${config.port}`);
  });
}
