import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../server.mjs";
import { adminToken, createVerifier, request } from "./helpers.mjs";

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

test("Browser: Landingpage mit Luftbild, E-Mail-Code-Anmeldung, Admin-Übersicht und mobiles Layout", async (t) => {
  const chromium = await findPlaywright();
  if (!chromium) {
    t.skip("Playwright nicht lokal gefunden.");
    return;
  }
  const { verifier, pair } = createVerifier();
  const sentEmails = [];
  const probe = createApp({
    databasePath: ":memory:",
    sessionSecret: "e2e-session-secret-0123456789abcdef0123456789",
    codePepper: "e2e-code-pepper-0123456789abcdef0123456789",
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: ["http://127.0.0.1:4173", "http://localhost:4173"],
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
    allowedOrigins: [`http://127.0.0.1:${port}`, "http://127.0.0.1:4173", "http://localhost:4173"],
    secureCookies: false,
    sendMail: async (mail) => { sentEmails.push(mail); },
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
    assert.equal(await page.locator(".aerial-frame img").count(), 1);
    assert.equal(await page.locator('.weekend-art img[src="/assets/kalender-langes-wochenende.svg"]').count(), 1);
    assert.match(await page.locator(".weekend-art img").getAttribute("alt"), /29\. Juli bis 1\. August 2027/);
    assert.equal(await page.locator(".aerial-highlight").count(), 1);
    assert.match(await page.locator(".aerial-pin").innerText(), /Linker Teil · Party-Location/);
    assert.match(await page.locator("#location").innerText(), /Party-Location/i);
    assert.match(await page.locator("#location").innerText(), /links, wenn man davorsteht/);
    assert.match(await page.locator("#location").innerText(), /nördliche Seite/);
    assert.match(await page.locator("#event-dates").textContent(), /29\. Juli.*1\. August 2027/);
    assert.match(await page.locator("#event-location").textContent(), /Remseder Straße 21/);
    assert.match(await page.locator("#event-location-detail").textContent(), /Linker Teil der Halle \(nördlich\).*Party-Location/);
    assert.match(await page.locator("#programm").innerText(), /So klappt eure Anmeldung\./i);
    assert.match(await page.locator("#programm").innerText(), /Code per E-Mail holen/);
    assert.match(await page.locator("#programm").innerText(), /Mit Code einloggen/);
    assert.match(await page.locator("#programm").innerText(), /Wünsche hinterlegen/);
    assert.equal(await page.locator("#event-price").count(), 0);

    // 2-step E-Mail-Code registration flow on /anmeldung
    await page.goto(`${base}/anmeldung`);
    await page.waitForSelector("#login-view:not([hidden])");
    await page.locator('#request-code-form input[name="email"]').fill("gast@example.com");
    await page.locator("#request-code-submit").click();
    await page.waitForSelector("#login-form:not([hidden])");
    assert.equal(sentEmails.length, 1);
    const otp = sentEmails[0].code;

    await page.locator('#login-form input[name="code"]').fill("000000");
    await page.locator("#login-submit").click();
    await page.waitForSelector("#login-error:not([hidden])");

    await page.locator('#login-form input[name="code"]').fill(otp);
    await page.locator("#login-submit").click();
    await page.waitForSelector("#member-view:not([hidden])");
    assert.equal(await page.locator("#member-email").textContent(), "gast@example.com");
    assert.match(await page.locator("#data-location-detail").innerText(), /Linker Teil der Halle \(nördlich\).*Party-Location/);

    await page.locator('#registration-form input[name="displayName"]').fill("Lena Beispiel");
    await page.locator('#registration-form select[name="guestsCount"]').selectOption("2");
    await page.locator('#registration-form select[name="attendance"]').selectOption("zugesagt");
    await page.locator('#registration-form select[name="camping"]').selectOption("halle");
    await page.locator('#registration-form select[name="foodPreference"]').selectOption("vegetarisch");
    await page.locator('#registration-form input[name="foodNotes"]').fill("keine Nüsse");
    await page.locator('#registration-form input[name="arrival"]').fill("Donnerstag");
    await page.locator('#registration-form input[name="departure"]').fill("Sonntag");
    await page.locator('#registration-form input[name="privacyAccepted"]').check();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#registration-message:not([hidden])");
    assert.match(await page.locator("#registration-message").textContent(), /gespeichert/i);

    await page.reload();
    await page.waitForSelector("#member-view:not([hidden])");
    assert.equal(await page.locator('#registration-form select[name="camping"]').inputValue(), "halle");
    assert.equal(await page.locator('#registration-form select[name="foodPreference"]').inputValue(), "vegetarisch");

    await page.locator("#logout-button").click();
    await page.waitForSelector("#login-view:not([hidden])");

    // Magic link from the mail: prefilled form, one click, fragment removed.
    await page.locator('#request-code-form input[name="email"]').fill("gast@example.com");
    await page.locator("#request-code-submit").click();
    await page.waitForSelector("#login-form:not([hidden])");
    const magicLink = sentEmails.at(-1).text.match(/Direkt anmelden: (\S+)/)[1];
    await page.goto("about:blank");
    await page.goto(`${base}/anmeldung${new URL(magicLink).hash}`);
    await page.waitForSelector("#login-form:not([hidden])");
    assert.equal(new URL(page.url()).hash, "");
    await page.locator("#login-submit").click();
    await page.waitForSelector("#member-view:not([hidden])");
    await page.locator("#logout-button").click();
    await page.waitForSelector("#login-view:not([hidden])");

    // Admin overview check with sleeping & food breakdown
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ownerContext.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const panel = await ownerContext.newPage();
    const panelErrors = collectErrors(panel);
    await panel.goto(`${base}/admin`);
    await panel.waitForSelector("#admin-app:not([hidden])");
    assert.match(await panel.locator("#sleeping-breakdown").innerText(), /In der Halle\s*1/);
    assert.match(await panel.locator("#food-breakdown").innerText(), /Vegetarisch\s*1/);

    await panel.locator('[data-tab="guests"]').click();
    await panel.waitForSelector("#pane-guests:not([hidden])");
    assert.match(await panel.locator("#guests-body").innerText(), /Lena Beispiel/);
    assert.match(await panel.locator("#guests-body").innerText(), /keine Nüsse/);

    // Mobile viewport overflow check
    await panel.setViewportSize({ width: 390, height: 844 });
    await panel.reload();
    await panel.waitForSelector("#admin-app:not([hidden])");
    const dimensions = await panel.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(dimensions.scroll, dimensions.viewport);

    // Also verify landing page on mobile 390px
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base);
    await page.waitForSelector("#hero-title");
    const landingDim = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(landingDim.scroll, landingDim.viewport);

    // The calendar artwork stays inside the viewport on mobile.
    const weekendArt = await page.locator(".weekend-art img").boundingBox();
    assert.ok(weekendArt && weekendArt.x >= 0 && weekendArt.x + weekendArt.width <= landingDim.viewport + 1);

    assert.deepEqual(errors, []);
    assert.deepEqual(panelErrors, []);
    await ownerContext.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
