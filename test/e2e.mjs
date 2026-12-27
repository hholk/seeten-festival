import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../server.mjs";
import { adminToken, cookieFrom, createVerifier, request } from "./helpers.mjs";

async function findPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    process.env.HOME ? `${process.env.HOME}/.cache/animatic/node_modules/playwright/index.js` : "",
    "playwright",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (candidate.startsWith("/")) await access(candidate);
      const module = await import(candidate.startsWith("/") ? pathToFileURL(candidate).href : candidate);
      return (module.default ?? module).chromium;
    } catch {
      // Try next candidate.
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
        // Try next version.
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function collectErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of (401|403)/.test(message.text())) errors.push(message.text());
  });
  return errors;
}

test("Browser: Landingpage, Gästeanmeldung, Adminbereich und mobiles Layout", async (t) => {
  const chromium = await findPlaywright();
  if (!chromium) {
    t.skip("Playwright nicht lokal gefunden.");
    return;
  }
  const { verifier, pair } = createVerifier();
  const probe = createApp({
    databasePath: ":memory:",
    sessionSecret: "e2e-session-secret-0123456789abcdef0123456789",
    codePepper: "e2e-code-pepper-0123456789abcdef0123456789",
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: ["http://127.0.0.1:4173"],
    secureCookies: false,
  });
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = createApp({
    databasePath: ":memory:",
    sessionSecret: "e2e-session-secret-0123456789abcdef0123456789",
    codePepper: "e2e-code-pepper-0123456789abcdef0123456789",
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: [`http://127.0.0.1:${port}`, "http://127.0.0.1:4173"],
    secureCookies: false,
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const errors = collectErrors(page);

    await page.goto(base);
    await page.waitForSelector("#hero-title");
    assert.match(await page.locator("#hero-title").innerText(), /SEETEN/);
    assert.equal(await page.locator(".hero-art img").count(), 1);
    assert.equal(await page.locator("#event-dates").textContent(), "Termin folgt in Kürze");
    assert.equal(await page.locator('a[href="/anmeldung"]').count() > 0, true);

    await page.goto(`${base}/anmeldung`);
    await page.waitForSelector("#login-view:not([hidden])");
    assert.equal(await page.locator("h1").textContent(), "Anmeldung");

    // Create an invitation and sign in as a guest.
    const ownerHeader = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const invitation = await request(base, "/admin/api/invitations", {
      method: "POST",
      headers: ownerHeader,
      body: { email: "gast@example.com", name: "Gast" },
    });
    assert.equal(invitation.status, 201);
    const code = invitation.data.code;

    await page.locator('#login-form input[name="email"]').fill("gast@example.com");
    await page.locator('#login-form input[name="code"]').fill("FALSCH-CODE");
    await page.locator("#login-submit").click();
    await page.waitForSelector("#login-error:not([hidden])");
    assert.match(await page.locator("#login-error").textContent(), /nicht korrekt/);

    await page.locator('#login-form input[name="code"]').fill(code);
    await page.locator("#login-submit").click();
    await page.waitForSelector("#member-view:not([hidden])");
    assert.equal(await page.locator("#member-email").textContent(), "gast@example.com");
    assert.equal(await page.locator("#data-dates").textContent(), "Noch offen");

    await page.locator('#registration-form input[name="displayName"]').fill("Gast Eins");
    await page.locator('#registration-form select[name="attendance"]').selectOption("zugesagt");
    await page.locator('#registration-form select[name="camping"]').selectOption("zelt");
    await page.locator('#registration-form input[name="arrival"]').fill("Freitag");
    await page.locator('#registration-form input[name="privacyAccepted"]').check();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#registration-message:not([hidden])");
    assert.match(await page.locator("#registration-message").textContent(), /gespeichert/i);

    await page.reload();
    await page.waitForSelector("#member-view:not([hidden])");
    assert.equal(await page.locator('#registration-form select[name="attendance"]').inputValue(), "zugesagt");
    assert.equal(await page.locator('#registration-form select[name="camping"]').inputValue(), "zelt");

    await page.locator("#logout-button").click();
    await page.waitForSelector("#login-view:not([hidden])");

    // Admin UI rendered with a test Access proof (the server validates the JWT).
    const adminPage = await context.newPage();
    const adminErrors = collectErrors(adminPage);
    await adminPage.goto(`${base}/admin`);
    await adminPage.waitForSelector("#admin-denied:not([hidden])");
    assert.match(await adminPage.locator("#admin-denied-text").textContent(), /Cloudflare-Access|Adminrechte|gültig/i);

    // Re-open admin with an owner proof so the full UI can be verified.
    await adminPage.close();
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ownerContext.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const panel = await ownerContext.newPage();
    const panelErrors = collectErrors(panel);
    await panel.goto(`${base}/admin`);
    await panel.waitForSelector("#admin-app:not([hidden])");
    assert.equal(await panel.locator("#admin-identity").textContent(), "owner@example.test");
    assert.equal(await panel.locator("#stats-grid .stat").count(), 4);
    await panel.locator('[data-tab="invitations"]').click();
    await panel.waitForSelector("#pane-invitations:not([hidden])");
    await panel.locator('#invitation-form input[name="email"]').fill("neu@example.com");
    await panel.locator("#invitation-form button[type='submit']").click();
    await panel.waitForSelector("#new-code-box:not([hidden])");
    assert.match(await panel.locator("#new-code-value").textContent(), /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    await panel.locator('[data-tab="event"]').click();
    await panel.locator('#event-form input[name="dates"]').fill("12.–14. Juni 2027");
    await panel.locator('#event-form input[name="location"]').fill("See Camp");
    await panel.locator('#event-form textarea[name="privateInfo"]').fill("Einfahrt ab 15 Uhr, bitte Zelt mitbringen.");
    await panel.locator("#event-form button[type='submit']").click();
    await panel.waitForSelector("#event-message:not([hidden])");
    assert.match(await panel.locator("#event-message").textContent(), /gespeichert/i);

    const publicAfter = await request(base, "/api/event", { origin: null });
    assert.equal(publicAfter.data.event.dates, "12.–14. Juni 2027");
    assert.equal("privateInfo" in publicAfter.data.event, false);

    await panel.locator('[data-tab="team"]').click();
    await panel.locator('#admin-form input[name="email"]').fill("helper@example.com");
    await panel.locator("#admin-form button[type='submit']").click();
    await panel.waitForFunction(() => document.querySelector("#team-message")?.textContent?.includes("eingerichtet"));

    await panel.setViewportSize({ width: 390, height: 844 });
    await panel.reload();
    await panel.waitForSelector("#admin-app:not([hidden])");
    const dimensions = await panel.evaluate(() => ({ viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    assert.equal(dimensions.scroll, dimensions.viewport);

    assert.deepEqual(errors, []);
    assert.deepEqual(adminErrors, []);
    assert.deepEqual(panelErrors, []);
    await ownerContext.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
