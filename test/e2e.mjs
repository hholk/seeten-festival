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
    if (message.type() === "error" && !/status of (401|403|409)/.test(message.text())) errors.push(message.text());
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
    assert.match(await page.locator("#hero-title").innerText(), /SEETEN/i);
    assert.equal(await page.locator("img.hero-art").count(), 1);
    assert.equal(await page.locator(".aerial-highlight").count(), 1);
    assert.match(await page.locator("#event-dates").textContent(), /30\. Juli.*1\. August 2027/);
    assert.match(await page.locator("#event-location").textContent(), /Remseder Straße 21/);
    assert.match(await page.locator("#event-location-detail").textContent(), /Linker Teil der Halle \(nördlich\).*Party-Location/);
    assert.equal(await page.locator("dialog").count(), 0);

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

    await page.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await page.locator('#registration-form input[name="displayName"]').fill("Lena Beispiel");
    await page.locator('#registration-form select[name="adults"]').selectOption("2");
    await page.locator('#registration-form select[name="children"]').selectOption("1");
    await page.locator('#registration-form input[name="camping"][value="halle"]').check();
    await page.locator('#registration-form input[name="foodPreference"][value="vegetarisch"]').check();
    await page.locator('#registration-form input[name="foodNotes"]').fill("keine Nüsse");
    await page.locator('#arrival-day').selectOption("2027-07-30");
    await page.locator('#arrival-slot').selectOption("afternoon");
    await page.locator('#departure-day').selectOption("2027-08-01");
    await page.locator('#departure-slot').selectOption("morning");
    await page.locator('#registration-form input[name="privacyAccepted"]').check();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await page.locator("#summary-message").textContent(), /Gespeichert/);
    assert.match(await page.locator("#summary-list").innerText(), /2 Erwachsene, 1 Kind/);

    // Answers can be changed later.
    await page.reload();
    await page.waitForSelector("#summary-panel:not([hidden])");
    await page.locator("#edit-registration").click();
    assert.equal(await page.locator('#registration-form input[name="camping"][value="halle"]').isChecked(), true);
    await page.locator('#registration-form input[name="camping"][value="zelt"]').check();
    await page.locator('#registration-form input[name="newsletter"]').uncheck();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await page.locator("#summary-list").innerText(), /Zelt[\s\S]*abbestellt/);
    await page.locator("#edit-registration").click();
    await page.locator('#registration-form input[name="camping"][value="halle"]').check();
    await page.locator("#registration-submit").click();
    await page.waitForSelector("#summary-panel:not([hidden])");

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
    assert.equal(await panel.locator("#trend-chart svg.trend-svg").count(), 1);
    await panel.screenshot({ path: join(tmpdir(), "seeten-admin-overview-1440.png"), fullPage: true });

    await panel.locator('[data-tab="guests"]').click();
    await panel.waitForSelector("#pane-guests:not([hidden])");
    assert.match(await panel.locator("#guests-body").innerText(), /Lena Beispiel/);
    assert.match(await panel.locator("#guests-body").innerText(), /keine Nüsse/);

    // Todos: Trello-ähnliches Board mit Schnellanlage, Drag-and-drop und Detaildialog
    await panel.locator('[data-tab="todos"]').click();
    await panel.waitForSelector("#pane-todos:not([hidden])");
    await panel.waitForSelector(".todo-list");
    assert.deepEqual(
      await panel.locator(".todo-list").evaluateAll((lists) => lists.map((list) => list.dataset.listId)),
      ["open", "doing", "done"],
    );
    assert.equal(await panel.locator("#todo-form").count(), 0);

    await panel.locator('.todo-add-card-btn[data-list-id="open"]').click();
    const quickAdd = panel.locator('.todo-quick-add-form input[data-list-id="open"]');
    await quickAdd.fill("Bierzelt beleuchten");
    await quickAdd.press("Enter");
    await panel.waitForSelector('.todo-card:has-text("Bierzelt beleuchten")');
    assert.equal(await quickAdd.isVisible(), true);
    assert.equal(await quickAdd.inputValue(), "");
    await quickAdd.fill("Zweite Karte");
    await quickAdd.press("Enter");
    await panel.waitForSelector('.todo-card:has-text("Zweite Karte")');
    await quickAdd.press("Escape");
    assert.equal(await quickAdd.isVisible(), false);

    // Karte per Pointer/Maus in "In Arbeit" ziehen, Platzhalter muss sichtbar sein.
    const draggable = panel.locator('.todo-card:has-text("Bierzelt beleuchten")');
    const cardBox = await draggable.boundingBox();
    const targetCards = panel.locator('.todo-list[data-list-id="doing"] .todo-cards');
    const targetBox = await targetCards.boundingBox();
    assert.ok(cardBox && targetBox);
    await panel.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await panel.mouse.down();
    await panel.mouse.move(cardBox.x + cardBox.width / 2 + 12, cardBox.y + cardBox.height / 2 + 12, { steps: 4 });
    await panel.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 40, { steps: 12 });
    assert.equal(await panel.locator(".todo-drop-placeholder").count(), 1);
    assert.equal(await panel.locator(".todo-drag-ghost").count(), 1);
    await panel.mouse.up();
    await panel.waitForFunction(
      () => document.querySelectorAll('.todo-list[data-list-id="doing"] .todo-card').length === 1,
    );
    assert.equal(await panel.locator('.todo-list[data-list-id="open"] .todo-card').count(), 1);

    // Detaildialog: Labels, Zuständig, Fälligkeit, Checkliste.
    await panel.locator('.todo-list[data-list-id="doing"] .todo-card').click();
    await panel.waitForSelector("#todo-dialog[open]");
    await panel.locator('#todo-edit-form input[name="assignee"]').fill("Mara Muster");
    await panel.locator('#todo-edit-form input[name="due_date"]').fill("2027-07-20");
    await panel.locator('#todo-edit-form select[name="priority"]').selectOption("high");
    await panel.locator('#todo-edit-form input[name="labels"][value="important"]').check();
    await panel.locator('#todo-edit-form input[name="labels"][value="logistics"]').check();
    await panel.locator('#todo-checklist-add-form input[name="checklist_text"]').fill("Kabel prüfen");
    await panel.locator("#todo-checklist-add-button").click();
    await panel.waitForSelector('.todo-checklist-item:has-text("Kabel prüfen")');
    await panel.locator('.todo-checklist-item input[type="checkbox"]').check();
    await panel.waitForFunction(() => document.querySelectorAll(".todo-checklist-item.is-done").length === 1);
    await panel.locator('#todo-edit-form button[type="submit"]').click();
    await panel.waitForFunction(() => !document.querySelector("#todo-dialog").open);

    const front = panel.locator('.todo-list[data-list-id="doing"] .todo-card');
    assert.match(await front.innerText(), /Bierzelt beleuchten/);
    assert.match(await front.innerText(), /Wichtig/);
    assert.match(await front.innerText(), /Logistik/);
    assert.match(await front.innerText(), /1\/1/);
    assert.match(await front.innerText(), /MM/);

    // Suche und Zuständigkeitsfilter wirken auf das Board.
    await panel.locator("#todo-search").fill("Zweite");
    assert.equal(await panel.locator(".todo-card").count(), 1);
    await panel.locator("#todo-search").fill("");
    await panel.locator("#todo-filter-assignee").selectOption("mara muster");
    assert.equal(await panel.locator(".todo-card").count(), 1);
    await panel.locator("#todo-filter-assignee").selectOption("");

    // Neue Liste anlegen, umbenennen und löschen (Karten wandern in die erste Liste).
    await panel.locator(".todo-list-add-form input").fill("Bühne");
    await panel.locator(".todo-list-add-form button").click();
    await panel.waitForSelector('.todo-list:has-text("Bühne")');
    const newListId = await panel.locator('.todo-list:has-text("Bühne")').getAttribute("data-list-id");
    await panel.locator(`.todo-list[data-list-id="${newListId}"] .todo-add-card-btn`).click();
    const listQuickAdd = panel.locator(`.todo-quick-add-form input[data-list-id="${newListId}"]`);
    await listQuickAdd.fill("Licht hängen");
    await listQuickAdd.press("Enter");
    await panel.waitForSelector('.todo-card:has-text("Licht hängen")');
    await panel.locator(`.todo-list[data-list-id="${newListId}"] [data-todo-action="list-menu"]`).click();
    await panel.locator(`.todo-list[data-list-id="${newListId}"] [data-todo-action="rename-list"]`).click();
    await panel.locator(`.todo-list[data-list-id="${newListId}"] .todo-list-rename-form input`).fill("Technik");
    await panel.locator(`.todo-list[data-list-id="${newListId}"] .todo-list-rename-form button`).click();
    await panel.waitForSelector('.todo-list:has-text("Technik")');
    panel.once("dialog", (dialog) => dialog.accept());
    await panel.locator(`.todo-list[data-list-id="${newListId}"] [data-todo-action="list-menu"]`).click();
    await panel.locator(`.todo-list[data-list-id="${newListId}"] [data-todo-action="delete-list"]`).click();
    await panel.waitForFunction((id) => !document.querySelector(`.todo-list[data-list-id="${id}"]`), newListId);
    assert.equal(await panel.locator('.todo-list[data-list-id="open"] .todo-card:has-text("Licht hängen")').count(), 1);

    // Persistenz nach Neuladen (Board bleibt in In Arbeit, Checkliste erledigt).
    await panel.reload();
    await panel.waitForSelector("#admin-app:not([hidden])");
    await panel.locator('[data-tab="todos"]').click();
    await panel.waitForSelector(".todo-list");
    assert.equal(await panel.locator('.todo-list[data-list-id="doing"] .todo-card:has-text("Bierzelt beleuchten")').count(), 1);
    assert.equal(await panel.locator('.todo-list[data-list-id="open"] .todo-card:has-text("Licht hängen")').count(), 1);
    assert.match(await panel.locator('.todo-list[data-list-id="doing"] .todo-card').innerText(), /1\/1/);

    await panel.screenshot({ path: join(tmpdir(), "seeten-todo-board-1440.png"), fullPage: true });

    // Globale Suche findet Todo-Karte und öffnet sie direkt; Overview-Todos & Badge aktualisiert.
    await panel.locator('[data-tab="overview"]').click();
    await panel.waitForSelector("#pane-overview:not([hidden])");
    assert.match(await panel.locator("#overview-todos").innerText(), /Bierzelt beleuchten/);
    assert.equal(await panel.locator("#nav-count-todos").innerText(), "3");
    await panel.locator("#global-search").fill("Bierzelt");
    await panel.waitForSelector('#global-search-results .search-result:has-text("Bierzelt beleuchten")');
    await panel.locator('#global-search-results .search-result:has-text("Bierzelt beleuchten")').click();
    await panel.waitForSelector("#todo-dialog[open]");
    await panel.locator("#todo-dialog-close").click();
    await panel.waitForFunction(() => !document.querySelector("#todo-dialog").open);

    // Mobile viewport overflow check (Start + Todo-Board)
    await panel.setViewportSize({ width: 390, height: 844 });
    await panel.reload();
    await panel.waitForSelector("#admin-app:not([hidden])");
    const overviewDims = await panel.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(overviewDims.scroll, overviewDims.viewport);
    await panel.screenshot({ path: join(tmpdir(), "seeten-admin-overview-390.png"), fullPage: true });
    await panel.locator('[data-tab="todos"]').click();
    await panel.waitForSelector(".todo-list");
    const dimensions = await panel.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(dimensions.scroll, dimensions.viewport);
    const boardScrollable = await panel.locator("#todo-board-wrap").evaluate((node) => ({
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
    }));
    assert.ok(boardScrollable.scrollWidth > boardScrollable.clientWidth, "Board muss auf 390px horizontal scrollen können");
    await panel.screenshot({ path: join(tmpdir(), "seeten-todo-board-390.png"), fullPage: true });

    // Also verify landing page on mobile 390px
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base);
    await page.waitForSelector("#hero-title");
    const landingDim = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(landingDim.scroll, landingDim.viewport);

    assert.deepEqual(errors, []);
    assert.deepEqual(panelErrors, []);
    await ownerContext.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Browser: Newsletter-Resume nach Reload und Todo-Konfliktanzeige", async (t) => {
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
    sendMail: async (mail) => {
      sentEmails.push(mail);
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    for (const email of ["resume1@example.com", "resume2@example.com"]) {
      const inv = await request(base, "/admin/api/invitations", {
        method: "POST",
        headers: owner,
        body: { email, name: "Resume" },
      });
      assert.equal(inv.status, 201);
    }
    const first = await request(base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Resume-Test",
        text: "Bitte fortsetzen",
        audience: "all",
        campaignId: "e2e-campaign",
        idempotencyKey: "e2e-campaign:start",
        limit: 1,
      },
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.sent, 1);
    assert.equal(first.data.done, false);
    assert.equal(sentEmails.length, 1);

    const todo = await request(base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Konflikt-Titel", details: "alt" },
    });
    assert.equal(todo.status, 201);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto(`${base}/admin`);
    await page.waitForSelector("#admin-app:not([hidden])");

    // Newsletter: unterbrochene Kampagne erscheint nach Reload und lässt sich fortsetzen.
    await page.locator('[data-tab="newsletter"]').click();
    await page.waitForSelector("#pane-newsletter:not([hidden])");
    await page.waitForSelector("#newsletter-campaigns .newsletter-campaign-row");
    const resumeButton = page.locator("#newsletter-campaigns button:has-text('Fortsetzen')");
    await resumeButton.click();
    await page.waitForFunction(
      () => document.querySelector("#newsletter-message")?.textContent.includes("Versand abgeschlossen"),
    );
    assert.equal(sentEmails.length, 2, "Resume sendet nur den fehlenden Empfänger");
    assert.deepEqual(sentEmails.map((m) => m.to).sort(), ["resume1@example.com", "resume2@example.com"]);
    await page.waitForFunction(() => !document.querySelector("#newsletter-campaigns .newsletter-campaign-row"));

    // Todo: parallele Änderung erzeugt 409, UI zeigt Konflikt und lädt den aktuellen Stand.
    await page.locator('[data-tab="todos"]').click();
    await page.waitForSelector("#pane-todos:not([hidden])");
    await page.locator(".todo-card:has-text('Konflikt-Titel')").click();
    await page.waitForSelector("#todo-dialog[open]");
    await page.locator('#todo-edit-form input[name="title"]').fill("Mein neuer Titel");
    const concurrent = await request(base, `/admin/api/todos/${todo.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { details: "konkurrierende Änderung", expectedRevision: todo.data.todo.revision },
    });
    assert.equal(concurrent.status, 200);
    await page.locator('#todo-edit-form button[type="submit"]').click();
    await page.waitForFunction(
      () => document.querySelector("#todo-dialog-message")?.textContent.includes("zwischenzeitlich geändert"),
    );
    assert.equal(await page.locator('#todo-edit-form textarea[name="details"]').inputValue(), "konkurrierende Änderung");
    await page.locator("#todo-dialog-close").click();
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Browser C: Landing cold/warm/ETag, Änderung sichtbar, Mobile und Auth-Cache-Isolation", async (t) => {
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
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = collectErrors(page);
    await page.goto(base);
    await page.waitForSelector("#hero-title");
    assert.match(await page.locator("#event-dates").textContent(), /30\. Juli.*1\. August 2027/);

    const first = await page.evaluate(async () => {
      const r = await fetch("/api/public");
      return {
        status: r.status,
        etag: r.headers.get("etag"),
        cache: r.headers.get("cache-control"),
        body: await r.json(),
      };
    });
    assert.equal(first.status, 200);
    assert.ok(first.etag);
    assert.match(first.cache, /public/);
    assert.equal(first.body.event.location, "Remseder Straße 21, 49196 Bad Laer");

    const warm = await page.evaluate(async (etag) => {
      const r = await fetch("/api/public", { headers: { "if-none-match": etag } });
      return { status: r.status, etag: r.headers.get("etag") };
    }, first.etag);
    assert.equal(warm.status, 304);

    await page.reload();
    await page.waitForSelector("#hero-title");
    assert.match(await page.locator("#event-location").textContent(), /Remseder Straße 21/);

    const changed = await request(base, "/admin/api/event", {
      method: "PUT",
      headers: { "cf-access-jwt-assertion": adminToken({ pair }) },
      body: { location: "Remseder Straße 21, 49196 Bad Laer · Cache-Test" },
    });
    assert.equal(changed.status, 200);
    const afterChange = await page.evaluate(async (etag) => {
      const r = await fetch("/api/public", { headers: { "if-none-match": etag } });
      return { status: r.status, etag: r.headers.get("etag"), body: await r.json() };
    }, first.etag);
    assert.equal(afterChange.status, 200);
    assert.notEqual(afterChange.etag, first.etag);
    assert.match(afterChange.body.event.location, /Cache-Test/);

    await page.reload();
    await page.waitForSelector("#hero-title");
    assert.match(await page.locator("#event-location").textContent(), /Cache-Test/);

    // Private Auth-Antworten: no-store, kein ETag, nicht im Shared Cache.
    const privateCheck = await page.evaluate(async () => {
      const me = await fetch("/api/me");
      return { status: me.status, cache: me.headers.get("cache-control"), etag: me.headers.get("etag") };
    });
    assert.equal(privateCheck.status, 401);
    assert.match(privateCheck.cache, /no-store/);
    assert.equal(privateCheck.etag, null);

    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await adminContext.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const adminPage = await adminContext.newPage();
    await adminPage.goto(`${base}/admin`);
    await adminPage.waitForSelector("#admin-app:not([hidden])");
    const adminMe = await adminPage.evaluate(async () => {
      const r = await fetch("/admin/api/me");
      return { status: r.status, cache: r.headers.get("cache-control"), etag: r.headers.get("etag") };
    });
    assert.equal(adminMe.status, 200);
    assert.match(adminMe.cache, /no-store/);
    assert.equal(adminMe.etag, null);
    await adminContext.close();

    // Mobile: Änderung nach Reload sichtbar, kein Horizontal-Overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.waitForSelector("#hero-title");
    assert.match(await page.locator("#event-location").textContent(), /Cache-Test/);
    const dims = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.equal(dims.scroll, dims.viewport);
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Browser D: Offline-Fehler, Keyboard-Todo-Move, Dialog-Fokus, Mobile/A11y", async (t) => {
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
    sendMail: async (mail) => {
      sentEmails.push(mail);
    },
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    // --- Gast: Offline bei Code-Anfrage und RSVP, keine Datenverluste ---
    const guestContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const guest = await guestContext.newPage();
    await guest.goto(`${base}/anmeldung`);
    await guest.waitForSelector("#login-view:not([hidden])");
    await guest.route("**/api/auth/request-code", (route) => route.abort());
    await guest.locator('#request-code-form input[name="email"]').fill("offline@example.com");
    await guest.locator("#request-code-submit").click();
    await guest.waitForFunction(() => document.querySelector("#request-code-message")?.textContent.includes("Netzwerkfehler"));
    assert.equal(await guest.locator("#request-code-submit").isEnabled(), true);
    await guest.unroute("**/api/auth/request-code");
    await guest.locator("#request-code-submit").click();
    await guest.waitForFunction(() => document.querySelector("#request-code-message")?.textContent.includes("6-stelligen Anmeldecode"));
    await guest.waitForSelector("#login-form:not([hidden])");
    assert.equal(sentEmails.length, 1);
    await guest.locator('#login-form input[name="code"]').fill(sentEmails[0].code);
    await guest.locator("#login-submit").click();
    await guest.waitForSelector("#member-view:not([hidden])");

    await guest.route("**/api/me/registration", (route) => route.abort());
    await guest.locator('#registration-form input[name="attendance"][value="zugesagt"]').check();
    await guest.locator('#registration-form input[name="displayName"]').fill("Offline Gast");
    await guest.locator('#registration-form select[name="adults"]').selectOption("2");
    await guest.locator('#registration-form select[name="children"]').selectOption("1");
    await guest.locator('#registration-form input[name="camping"][value="halle"]').check();
    await guest.locator('#registration-form input[name="foodPreference"][value="vegetarisch"]').check();
    await guest.locator('#registration-form input[name="privacyAccepted"]').check();
    await guest.locator("#registration-submit").click();
    await guest.waitForFunction(() => document.querySelector("#registration-message")?.textContent.includes("Netzwerkfehler"));
    assert.equal(await guest.locator('#registration-form input[name="displayName"]').inputValue(), "Offline Gast");
    assert.equal(await guest.locator('#registration-form select[name="adults"]').inputValue(), "2");
    assert.equal(await guest.locator("#registration-submit").isEnabled(), true);
    assert.equal(await guest.locator("#member-view").isVisible(), true);
    await guest.unroute("**/api/me/registration");
    await guest.locator("#registration-submit").click();
    await guest.waitForSelector("#summary-panel:not([hidden])");
    assert.match(await guest.locator("#summary-list").innerText(), /2 Erwachsene, 1 Kind/);
    await guestContext.close();

    // --- Admin: Tastatur-Move, Fokusfalle/-restore, Offline-Edit, Mobile/A11y ---
    const todoA = await request(base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Tastatur A", status: "open" } });
    const todoB = await request(base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Tastatur B", status: "open" } });
    assert.equal(todoA.status, 201);
    assert.equal(todoB.status, 201);

    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await adminContext.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const panel = await adminContext.newPage();
    await panel.goto(`${base}/admin`);
    await panel.waitForSelector("#admin-app:not([hidden])");
    assert.equal(await panel.locator("#admin-loading").getAttribute("aria-live"), "polite");

    // Sichtbarer Keyboard-Fokus auf Navigations-Tab.
    await panel.keyboard.press("Tab");
    for (let i = 0; i < 25; i += 1) {
      const isTab = await panel.evaluate(() => document.activeElement?.classList.contains("tab"));
      if (isTab) break;
      await panel.keyboard.press("Tab");
    }
    const focusStyle = await panel.evaluate(() => {
      const el = document.activeElement;
      const style = getComputedStyle(el);
      return { isTab: el?.classList.contains("tab"), outline: style.outlineStyle, width: style.outlineWidth };
    });
    assert.equal(focusStyle.isTab, true);
    assert.ok(focusStyle.outline !== "none" && Number.parseFloat(focusStyle.width) >= 2);

    await panel.locator('[data-tab="todos"]').click();
    await panel.waitForSelector(".todo-list");
    const cardA = panel.locator('.todo-card:has-text("Tastatur A")');
    await cardA.focus();
    await panel.keyboard.press("ArrowRight");
    await panel.waitForFunction(() =>
      document.querySelector('.todo-list[data-list-id="doing"] .todo-card')?.textContent.includes("Tastatur A"),
    );
    await panel.waitForFunction(() => document.querySelector("#todo-message")?.textContent.includes("verschoben nach „In Arbeit“"));
    assert.equal(
      await panel.evaluate(() => document.activeElement?.classList.contains("todo-card") && document.activeElement.textContent.includes("Tastatur A")),
      true,
    );
    await panel.keyboard.press("ArrowLeft");
    await panel.waitForFunction(() =>
      [...document.querySelectorAll('.todo-list[data-list-id="open"] .todo-card')].some((c) => c.textContent.includes("Tastatur A")),
    );
    await panel.waitForFunction(
      () => document.activeElement?.classList.contains("todo-card") && document.activeElement.textContent.includes("Tastatur A"),
    );
    // Reihenfolge innerhalb der Liste per Pfeil ändern.
    await panel.keyboard.press("ArrowDown");
    await panel.waitForFunction(() => {
      const cards = [...document.querySelectorAll('.todo-list[data-list-id="open"] .todo-card')];
      return cards.length === 2 && cards[1].textContent.includes("Tastatur A");
    });

    // Dialog: Fokus bleibt gefangen, initial im Titel, Escape stellt Fokus auf Karte wieder her.
    await panel.keyboard.press("Enter");
    await panel.waitForSelector("#todo-dialog[open]");
    assert.equal(await panel.evaluate(() => document.activeElement?.getAttribute("name")), "title");
    for (let i = 0; i < 12; i += 1) {
      await panel.keyboard.press("Tab");
      const inside = await panel.evaluate(() => Boolean(document.activeElement?.closest("#todo-dialog")));
      assert.equal(inside, true, "Fokus muss im Dialog bleiben");
    }
    await panel.keyboard.press("Escape");
    await panel.waitForFunction(() => !document.querySelector("#todo-dialog").open);
    await panel.waitForFunction(() => document.activeElement?.textContent.includes("Tastatur A"));

    // Admin-Edit-Dialog: Netzwerkfehler hält Dialog und Eingabe.
    await panel.locator('[data-tab="guests"]').click();
    await panel.waitForSelector("#guests-body tr");
    await panel.locator("#guests-body button[data-edit-registration]").first().click();
    await panel.waitForSelector("#edit-dialog[open]");
    await panel.locator('#edit-form input[name="displayName"]').fill("Bleibt erhalten");
    await panel.route("**/admin/api/registrations/*", (route) => route.abort());
    await panel.locator('#edit-form button[type="submit"]').click();
    await panel.waitForFunction(() => document.querySelector("#edit-message")?.textContent.includes("Netzwerkfehler"));
    assert.equal(await panel.locator('#edit-form input[name="displayName"]').inputValue(), "Bleibt erhalten");
    assert.equal(await panel.locator("#edit-dialog").getAttribute("open"), "");
    await panel.unroute("**/admin/api/registrations/*");
    await panel.locator("#edit-close").click();

    // Mobile 390px: kein Overflow, keine unbeschrifteten Controls, Karten-Move per Tastatur.
    await panel.setViewportSize({ width: 390, height: 844 });
    await panel.reload();
    await panel.waitForSelector("#admin-app:not([hidden])");
    await panel.locator('[data-tab="todos"]').click();
    await panel.waitForSelector(".todo-card");
    const mobile = await panel.evaluate(() => {
      const dims = { vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth };
      const unlabeled = [...document.querySelectorAll("button,a,input,select,textarea")].filter((el) => {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) return false;
        if (el.tagName === "A") return !(el.textContent.trim() || el.getAttribute("aria-label"));
        if (["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) {
          if (el.type === "hidden") return false;
          const labelFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
          return !(el.getAttribute("aria-label") || el.closest("label") || labelFor || el.getAttribute("aria-labelledby"));
        }
        return !(el.textContent.trim() || el.getAttribute("aria-label"));
      }).length;
      const smallTargets = [...document.querySelectorAll(".panel-link,.todo-icon-btn")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 30;
      }).length;
      return { dims, unlabeled, smallTargets };
    });
    assert.equal(mobile.dims.sw, mobile.dims.vw);
    assert.equal(mobile.unlabeled, 0);
    assert.equal(mobile.smallTargets, 0);
    const mobileCard = panel.locator('.todo-card:has-text("Tastatur B")').first();
    await mobileCard.focus();
    await panel.keyboard.press("ArrowDown");
    await panel.waitForFunction(() => document.querySelector("#todo-message")?.textContent.includes("verschoben") || document.querySelector("#todo-message")?.textContent.includes("ganz unten"));
    await panel.screenshot({ path: join(tmpdir(), "seeten-ux-mobile-390.png"), fullPage: true });
    await adminContext.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
