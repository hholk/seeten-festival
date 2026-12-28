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
    } catch {
      // Nächster Kandidat.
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
        // Nächste Version.
      }
    }
  } catch {
    return undefined;
  }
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

async function guestLogin(page, base, sentEmails, email) {
  await page.goto(`${base}/anmeldung`);
  await page.waitForSelector("#login-view:not([hidden])");
  await page.locator('#request-code-form input[name="email"]').fill(email);
  await page.locator("#request-code-submit").click();
  await page.waitForSelector("#login-form:not([hidden])");
  const mail = [...sentEmails].reverse().find((entry) => entry.to === email);
  assert.ok(mail?.code, `Code-Mail an ${email} fehlt`);
  await page.locator('#login-form input[name="code"]').fill(mail.code);
  await page.locator("#login-submit").click();
  await page.waitForSelector("#member-view:not([hidden])");
}

test("Browser A2: strukturierte Anreise/Abreise, Legacy, Revision, Admin-Schätzung, 390px", async (t) => {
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
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const ownerHeaders = { "cf-access-jwt-assertion": adminToken({ pair }) };
  const screenshotDir = tmpdir();
  try {
    // Legacy-Gast C: nur Freitext, keine strukturierten Felder.
    const legacyReq = await request(base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "legacy@example.test" },
    });
    assert.equal(legacyReq.status, 200);
    const legacyMail = [...sentEmails].reverse().find((entry) => entry.to === "legacy@example.test");
    const legacyLogin = await request(base, "/api/auth/login", {
      method: "POST",
      body: { email: "legacy@example.test", code: legacyMail.code },
    });
    assert.equal(legacyLogin.status, 200);
    const legacyCookie = (legacyLogin.response.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("seeten_session="));
    const legacySave = await request(base, "/api/me/registration", {
      method: "PUT",
      cookie: legacyCookie,
      body: {
        displayName: "Altgast",
        adults: 2,
        children: 0,
        attendance: "zugesagt",
        arrival: "Freitagabend",
        departure: "Sonntagmittag",
        privacyAccepted: true,
      },
    });
    assert.equal(legacySave.status, 200);
    assert.equal(legacySave.data.registration.arrival_day, "");
    assert.equal(legacySave.data.registration.arrival, "Freitagabend");

    // Desktop 1280: Gast A mit strukturierter Auswahl, ungültiger Reihenfolge, Reload/Edit.
    const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await desktopContext.newPage();
    const errors = collectErrors(page);
    await guestLogin(page, base, sentEmails, "gast-a@example.test");
    assert.equal(await page.locator("#arrival-day option").count(), 4);
    assert.equal(await page.locator("#arrival-slot option").count(), 4);
    assert.equal(await page.locator("#departure-day option").count(), 4);
    assert.equal(await page.locator("#departure-slot option").count(), 4);
    await page.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await page.locator('#registration-form input[name="displayName"]').fill("Anna Beispiel");
    await page.locator('#registration-form select[name="adults"]').selectOption("2");
    await page.locator('#registration-form select[name="children"]').selectOption("1");
    await page.locator('#arrival-day').selectOption("2027-07-30");
    await page.locator('#arrival-slot').selectOption("morning");
    await page.locator('#departure-day').selectOption("2027-08-01");
    await page.locator('#departure-slot').selectOption("afternoon");
    await page.screenshot({ path: join(screenshotDir, "seeten-a2-anmeldung-1280.png"), fullPage: true });
    await page.locator('#registration-form input[name="privacyAccepted"]').check();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await page.locator("#summary-list").innerText(), /Anreise[\s\S]*Vormittag/);
    assert.match(await page.locator("#summary-list").innerText(), /Abreise[\s\S]*Nachmittag/);
    assert.match(await page.locator("#summary-list").innerText(), /2 Erwachsene, 1 Kind/);

    // Reload: Auswahl, Parteigröße und Zusammenfassung bleiben erhalten.
    await page.reload();
    await page.waitForSelector("#summary-panel:not([hidden])");
    await page.locator("#edit-registration").click();
    assert.equal(await page.locator('#arrival-day').inputValue(), "2027-07-30");
    assert.equal(await page.locator('#arrival-slot').inputValue(), "morning");
    assert.equal(await page.locator('#departure-day').inputValue(), "2027-08-01");
    assert.equal(await page.locator('#departure-slot').inputValue(), "afternoon");
    assert.equal(await page.locator('#registration-form select[name="adults"]').inputValue(), "2");
    assert.equal(await page.locator('#registration-form select[name="children"]').inputValue(), "1");

    // Frühere Abreise wird deaktiviert und nicht still ersetzt.
    await page.locator('#arrival-day').selectOption("2027-07-31");
    await page.locator('#arrival-slot').selectOption("afternoon");
    await page.locator('#departure-day').selectOption("2027-07-31");
    const morningDisabled = await page.locator('#departure-slot option[value="morning"]').isDisabled();
    assert.equal(morningDisabled, true, "Frühere Abreise am selben Tag muss deaktiviert sein");
    assert.equal(await page.locator('#departure-slot').inputValue(), "afternoon");
    await page.locator('#departure-slot').selectOption("night");
    // Danach wieder gültig speichern und Parteigröße ändern.
    await page.locator('#arrival-day').selectOption("2027-07-30");
    await page.locator('#arrival-slot').selectOption("morning");
    await page.locator('#departure-day').selectOption("2027-08-01");
    await page.locator('#departure-slot').selectOption("afternoon");
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#summary-panel:not([hidden])");
    await desktopContext.close();
    assert.deepEqual(errors, []);

    // Mobile 390: Gast B (1 Person, Sa Nacht -> So Nacht), Auswahl + Save + Reload + Edit.
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobile = await mobileContext.newPage();
    const mobileErrors = collectErrors(mobile);
    await guestLogin(mobile, base, sentEmails, "gast-b@example.test");
    await mobile.locator('#registration-form input[name="displayName"]').fill("Berta Mobil");
    await mobile.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await mobile.locator('#arrival-day').selectOption("2027-07-31");
    await mobile.locator('#arrival-slot').selectOption("night");
    await mobile.locator('#departure-day').selectOption("2027-08-01");
    await mobile.locator('#departure-slot').selectOption("night");
    const mobileDims = await mobile.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(mobileDims.scroll, mobileDims.viewport, "kein horizontaler Overflow auf 390px");
    await mobile.locator('#registration-form input[name="privacyAccepted"]').check();
    await mobile.screenshot({ path: join(screenshotDir, "seeten-a2-anmeldung-390.png"), fullPage: true });
    await mobile.locator("#registration-submit").click();
    await mobile.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await mobile.locator("#summary-list").innerText(), /Abend\/Nacht/);
    await mobile.reload();
    await mobile.waitForSelector("#summary-panel:not([hidden])");
    await mobile.locator("#edit-registration").click();
    assert.equal(await mobile.locator('#arrival-day').inputValue(), "2027-07-31");
    assert.equal(await mobile.locator('#arrival-slot').inputValue(), "night");
    assert.equal(await mobile.locator('#departure-day').inputValue(), "2027-08-01");
    assert.equal(await mobile.locator('#departure-slot').inputValue(), "night");
    await mobileContext.close();
    assert.deepEqual(mobileErrors, []);

    // Legacy-Gast im Browser: Freitext sichtbar, Select bleibt "Noch offen", Speichern erhält Freitext.
    const legacyContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const legacyPage = await legacyContext.newPage();
    await guestLogin(legacyPage, base, sentEmails, "legacy@example.test");
    if (await legacyPage.locator("#summary-panel:not([hidden])").count()) {
      await legacyPage.locator("#edit-registration").click();
    }
    assert.equal(await legacyPage.locator("#arrival-legacy").isVisible(), true);
    assert.match(await legacyPage.locator("#arrival-legacy").textContent(), /Freitagabend/);
    assert.match(await legacyPage.locator("#departure-legacy").textContent(), /Sonntagmittag/);
    assert.equal(await legacyPage.locator('#arrival-day').inputValue(), "");
    assert.equal(await legacyPage.locator('#arrival-slot').inputValue(), "");
    await legacyPage.locator("#registration-submit").click();
    await legacyPage.waitForSelector("#summary-panel:not([hidden])");
    const legacyAfter = await request(base, "/api/me", {
      cookie: legacyCookie,
    });
    assert.equal(legacyAfter.data.registration.arrival, "Freitagabend");
    assert.equal(legacyAfter.data.registration.arrival_day, "");
    await legacyContext.close();

    // Admin-Übersicht: aggregierte Anreise-/Abreisezahlen und Mahlzeiten-Schätzung ohne Personendaten.
    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await adminContext.setExtraHTTPHeaders(ownerHeaders);
    const adminPage = await adminContext.newPage();
    const adminErrors = collectErrors(adminPage);
    await adminPage.goto(`${base}/admin`);
    await adminPage.waitForSelector("#admin-app:not([hidden])");
    await adminPage.waitForSelector("#plan-content table");
    const planText = await adminPage.locator("#plan-panel").innerText();
    assert.match(planText, /Zugesagte Personen: 6/);
    assert.match(planText, /vollständig geplant: 4/);
    assert.match(planText, /nur ein Ende bekannt: 0/);
    assert.match(planText, /ohne\/Alt-Freitext: 2/);
    assert.match(planText, /Zeit nicht vollständig geklärt: 2/);
    assert.match(planText, /alle registrierten Personen \(inkl\. offen\/abgesagt\): 6/);
    assert.doesNotMatch(planText, /gast-a@example\.test|Anna Beispiel|Berta Mobil|Altgast/);
    const planTables = await adminPage.locator("#plan-content table").evaluateAll((tables) =>
      tables.map((table) =>
        [...table.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("th,td")].map((cell) => cell.textContent.trim()).join("|")),
      ),
    );
    // Anreisen: Fr Vormittag 3, Sa Abend/Nacht 1.
    assert.match(planTables[0][0], /^Fr\., 30\.07\.\|3\|0\|0$/);
    assert.match(planTables[0][1], /^Sa\., 31\.07\.\|0\|0\|1$/);
    // Abreisen: So Nachmittag 3, So Abend/Nacht 1.
    assert.match(planTables[1][2], /^So\., 01\.08\.\|0\|3\|1$/);
    // Mahlzeiten: Freitag Mittag sicher 3 (3–3), Sonntag Mittag 0 sicher + 3 möglich? (Gast A So Nachmittag: möglich 3; Gast B So Nacht: sicher 1 -> 1–4)
    assert.match(planTables[2][0], /^Fr\., 30\.07\.\|\d+–\d+.*\|\d+–\d+.*\|\d+–\d+.*$/);
    await adminPage.locator("#plan-panel").scrollIntoViewIfNeeded();
    await adminPage.locator("#plan-panel").screenshot({ path: join(screenshotDir, "seeten-a2-admin-plan-1440.png") });
    await adminContext.close();
    assert.deepEqual(adminErrors, []);

    console.log(
      `[A2 screenshots] ${join(screenshotDir, "seeten-a2-anmeldung-1280.png")} , ${join(screenshotDir, "seeten-a2-anmeldung-390.png")} , ${join(screenshotDir, "seeten-a2-admin-plan-1440.png")}`,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
