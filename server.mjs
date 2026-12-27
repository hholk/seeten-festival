import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = 4173;
const HOST = "127.0.0.1";
const ROOT = resolve(fileURLToPath(new URL("./public", import.meta.url)));

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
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
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  const base = resolve(root);
  const absolute = resolve(base, relative || "index.html");
  if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) return null;
  return absolute;
}

export function createServer(root = ROOT) {
  const base = resolve(root);
  return http.createServer(async (request, response) => {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" });
      response.end("Method Not Allowed");
      return;
    }

    const pathname = (request.url ?? "/").split(/[?#]/, 1)[0];

    const requested = resolveRequestPath(pathname, base);
    if (!requested) {
      response.writeHead(400);
      response.end("Bad Request");
      return;
    }
    let file = resolve(requested);
    if (file !== base && !file.startsWith(`${base}${sep}`)) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }

    try {
      let info = await stat(file);
      if (info.isDirectory()) {
        file = join(file, "index.html");
        info = await stat(file);
      }
      if (!info.isFile()) throw new Error("not a file");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
        "Content-Length": body.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      });
      response.end(method === "HEAD" ? undefined : body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not Found");
    }
  });
}

if (process.argv[1]?.endsWith("server.mjs")) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be an integer between 1 and 65535");
    process.exit(1);
  }
  const localServer = createServer();
  localServer.listen(port, HOST, () => {
    console.log(`Seeten-Festival läuft auf http://${HOST}:${port}`);
  });
}
