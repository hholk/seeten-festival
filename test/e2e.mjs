import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "../server.mjs";

async function findPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    process.env.HOME ? `${process.env.HOME}/.cache/animatic/node_modules/playwright/index.js` : "",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (candidate.startsWith("/")) await access(candidate);
      const require = createRequire(import.meta.url);
      const resolved = candidate.startsWith("/")
        ? pathToFileURL(candidate).href
        : pathToFileURL(require.resolve(candidate)).href;
      const module = await import(resolved);
      const packageRoot = module.default ?? module;
      return packageRoot.chromium;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

async function findExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE) return process.env.PLAYWRIGHT_EXECUTABLE;
  const cache = process.env.HOME ? join(process.env.HOME, "Library/Caches/ms-playwright") : "";
  if (!cache) return undefined;
  try {
    const versions = (await readdir(cache)).filter((name) => name.startsWith("chromium_headless_shell-")).sort();
    for (const version of versions.reverse()) {
      const executable = join(cache, version, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
      try {
        await access(executable);
        return executable;
      } catch {
        // Try the next version.
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

test("Browser: Programm filtern, Merkzettel, eigener Punkt, Persistenz und mobiles Layout", async (t) => {
  const chromium = await findPlaywright();
  if (!chromium) {
    t.skip("Playwright nicht lokal gefunden; PLAYWRIGHT_MODULE setzen, um E2E auszuführen.");
    return;
  }

  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });

  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

  await page.goto(base);
    await page.waitForSelector(".program-card");
    assert.equal(await page.title(), "Seeten-Festival");
    assert.equal(await page.locator(".program-card").count(), 5);
    assert.equal(await page.locator("#demo-note").isVisible(), true);

    await page.locator("#program-search").fill("Musik");
    assert.equal(await page.locator(".program-card").count(), 2);
    await page.locator("#program-search").fill("gibt-es-nicht");
    assert.equal(await page.locator("#empty-state").isVisible(), true);
    assert.equal(await page.locator(".program-card").count(), 0);
    await page.locator("#reset-filters").click();
    assert.equal(await page.locator(".program-card").count(), 5);
    await page.locator('.chip[data-kind="category"][data-value="Musik"]').click();
    assert.equal(await page.locator(".program-card").count(), 2);
    await page.locator('.chip[data-kind="category"][data-value="all"]').click();
    assert.equal(await page.locator(".program-card").count(), 5);
    await page.locator('.chip[data-kind="day"][data-value="Tag 2"]').click();
    assert.equal(await page.locator(".program-card").count(), 3);
    await page.locator('.chip[data-kind="day"][data-value="all"]').click();
    assert.equal(await page.locator(".program-card").count(), 5);

    const firstSave = page.locator(".program-card .card-save").first();
    await firstSave.click();
    assert.equal(await page.locator("#saved-count").textContent(), "1");
    assert.equal(await page.locator(".saved-item").count(), 1);

    const downloadPromise = page.waitForEvent("download");
    await page.locator("#export-saved").click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "seeten-festival-merkzettel.json");

    await page.locator("#open-editor").click();
    assert.equal(await page.locator("#editor-dialog").isVisible(), true);
    await page.locator('#editor-form input[name="title"]').fill("Picknick am Ufer");
    await page.locator('#editor-form input[name="category"]').fill("Eigenes");
    await page.locator('#editor-form input[name="place"]').fill("Wiese");
    await page.locator("#save-editor").click();
    assert.equal(await page.locator(".program-card").count(), 6);
    assert.equal(await page.locator(".program-card.is-personal").count(), 1);
    assert.equal(await page.locator("#saved-count").textContent(), "2 gespeichert");

    await page.reload();
    await page.waitForSelector(".program-card.is-personal");
    assert.equal(await page.locator(".program-card.is-personal").count(), 1);
    assert.equal(await page.locator(".saved-item").count(), 2);

    await page.locator(".program-card.is-personal .text-button").first().click();
    await page.locator("#editor-form input[name='title']").fill("Picknick am Abend");
    await page.locator("#save-editor").click();
    assert.equal(await page.locator(".program-card.is-personal h3").textContent(), "Picknick am Abend");

    page.once("dialog", (dialog) => dialog.accept());
    await page.locator(".program-card.is-personal .text-button.danger").click();
    assert.equal(await page.locator(".program-card.is-personal").count(), 0);
    assert.equal(await page.locator("#saved-count").textContent(), "1");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.waitForSelector(".program-card");
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(dimensions.scroll, dimensions.viewport);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
