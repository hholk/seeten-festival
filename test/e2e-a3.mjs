import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createApp } from "../server.mjs";
import { createVerifier } from "./helpers.mjs";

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

async function perfInit(page) {
  await page.addInitScript(() => {
    window.__a3Perf = { lcp: 0, cls: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__a3Perf.lcp = entry.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) window.__a3Perf.cls += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {}
  });
}

test("Browser A3: Landing-Poster, Gäste-Login, conditionale RSVP, 390/320, reduced motion, No-JS, Performance", async (t) => {
  const chromium = await findPlaywright();
  if (!chromium) {
    t.skip("Playwright nicht lokal gefunden.");
    return;
  }
  const { verifier } = createVerifier();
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
  const shots = tmpdir();
  try {
    // --- Landing Desktop 1440 ---
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktop.newPage();
    await perfInit(page);
    const errors = collectErrors(page);
    await page.goto(base);
    await page.waitForSelector("#hero-title");
    await page.waitForSelector("img.hero-art");
    await page.waitForFunction(() => {
      const img = document.querySelector("img.hero-art");
      return img?.complete && img.naturalWidth > 0;
    });
    const hero = await page.evaluate(() => {
      const art = document.querySelector("img.hero-art").getBoundingClientRect();
      const title = document.querySelector("#hero-title").getBoundingClientRect();
      const cta = document.querySelector(".hero-actions [data-registration-cta]").getBoundingClientRect();
      const img = document.querySelector("img.hero-art");
      return {
        artTop: art.top,
        artBottom: art.bottom,
        artWidth: art.width,
        titleTop: title.top,
        titleHeight: title.height,
        ctaBottom: cta.bottom,
        ctaText: cta && document.querySelector(".hero-actions [data-registration-cta]").textContent.trim(),
        fetchpriority: img.getAttribute("fetchpriority"),
        srcset: img.getAttribute("srcset"),
        lcp: window.__a3Perf?.lcp || performance.getEntriesByType("largest-contentful-paint").at(-1)?.startTime || 0,
        cls: window.__a3Perf?.cls || 0,
        resources: performance.getEntriesByType("resource").length,
        viewportWidth: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.ok(hero.artTop < 300, `Hero-Bild muss früh sichtbar sein (top ${hero.artTop})`);
    assert.ok(hero.artBottom <= 840, `Hero-Bild mit Halle/Zelt im ersten Fold (bottom ${hero.artBottom})`);
    assert.ok(hero.titleHeight < 240, `Titel darf das Bild nicht verdrängen (${hero.titleHeight}px)`);
    assert.equal(hero.fetchpriority, "high");
    assert.match(hero.srcset, /halle-abend-800\.webp 800w/);
    assert.match(hero.ctaText, /Zu- oder absagen/);
    assert.equal(hero.scrollWidth, hero.viewportWidth);
    assert.equal(await page.locator(".sleep-card").count(), 5);
    assert.equal(await page.locator("#mobile-cta").isHidden(), true);
    const mapHref = await page.locator("#map-link").getAttribute("href");
    assert.match(mapHref, /openstreetmap\.org\/search\?query=Remseder/);
    assert.match(await page.locator(".aerial-caption").innerText(), /Karte öffnen/);
    await page.screenshot({ path: join(shots, "seeten-a3-landing-1440-top.png") });
    await page.screenshot({ path: join(shots, "seeten-a3-landing-1440-full.png"), fullPage: true });
    await page.locator("#schlafen").scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const reveal = await page.evaluate(() => {
      const section = document.querySelector("#schlafen");
      const style = getComputedStyle(section);
      return { opacity: Number(style.opacity), transform: style.transform };
    });
    assert.ok(reveal.opacity > 0.95, `Reveal-Inhalt sichtbar (${reveal.opacity})`);
    assert.equal(await page.evaluate(() => window.__a3Perf.cls < 0.05), true, `CLS zu hoch: ${hero.cls}`);
    console.log(`[A3 perf] LCP≈${hero.lcp.toFixed(0)}ms, CLS≈${hero.cls.toFixed(4)}, Ressourcen=${hero.resources}`);
    assert.deepEqual(errors, []);
    await desktop.close();

    // --- Landing Mobile 390 & 320 ---
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await perfInit(mobile);
    const mpage = await mobile.newPage();
    const merrors = collectErrors(mpage);
    await mpage.goto(base);
    await mpage.waitForSelector("#hero-title");
    const m = await mpage.evaluate(() => {
      const title = document.querySelector("#hero-title").getBoundingClientRect();
      const cta = document.querySelector(".hero-actions [data-registration-cta]").getBoundingClientRect();
      const art = document.querySelector("img.hero-art").getBoundingClientRect();
      return {
        titleTop: title.top,
        ctaBottom: cta.bottom,
        artTop: art.top,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
        navCtaVisible: (() => {
          const el = document.querySelector(".topbar [data-registration-cta]");
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height >= 40;
        })(),
        lcp: window.__a3Perf?.lcp || performance.getEntriesByType("largest-contentful-paint").at(-1)?.startTime || 0,
        cls: window.__a3Perf?.cls || 0,
      };
    });
    assert.equal(m.scrollWidth, m.viewport, "kein Overflow auf 390px");
    assert.ok(m.titleTop < 140);
    assert.ok(m.ctaBottom <= 844, `Primärer CTA im ersten Fold (${m.ctaBottom})`);
    assert.ok(m.artTop < 900, `Illustration im Fold/nah darunter (${m.artTop})`);
    assert.equal(m.navCtaVisible, true);
    await mpage.screenshot({ path: join(shots, "seeten-a3-landing-390-top.png") });
    await mpage.screenshot({ path: join(shots, "seeten-a3-landing-390-full.png"), fullPage: true });
    await mpage.locator("#schlafen").scrollIntoViewIfNeeded();
    await mpage.waitForFunction(() => !document.querySelector("#mobile-cta").hidden);
    const sticky = await mpage.evaluate(() => {
      const cta = document.querySelector("#mobile-cta");
      return { ariaHidden: cta.getAttribute("aria-hidden"), tabindex: cta.getAttribute("tabindex"), hidden: cta.hidden };
    });
    assert.equal(sticky.hidden, false);
    assert.equal(sticky.ariaHidden, "true", "Sticky-CTA wird Screenreadern nicht doppelt vorgelesen");
    assert.equal(sticky.tabindex, "-1");
    await mpage.evaluate(() => window.scrollTo(0, 0));
    await mpage.waitForFunction(() => document.querySelector("#mobile-cta").hidden);
    console.log(`[A3 mobile perf] LCP≈${m.lcp.toFixed(0)}ms, CLS≈${m.cls.toFixed(4)}`);
    assert.deepEqual(merrors, []);
    await mobile.close();

    const small = await browser.newContext({ viewport: { width: 320, height: 568 } });
    const spage = await small.newPage();
    await spage.goto(base);
    await spage.waitForSelector("#hero-title");
    const sdims = await spage.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      viewport: innerWidth,
      cta: document.querySelector(".hero-actions [data-registration-cta]").getBoundingClientRect().bottom,
    }));
    assert.equal(sdims.scroll, sdims.viewport);
    assert.ok(sdims.cta <= 568, `CTA auch auf 320px im Fold (${sdims.cta})`);
    await spage.screenshot({ path: join(shots, "seeten-a3-landing-320-top.png") });
    await small.close();

    // --- Reduced motion + No-JS ---
    const reduced = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    const rpage = await reduced.newPage();
    await rpage.goto(base);
    await rpage.waitForSelector("#hero-title");
    const rstate = await rpage.evaluate(() => {
      const section = document.querySelector("#schlafen");
      const style = getComputedStyle(section);
      return { opacity: style.opacity, transform: style.transform, animation: style.animationName, revealClass: document.documentElement.classList.contains("js-reveal") };
    });
    assert.equal(rstate.opacity, "1");
    assert.equal(rstate.transform, "none");
    assert.equal(rstate.animation, "none");
    assert.equal(rstate.revealClass, false);
    await reduced.close();

    const noJs = await browser.newContext({ viewport: { width: 1280, height: 900 }, javaScriptEnabled: false });
    const npage = await noJs.newPage();
    await npage.goto(base);
    assert.match(await npage.locator("#hero-title").innerText(), /Seeten/i);
    assert.equal(await npage.locator("img.hero-art").isVisible(), true);
    assert.equal(await npage.locator(".hero-actions [data-registration-cta]").isVisible(), true);
    assert.equal(await npage.locator("#mobile-cta").isVisible(), false, "Sticky-CTA bleibt ohne JS verborgen");
    const noJsOverflow = await npage.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert.equal(noJsOverflow, true);
    await noJs.close();

    // --- Login + RSVP Desktop 1280 ---
    const flow = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const fp = await flow.newPage();
    const ferrors = collectErrors(fp);
    await fp.goto(`${base}/anmeldung`);
    await fp.waitForSelector("#login-view:not([hidden])");
    assert.equal(await fp.locator("#login-form").isHidden(), true, "Nur ein aktiver Login-Schritt");
    assert.equal(await fp.locator("#request-code-form").isVisible(), true);
    await fp.locator('#request-code-form input[name="email"]').fill("kein-mail");
    await fp.locator('#request-code-form input[name="email"]').blur();
    await fp.waitForSelector("#request-email-error:not([hidden])");
    assert.ok((await fp.locator('#request-code-form input[name="email"]').getAttribute("aria-invalid")) === "true");
    await fp.screenshot({ path: join(shots, "seeten-a3-login-ready-1280.png") });
    await fp.locator('#request-code-form input[name="email"]').fill("flow@example.test");
    await fp.locator("#request-code-submit").click();
    await fp.waitForSelector("#login-form:not([hidden])");
    assert.equal(await fp.locator("#auth-stage-request").isHidden(), true);
    assert.equal(await fp.locator("#login-email-display").innerText(), "flow@example.test");
    assert.equal(await fp.locator("#login-email-field").isHidden(), true, "Keine doppelte E-Mail-Eingabe");
    assert.equal(await fp.locator('#login-form input[name="email"]').inputValue(), "flow@example.test");
    assert.match(await fp.locator("#request-code-message").textContent(), /6-stelligen Anmeldecode/);
    await fp.waitForFunction(() => document.querySelector("#resend-hint").textContent.includes("Noch 4 von 5"));
    assert.equal(await fp.evaluate(() => document.activeElement?.getAttribute("name")), "code");
    await fp.screenshot({ path: join(shots, "seeten-a3-login-code-1280.png") });
    await fp.locator("#change-email-button").click();
    assert.equal(await fp.locator("#request-code-form").isVisible(), true);
    assert.equal(await fp.locator("#login-form").isHidden(), true);
    await fp.locator("#toggle-code-form").click();
    await fp.waitForSelector("#login-form:not([hidden])");
    assert.equal(await fp.locator('#login-form input[name="email"]').inputValue(), "flow@example.test");
    await fp.locator("#resend-code-button").click();
    await fp.waitForFunction(() => document.querySelector("#resend-hint").textContent.includes("Noch 3 von 5"));
    assert.equal(sentEmails.filter((mail) => mail.to === "flow@example.test").length, 2);
    const latestCode = [...sentEmails].reverse().find((mail) => mail.to === "flow@example.test").code;
    await fp.locator('#login-form input[name="code"]').fill("000000");
    await fp.locator("#login-submit").click();
    await fp.waitForSelector("#login-error:not([hidden])");
    await fp.screenshot({ path: join(shots, "seeten-a3-login-error-1280.png") });
    await fp.locator('#login-form input[name="code"]').fill(latestCode);
    await fp.locator("#login-submit").click();
    await fp.waitForSelector("#member-view:not([hidden])");

    // Attendance first; abgesagt/offen zeigen nur Name/Nachricht/Datenschutz.
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), "step");
    assert.equal(await fp.locator('#registration-form input[name="attendance"]:checked').count(), 1);
    assert.equal(await fp.locator("#party-group").isHidden(), true, "Noch offen blendet irrelevante Felder aus");
    assert.equal(await fp.locator("#travel-group").isHidden(), true);
    await fp.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    assert.equal(await fp.locator("#party-group").isVisible(), true);
    assert.equal(await fp.locator("#travel-group").isVisible(), true);
    await fp.locator('#registration-form input[name="displayName"]').fill("Flow Gast");
    await fp.locator('#registration-form .stepper-btn[data-stepper="adults"][data-delta="1"]').click();
    await fp.locator('#registration-form .stepper-btn[data-stepper="children"][data-delta="1"]').click();
    assert.match(await fp.locator("#party-total").innerText(), /3 Personen/);
    await fp.locator('#registration-form input[name="camping"][value="halle"]').check();
    await fp.locator('#registration-form input[name="foodPreference"][value="vegetarisch"]').check();
    await fp.locator('#registration-form input[name="foodNotes"]').fill("keine Nüsse");
    await fp.locator("#arrival-day").selectOption("2027-07-30");
    await fp.locator("#arrival-slot").selectOption("morning");
    assert.equal(
      await fp.locator('#departure-day option[value="2027-07-29"]').count(),
      0,
      "Nur konfigurierte Festivaltage",
    );
    await fp.locator("#departure-day").selectOption("2027-08-01");
    assert.equal(await fp.locator('#departure-slot option[value="morning"]').isDisabled(), false);
    await fp.locator("#departure-slot").selectOption("afternoon");
    assert.match(await fp.locator("#arrival-summary").innerText(), /Fr\., 30\.07\./);
    await fp.locator('#registration-form input[name="privacyAccepted"]').check();
    await fp.screenshot({ path: join(shots, "seeten-a3-rsvp-yes-1280.png"), fullPage: true });
    await fp.locator("#registration-submit").click();
    await fp.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await fp.locator("#summary-message").innerText(), /Gespeichert/);
    assert.equal(await fp.locator("#summary-message").isVisible(), true, "Erfolgstext muss sichtbar bleiben");
    assert.match(await fp.locator("#summary-list").innerText(), /Ich bin dabei[\s\S]*2 Erwachsene, 1 Kind[\s\S]*In der Halle[\s\S]*Vegetarisch[\s\S]*Anreise[\s\S]*Abreise/);
    assert.equal(await fp.evaluate(() => document.activeElement?.id), "summary-title", "Fokus nach Speichern auf Zusammenfassung");
    assert.equal(await fp.locator('#member-progress li[data-step="3"]').getAttribute("aria-current"), "step", "Nach Speichern: Schritt 3 aktiv");
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), null, "Schritt 2 nicht mehr aktiv");
    await fp.screenshot({ path: join(shots, "seeten-a3-rsvp-saved-1280.png"), fullPage: true });
    await fp.reload();
    await fp.waitForSelector("#summary-panel:not([hidden])");
    assert.equal(await fp.locator('#member-progress li[data-step="3"]').getAttribute("aria-current"), "step", "Wieder geöffnete Zusage: Schritt 3 aktiv");
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), null);
    assert.match(await fp.locator("#summary-list").innerText(), /2 Erwachsene, 1 Kind/);
    assert.match(await fp.locator("#summary-list").innerText(), /Anreise[\s\S]*Vormittag/);

    // Auf abgesagt wechseln: Felder werden gespeichert, aber nicht überschrieben.
    await fp.locator("#edit-registration").click();
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), "step", "Bearbeiten: Schritt 2 aktiv");
    assert.equal(await fp.locator('#member-progress li[data-step="3"]').getAttribute("aria-current"), null);
    await fp.locator('#registration-form input[name="attendance"][value="abgesagt"]').check();
    assert.equal(await fp.locator("#party-group").isHidden(), true);
    assert.equal(await fp.locator("#travel-group").isHidden(), true);
    await fp.locator("#registration-submit").click();
    await fp.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await fp.locator("#summary-list").innerText(), /Ich kann leider nicht/);
    assert.doesNotMatch(await fp.locator("#summary-list").innerText(), /2 Erwachsene|In der Halle|Anreise/);
    assert.equal(await fp.locator('#member-progress li[data-step="3"]').getAttribute("aria-current"), "step", "Abgesagt: Schritt 3 aktiv");
    await fp.screenshot({ path: join(shots, "seeten-a3-rsvp-no-1280.png"), fullPage: true });

    await fp.locator("#edit-registration").click();
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), "step");
    await fp.locator('#registration-form input[name="attendance"][value="noch_offen"]').check();
    await fp.locator("#registration-submit").click();
    await fp.waitForSelector("#registration-message:not([hidden])");
    assert.match(await fp.locator("#registration-message").innerText(), /Gespeichert/);
    assert.equal(await fp.locator("#summary-panel").isHidden(), true);
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), "step", "Noch offen: Schritt 2 aktiv");
    await fp.screenshot({ path: join(shots, "seeten-a3-rsvp-unknown-1280.png"), fullPage: true });
    await fp.reload();
    await fp.waitForSelector("#member-view:not([hidden])");
    assert.equal(await fp.locator('#member-progress li[data-step="2"]').getAttribute("aria-current"), "step", "Noch offen nach Reload: Schritt 2 aktiv");

    // Wieder zugesagt: bisherige gültige Angaben bleiben erhalten.
    await fp.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    assert.equal(await fp.locator('#registration-form select[name="adults"]').inputValue(), "2");
    assert.equal(await fp.locator('#registration-form select[name="children"]').inputValue(), "1");
    assert.equal(await fp.locator('#registration-form input[name="camping"][value="halle"]').isChecked(), true);
    assert.equal(await fp.locator('#registration-form input[name="foodPreference"][value="vegetarisch"]').isChecked(), true);
    assert.equal(await fp.locator("#arrival-day").inputValue(), "2027-07-30");
    assert.equal(await fp.locator("#arrival-slot").inputValue(), "morning");
    assert.equal(await fp.locator("#departure-day").inputValue(), "2027-08-01");
    assert.equal(await fp.locator("#departure-slot").inputValue(), "afternoon");
    assert.equal(await fp.locator('#registration-form input[name="foodNotes"]').inputValue(), "keine Nüsse");
    await fp.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    if (await fp.locator("#privacy-row").isVisible()) await fp.locator('#registration-form input[name="privacyAccepted"]').check();
    await fp.locator("#registration-submit").click();
    await fp.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await fp.locator("#summary-list").innerText(), /2 Erwachsene, 1 Kind/);
    assert.deepEqual(ferrors, []);
    await flow.close();

    // --- Gast mobil 390: Login ready/code, RSVP Auswahl, Datum, kein Overflow ---
    const guestMobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const gm = await guestMobile.newPage();
    const gerrors = collectErrors(gm);
    await gm.goto(`${base}/anmeldung`);
    await gm.waitForSelector("#login-view:not([hidden])");
    const mdims = await gm.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert.equal(mdims.scroll, mdims.viewport);
    await gm.screenshot({ path: join(shots, "seeten-a3-login-ready-390.png"), fullPage: true });
    await gm.locator('#request-code-form input[name="email"]').fill("mobil@example.test");
    await gm.locator("#request-code-submit").click();
    await gm.waitForSelector("#login-form:not([hidden])");
    await gm.screenshot({ path: join(shots, "seeten-a3-login-code-390.png"), fullPage: true });
    const mobilMail = [...sentEmails].reverse().find((mail) => mail.to === "mobil@example.test");
    await gm.locator('#login-form input[name="code"]').fill(mobilMail.code);
    await gm.locator("#login-submit").click();
    await gm.waitForSelector("#member-view:not([hidden])");
    await gm.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await gm.locator("#arrival-day").selectOption("2027-07-31");
    await gm.locator("#arrival-slot").selectOption("night");
    await gm.locator("#departure-day").selectOption("2027-08-01");
    await gm.locator("#departure-slot").selectOption("night");
    const mdims2 = await gm.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert.equal(mdims2.scroll, mdims2.viewport);
    const nightHint = await gm.locator("#arrival-slot option:checked").innerText();
    assert.match(nightHint, /18–6/);
    await gm.screenshot({ path: join(shots, "seeten-a3-rsvp-date-390.png"), fullPage: true });
    assert.deepEqual(gerrors, []);
    await guestMobile.close();

    console.log(
      `[A3 screenshots] ${join(shots, "seeten-a3-landing-1440-top.png")} , ${join(shots, "seeten-a3-landing-1440-full.png")} , ${join(shots, "seeten-a3-landing-390-top.png")} , ${join(shots, "seeten-a3-landing-320-top.png")} , ${join(shots, "seeten-a3-login-ready-1280.png")} , ${join(shots, "seeten-a3-login-code-1280.png")} , ${join(shots, "seeten-a3-login-error-1280.png")} , ${join(shots, "seeten-a3-rsvp-yes-1280.png")} , ${join(shots, "seeten-a3-rsvp-no-1280.png")} , ${join(shots, "seeten-a3-rsvp-unknown-1280.png")} , ${join(shots, "seeten-a3-rsvp-saved-1280.png")} , ${join(shots, "seeten-a3-login-ready-390.png")} , ${join(shots, "seeten-a3-login-code-390.png")} , ${join(shots, "seeten-a3-rsvp-date-390.png")}`,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
