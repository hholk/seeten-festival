import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server.mjs";

async function withServer(callback) {
  const root = await mkdtemp(join(tmpdir(), "seeten-test-"));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "index.html"), "<h1>Test</h1>");
  await writeFile(join(root, "assets", "app.js"), "console.log('ok');");
  const server = createServer(root);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

function rawStatus(port, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
      .on("error", reject);
  });
}

test("liefert index.html und JavaScript mit passenden Headern", async () => {
  await withServer(async (base) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await index.text(), "<h1>Test</h1>");

    const script = await fetch(`${base}/assets/app.js`);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(script.headers.get("x-content-type-options"), /nosniff/);
  });
});

test("unterstützt HEAD und lehnt andere Methoden ab", async () => {
  await withServer(async (base) => {
    const head = await fetch(`${base}/`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const post = await fetch(`${base}/`, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  });
});

test("verhindert Pfadausbruch und liefert unbekannte Dateien als 404", async () => {
  await withServer(async (base) => {
    const unknown = await fetch(`${base}/fehlt.html`);
    assert.equal(unknown.status, 404);

    const { port } = new URL(base);
    const traversal = await rawStatus(Number(port), "/assets/%2e%2e/%2e%2e/etc/passwd");
    assert.equal(traversal, 400);
  });
});
