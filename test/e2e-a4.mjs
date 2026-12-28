import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
    } catch {}
  }
  return null;
}

async function findExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE) return process.env.PLAYWRIGHT_EXECUTABLE;
  const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  try {
    await access(systemChrome);
    return systemChrome;
  } catch {
    return undefined;
  }
}

function collectErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of (401|403|409)/.test(message.text())) errors.push(message.text());
  });
  return errors;
}

async function apiGuestLogin(base, email, sentEmails) {
  await request(base, "/api/auth/request-code", { method: "POST", body: { email } });
  const mail = [...sentEmails].reverse().find((entry) => entry.to === email);
  const login = await request(base, "/api/auth/login", { method: "POST", body: { email, code: mail.code } });
  assert.equal(login.status, 200);
  const cookie = (login.response.headers.getSetCookie?.() ?? [])
    .map((value) => value.split(";")[0])
    .find((value) => value.startsWith("seeten_session="));
  assert.ok(cookie, "Session-Cookie fehlt");
  return cookie;
}

async function uiLogin(page, base, email, sentEmails) {
  await page.goto(`${base}/anmeldung`);
  await page.waitForSelector("#login-view:not([hidden])");
  await page.locator('#request-code-form input[name="email"]').fill(email);
  await page.locator("#request-code-submit").click();
  await page.waitForSelector("#login-form:not([hidden])");
  const mail = [...sentEmails].reverse().find((entry) => entry.to === email);
  await page.locator('#login-form input[name="code"]').fill(mail.code);
  await page.locator("#login-submit").click();
  await page.waitForSelector("#member-view:not([hidden])");
}

test("Browser A4: Landing-Feinschliff, sichtbarer Erfolg, 409-Draft, 401-Draft, closed-event, 390/320", async (t) => {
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
    sendMail: async (mail) => {
      sentEmails.push(mail);
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    headless: true,
    ...((await findExecutable()) ? { executablePath: await findExecutable() } : {}),
  });
  const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
  const shots = tmpdir();
  try {
    // --- Landing Desktop 1440: Insets, Skip-Link, Kontrast, Kein Weißstreifen ---
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktop.newPage();
    const errors = collectErrors(page);
    await page.addInitScript(() => {
      window.__a4lcp = [];
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) window.__a4lcp.push(entry.startTime);
        }).observe({ type: "largest-contentful-paint", buffered: true });
      } catch {}
    });
    await page.goto(base);
    await page.waitForSelector("#hero-title");
    await page.waitForSelector("img.hero-art");
    await page.waitForTimeout(350);
    const landing = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      const ort = rect("#ort");
      const copy = rect("#ort .location-copy");
      const programm = rect("#programm");
      const footer = rect(".site-footer");
      const skip = getComputedStyle(document.querySelector(".skip-link"));
      function rgb(value) {
        const m = value.match(/\d+/g).map(Number);
        return m.slice(0, 3);
      }
      function lum(c) {
        const a = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
        return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
      }
      function contrast(a, b) {
        const l1 = lum(a);
        const l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      const kicker = document.querySelector("#schlafen .section-kicker");
      const kickerColor = rgb(getComputedStyle(kicker).color);
      const navy = rgb(getComputedStyle(document.querySelector("#schlafen")).backgroundColor);
      return {
        ortInset: copy.left - ort.left,
        programmInset: document.querySelector("#programm .wrap").getBoundingClientRect().left - programm.left,
        footerGap: Math.abs(footer.top - programm.bottom),
        skipOpacity: skip.opacity,
        kickerContrast: contrast(kickerColor, navy),
        sleepCards: document.querySelectorAll(".sleep-card").length,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
        lcp: window.__a4lcp.at(-1) || performance.getEntriesByType("largest-contentful-paint").at(-1)?.startTime || 0,
        resources: performance.getEntriesByType("resource").length,
      };
    });
    assert.ok(landing.ortInset >= 32, `Inset #ort zu klein: ${landing.ortInset}`);
    assert.ok(landing.programmInset >= 32, `Inset #programm zu klein: ${landing.programmInset}`);
    assert.ok(landing.footerGap <= 1, `Lücke vor Footer: ${landing.footerGap}`);
    assert.equal(landing.skipOpacity, "0", "Skip-Link nur bei Fokus sichtbar");
    assert.ok(landing.kickerContrast >= 4.5, `Kicker-Kontrast zu niedrig: ${landing.kickerContrast}`);
    assert.equal(landing.sleepCards, 5);
    assert.equal(landing.scrollWidth, landing.viewport);
    await page.screenshot({ path: join(shots, "seeten-a4-landing-1440-top.png") });
    await page.screenshot({ path: join(shots, "seeten-a4-landing-1440-full.png"), fullPage: true });
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("skip-link")), true);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".skip-link")).opacity), "1");
    console.log(`[A4 perf desktop] LCP≈${landing.lcp.toFixed(0)}ms, Ressourcen=${landing.resources}`);

    // Standortänderung: Luftbild wird als illustrativ markiert, Markierung ausgeblendet.
    const changed = await request(base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: { location: "Musterstraße 9, 12345 Musterort" },
    });
    assert.equal(changed.status, 200);
    await page.reload();
    await page.waitForSelector("#hero-title");
    await page.waitForFunction(() => document.querySelector(".aerial-block")?.classList.contains("is-illustrative"));
    assert.match(await page.locator("#aerial-note").innerText(), /Illustration/);
    assert.equal(await page.locator(".aerial-highlight").isHidden(), true);
    assert.match(await page.locator("#map-link").getAttribute("href"), /Musterstra%C3%9Fe/);
    await request(base, "/admin/api/event", { method: "PUT", headers: owner, body: { location: "Remseder Straße 21, 49196 Bad Laer" } });
    assert.deepEqual(errors, []);
    await desktop.close();

    // --- Mobile 390 + 320 ---
    const mob = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mp = await mob.newPage();
    await mp.goto(base);
    await mp.waitForSelector("#hero-title");
    const mobileCheck = await mp.evaluate(() => {
      const stars = getComputedStyle(document.querySelector(".hero-stars"));
      const ort = document.querySelector("#ort").getBoundingClientRect();
      const copy = document.querySelector("#ort .location-copy").getBoundingClientRect();
      return {
        stars: stars.display,
        inset: copy.left - ort.left,
        scroll: document.documentElement.scrollWidth,
        viewport: innerWidth,
      };
    });
    assert.equal(mobileCheck.stars, "none", "Sterne dürfen mobil nicht mit Text kollidieren");
    assert.ok(mobileCheck.inset >= 14);
    assert.equal(mobileCheck.scroll, mobileCheck.viewport);
    await mp.screenshot({ path: join(shots, "seeten-a4-landing-390-top.png") });
    await mp.screenshot({ path: join(shots, "seeten-a4-landing-390-full.png"), fullPage: true });
    await mob.close();

    const small = await browser.newContext({ viewport: { width: 320, height: 568 } });
    const sp = await small.newPage();
    await sp.goto(base);
    await sp.waitForSelector("#hero-title");
    assert.equal(await sp.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await sp.screenshot({ path: join(shots, "seeten-a4-landing-320-top.png") });
    await small.close();

    // --- 409 zwei Sessions: kein Verlust der Eingaben, keine automatische Überschreibung ---
    const conflictCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const cp = await conflictCtx.newPage();
    const cerrors = collectErrors(cp);
    const email = "konflikt@example.test";
    await uiLogin(cp, base, email, sentEmails);
    await cp.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await cp.locator('#registration-form input[name="displayName"]').fill("Meine Eingabe");
    await cp.locator('#registration-form select[name="adults"]').selectOption("3");
    await cp.locator("#notes-details summary").click();
    await cp.locator('#registration-form textarea[name="notes"]').fill("Entwurf");
    if (await cp.locator("#privacy-row").isVisible()) await cp.locator('#registration-form input[name="privacyAccepted"]').check();

    const otherCookie = await apiGuestLogin(base, email, sentEmails);
    const otherMe = await request(base, "/api/me", { cookie: otherCookie });
    const otherSave = await request(base, "/api/me/registration", {
      method: "PUT",
      cookie: otherCookie,
      body: {
        displayName: "Server Stand",
        attendance: "noch_offen",
        adults: 1,
        children: 0,
        notes: "von woanders",
        privacyAccepted: true,
        expectedRevision: otherMe.data.registration.revision,
      },
    });
    assert.equal(otherSave.status, 200);
    await cp.locator("#registration-submit").click();
    await cp.waitForSelector("#conflict-panel:not([hidden])");
    assert.equal(await cp.locator('#registration-form input[name="displayName"]').inputValue(), "Meine Eingabe");
    assert.equal(await cp.locator('#registration-form select[name="adults"]').inputValue(), "3");
    assert.equal(await cp.locator('#registration-form textarea[name="notes"]').inputValue(), "Entwurf");
    await cp.screenshot({ path: join(shots, "seeten-a4-conflict-1280.png"), fullPage: true });
    const serverBefore = await request(base, "/api/me", { cookie: otherCookie });
    assert.equal(serverBefore.data.registration.display_name, "Server Stand", "Kein automatisches Überschreiben");
    await cp.locator("#conflict-keep").click();
    await cp.waitForSelector("#registration-message:not([hidden])");
    assert.equal(await cp.locator('#registration-form input[name="displayName"]').inputValue(), "Meine Eingabe");
    const serverStill = await request(base, "/api/me", { cookie: otherCookie });
    assert.equal(serverStill.data.registration.display_name, "Server Stand", "Kein stiller Auto-Resubmit");
    await cp.locator("#registration-submit").click();
    await cp.waitForSelector("#summary-panel:not([hidden])");
    assert.equal(await cp.locator("#summary-message").isVisible(), true);
    assert.match(await cp.locator("#summary-message").innerText(), /Gespeichert/);
    const serverAfter = await request(base, "/api/me", { cookie: otherCookie });
    assert.equal(serverAfter.data.registration.display_name, "Meine Eingabe");
    assert.equal(serverAfter.data.registration.adults, 3);
    await cp.screenshot({ path: join(shots, "seeten-a4-saved-1280.png"), fullPage: true });

    // Zweiter Konflikt: Serverstand übernehmen.
    await cp.locator("#edit-registration").click();
    await cp.locator('#registration-form input[name="displayName"]').fill("Lokaler Entwurf");
    const freshMe = await request(base, "/api/me", { cookie: otherCookie });
    const serverSave = await request(base, "/api/me/registration", {
      method: "PUT",
      cookie: otherCookie,
      body: {
        displayName: "Server Neu",
        attendance: "noch_offen",
        adults: 1,
        children: 0,
        notes: "",
        expectedRevision: freshMe.data.registration.revision,
      },
    });
    assert.equal(serverSave.status, 200);
    await cp.locator("#registration-submit").click();
    await cp.waitForSelector("#conflict-panel:not([hidden])");
    await cp.locator("#conflict-server").click();
    await cp.waitForFunction(() => document.querySelector('#registration-form input[name="displayName"]')?.value === "Server Neu");
    assert.match(await cp.locator("#registration-message").innerText(), /Serverstand übernommen/);

    // Geschlossene Anmeldung: Fehler, kein Verlust.
    await cp.locator('#registration-form input[name="displayName"]').fill("Geschlossen Entwurf");
    await request(base, "/admin/api/event", { method: "PUT", headers: owner, body: { registrationOpen: false } });
    await cp.locator("#registration-submit").click();
    await cp.waitForFunction(() => document.querySelector("#registration-message")?.textContent.includes("geschlossen"));
    assert.equal(await cp.locator('#registration-form input[name="displayName"]').inputValue(), "Geschlossen Entwurf");
    const closedServer = await request(base, "/api/me", { cookie: otherCookie });
    assert.equal(closedServer.data.registration.display_name, "Server Neu", "Geschlossene Anmeldung darf nichts speichern");
    await request(base, "/admin/api/event", { method: "PUT", headers: owner, body: { registrationOpen: true } });
    await cp.waitForTimeout(1600);
    assert.deepEqual(cerrors, []);
    await conflictCtx.close();

    // --- 401: Sitzung läuft ab, Entwurf bleibt nur im Speicher und wird nach Login wiederhergestellt ---
    const expireCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const ep = await expireCtx.newPage();
    const eerrors = collectErrors(ep);
    const email401 = "draft401@example.test";
    await uiLogin(ep, base, email401, sentEmails);
    await ep.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await ep.locator('#registration-form input[name="displayName"]').fill("Draft 401");
    await ep.locator('#registration-form select[name="adults"]').selectOption("2");
    if (await ep.locator("#privacy-row").isVisible()) await ep.locator('#registration-form input[name="privacyAccepted"]').check();
    await ep.screenshot({ path: join(shots, "seeten-a4-rsvp-390.png"), fullPage: true });
    await expireCtx.clearCookies();
    await ep.locator("#registration-submit").click();
    await ep.waitForSelector("#login-form:not([hidden])");
    assert.match(await ep.locator("#login-error").innerText(), /Sitzung ist abgelaufen/);
    assert.match(await ep.locator("#login-error").innerText(), /Änderungen bleiben/);
    const beforeCount = sentEmails.filter((mail) => mail.to === email401).length;
    const waitCode = ep.waitForResponse((response) => response.url().includes("/api/auth/request-code"));
    await ep.locator("#resend-code-button").click();
    await waitCode;
    assert.equal(sentEmails.filter((mail) => mail.to === email401).length, beforeCount + 1);
    const freshCode = [...sentEmails].reverse().find((mail) => mail.to === email401).code;
    await ep.locator('#login-form input[name="code"]').fill(freshCode);
    await ep.locator("#login-submit").click();
    await ep.waitForSelector("#member-view:not([hidden])");
    assert.equal(await ep.locator('#registration-form input[name="displayName"]').inputValue(), "Draft 401");
    assert.equal(await ep.locator('#registration-form select[name="adults"]').inputValue(), "2");
    assert.equal(await ep.locator('#registration-form input[name="attendance"][value="zugesagt"]').isChecked(), true);
    assert.match(await ep.locator("#registration-message").innerText(), /wiederhergestellt/);
    const stored = await ep.evaluate(() => Object.keys(localStorage));
    assert.deepEqual(stored, [], "Kein Entwurf in localStorage");
    await ep.locator("#registration-submit").click();
    await ep.waitForSelector("#summary-panel:not([hidden])");
    assert.equal(await ep.locator("#summary-message").isVisible(), true);
    assert.match(await ep.locator("#summary-list").innerText(), /2 Erwachsene/);
    assert.deepEqual(eerrors, []);
    await expireCtx.close();

    // Mobile Login-Screenshot + Mindest-Touchziele
    const loginMob = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const lm = await loginMob.newPage();
    await lm.goto(`${base}/anmeldung`);
    await lm.waitForSelector("#login-view:not([hidden])");
    await lm.screenshot({ path: join(shots, "seeten-a4-login-390.png"), fullPage: true });
    await loginMob.close();

    console.log(
      `[A4 screenshots] ${join(shots, "seeten-a4-landing-1440-top.png")} , ${join(shots, "seeten-a4-landing-1440-full.png")} , ${join(shots, "seeten-a4-landing-390-top.png")} , ${join(shots, "seeten-a4-landing-390-full.png")} , ${join(shots, "seeten-a4-landing-320-top.png")} , ${join(shots, "seeten-a4-login-390.png")} , ${join(shots, "seeten-a4-rsvp-390.png")} , ${join(shots, "seeten-a4-conflict-1280.png")} , ${join(shots, "seeten-a4-saved-1280.png")}`,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
