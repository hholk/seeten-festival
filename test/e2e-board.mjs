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

test("Browser A1: Trello-Board Vollbreite, Menüs, Archiv, Koaleszenz, Konflikt, Performance, 390px, Rollen", async (t) => {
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
    sendMail: async () => {},
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const executablePath = await findExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const ownerHeaders = { "cf-access-jwt-assertion": adminToken({ pair }) };
  try {
    // Synthetische Daten: 20 Listen, 100 Karten.
    const board0 = await request(base, "/admin/api/todos", { headers: ownerHeaders });
    assert.equal(board0.status, 200);
    const listIds = board0.data.lists.map((list) => list.id);
    let stageList = null;
    for (let i = 0; i < 17; i += 1) {
      const created = await request(base, "/admin/api/todo-lists", {
        method: "POST",
        headers: ownerHeaders,
        body: { title: `Bereich ${String(i + 1).padStart(2, "0")}` },
      });
      assert.equal(created.status, 201);
      listIds.push(created.data.list.id);
      if (i === 0) stageList = created.data.list;
    }
    assert.equal(listIds.length, 20);
    for (let i = 0; i < 100; i += 1) {
      const listId = listIds[i % listIds.length];
      const created = await request(base, "/admin/api/todos", {
        method: "POST",
        headers: ownerHeaders,
        body: {
          title: i === 0 ? "Sehr langer Kartentitel ".repeat(12).trim() : `Planungskarte ${i + 1}`,
          status: listId,
          assignee: i % 3 === 0 ? "Mara Muster" : "",
        },
      });
      assert.equal(created.status, 201);
    }
    const stageCard = await request(base, "/admin/api/todos", {
      method: "POST",
      headers: ownerHeaders,
      body: { title: "Bühne aufbauen", status: stageList.id },
    });
    assert.equal(stageCard.status, 201);

    // Admin-Rolle (nicht Owner) für den Rollencheck.
    const addedAdmin = await request(base, "/admin/api/admins", {
      method: "POST",
      headers: ownerHeaders,
      body: { email: "helper@example.test" },
    });
    assert.equal(addedAdmin.status, 201);

    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ownerContext.setExtraHTTPHeaders(ownerHeaders);
    const page = await ownerContext.newPage();
    const errors = collectErrors(page);
    const screenshotDir = tmpdir();

    await page.goto(`${base}/admin`);
    await page.waitForSelector("#admin-app:not([hidden])");
    await page.locator('[data-tab="todos"]').click();
    await page.waitForSelector("#pane-todos:not([hidden]) .todo-card");

    // Board nutzt die verfügbare Breite und Höhe neben der Sidebar.
    const layout = await page.evaluate(() => {
      const wrap = document.querySelector("#todo-board-wrap");
      const board = document.querySelector("#todo-board");
      const main = document.querySelector(".dash-main");
      const rect = wrap.getBoundingClientRect();
      return {
        wrapLeft: rect.left,
        wrapRight: rect.right,
        wrapBottom: rect.bottom,
        wrapClientWidth: wrap.clientWidth,
        wrapScrollWidth: wrap.scrollWidth,
        boardScrollWidth: board.scrollWidth,
        mainMaxWidth: getComputedStyle(main).maxWidth,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        listCount: document.querySelectorAll(".todo-list").length,
      };
    });
    assert.equal(layout.listCount, 20);
    assert.equal(layout.mainMaxWidth, "none");
    assert.ok(layout.wrapRight > layout.viewportWidth - 80, `Board soll bis zum rechten Rand reichen (${layout.wrapRight}/${layout.viewportWidth})`);
    assert.ok(layout.wrapBottom >= layout.viewportHeight - 60, `Board soll die Höhe nutzen (${layout.wrapBottom}/${layout.viewportHeight})`);
    assert.ok(layout.wrapScrollWidth > layout.wrapClientWidth, "20 Listen müssen horizontal scrollen");
    assert.equal(layout.wrapLeft < 300, true);

    await page.locator("#todo-search").fill("Planungskarte");
    await page.waitForSelector("#todo-active-filters:not([hidden]) .todo-filter-chip");
    assert.match(await page.locator("#todo-active-filters").innerText(), /Suche: „Planungskarte“/);
    assert.equal(await page.locator("#todo-clear-filters").isVisible(), true);
    await page.locator("#todo-active-filters [data-filter-clear='query']").click();
    assert.equal(await page.locator("#todo-search").inputValue(), "");
    assert.equal(await page.locator("#todo-clear-filters").isVisible(), false);

    // Performance: Filter über 100 Karten / 20 Listen messen.
    const perf = await page.evaluate(async () => {
      const input = document.querySelector("#todo-search");
      const started = performance.now();
      input.value = "Planungskarte";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const renderMs = performance.now() - started;
      const visible = document.querySelectorAll(".todo-card").length;
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return { renderMs, visible, cards: document.querySelectorAll(".todo-card").length };
    });
    assert.equal(perf.visible, 99);
    assert.equal(perf.cards, 101);
    assert.ok(perf.renderMs < 500, `Filter-Render zu langsam: ${perf.renderMs}ms`);
    console.log(`[A1 perf] 100 Karten/20 Listen Filter-Render: ${perf.renderMs.toFixed(1)}ms`);

    // Karten-Kontextmenü über Hover, Detail-Dialog mit Checklisten-Fortschritt.
    const firstCard = page.locator('.todo-list[data-list-id="open"] .todo-card').first();
    await firstCard.hover();
    await firstCard.locator(".todo-card-menu-btn").click();
    await page.waitForSelector('.todo-card-menu:not([hidden]) [data-todo-action="card-edit"]');
    await page.locator('[data-todo-action="card-edit"]:visible').click();
    await page.waitForSelector("#todo-dialog[open]");
    assert.match(await page.locator("#todo-dialog-progress").innerText(), /Noch keine Punkte/);
    await page.locator("#todo-dialog-close").click();
    await page.waitForFunction(() => !document.querySelector("#todo-dialog").open);

    // Listenmenü: archivieren und über das Archiv wiederherstellen.
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator(`.todo-list[data-list-id="${stageList.id}"] [data-todo-action="list-menu"]`).click();
    await page.locator(`.todo-list[data-list-id="${stageList.id}"] [data-todo-action="archive-list"]`).click();
    await page.waitForFunction((id) => !document.querySelector(`.todo-list[data-list-id="${id}"]`), stageList.id);
    await page.waitForSelector("#todo-archive-toggle:not([hidden])");
    await page.locator("#todo-archive-toggle").click();
    await page.waitForSelector("#todo-archive-panel:not([hidden])");
    assert.match(await page.locator("#todo-archive-panel").innerText(), /Bereich 01/);
    await page.locator('#todo-archive-panel [data-todo-action="restore-list"]').click();
    await page.waitForSelector(`.todo-list[data-list-id="${stageList.id}"]`);
    await page.waitForSelector(`.todo-list[data-list-id="${stageList.id}"] .todo-card:has-text("Bühne aufbauen")`);

    // Konflikt: externer Patch bumpt Revision, lokaler Pfeilmove muss zurückgerollt werden.
    const conflictCard = await request(base, "/admin/api/todos", {
      method: "POST",
      headers: ownerHeaders,
      body: { title: "Konfliktkarte", status: "open" },
    });
    await page.reload();
    await page.waitForSelector("#admin-app:not([hidden])");
    await page.locator('[data-tab="todos"]').click();
    await page.waitForSelector('.todo-card:has-text("Konfliktkarte")');
    const external = await request(base, `/admin/api/todos/${conflictCard.data.todo.id}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: { title: "Konfliktkarte extern geändert", expectedRevision: conflictCard.data.todo.revision },
    });
    assert.equal(external.status, 200);
    const staleCard = page.locator('.todo-card:has-text("Konfliktkarte")');
    await staleCard.focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector("#todo-message")?.textContent.includes("zwischenzeitlich geändert"));
    const conflictState = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.todo-list[data-list-id="open"] .todo-card')];
      return cards.some((card) => card.textContent.includes("Konfliktkarte extern geändert"));
    });
    assert.equal(conflictState, true, "Nach 409 muss der Serverstand (Rollback) sichtbar sein");
    // Aufräumen für die Koaleszenz-Messung.
    await request(base, `/admin/api/todos/${conflictCard.data.todo.id}`, {
      method: "DELETE",
      headers: ownerHeaders,
    });

    // Koaleszenz: drei schnelle Pfeiltasten bei langsamer API erzeugen höchstens zwei PATCHes.
    await page.reload();
    await page.waitForSelector("#admin-app:not([hidden])");
    await page.locator('[data-tab="todos"]').click();
    await page.waitForSelector(".todo-card");
    const patchRequests = [];
    page.on("request", (req) => {
      if (req.method() === "PATCH" && /\/admin\/api\/todos\/[0-9a-f-]+$/.test(new URL(req.url()).pathname)) {
        patchRequests.push(req.url());
      }
    });
    await page.route("**/admin/api/todos/*", async (route) => {
      if (route.request().method() === "PATCH") await new Promise((resolve) => setTimeout(resolve, 160));
      await route.continue();
    });
    const rapidCard = page.locator('.todo-list[data-list-id="open"] .todo-card').first();
    const rapidId = await rapidCard.getAttribute("data-todo-id");
    await rapidCard.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(
      (id) => Boolean(document.querySelector(`.todo-card[data-todo-id="${id}"][data-todo-status="doing"]`)),
      rapidId,
    );
    await page.waitForFunction(() => document.querySelector("#todo-message")?.textContent.includes("verschoben nach"));
    await page.waitForTimeout(300);
    assert.ok(patchRequests.length >= 1 && patchRequests.length <= 2, `PATCH-Anzahl: ${patchRequests.length}`);
    await page.unroute("**/admin/api/todos/*");
    console.log(`[A1 coalesce] 3 Tastatur-Moves -> ${patchRequests.length} PATCH-Requests`);

    await page.screenshot({ path: join(screenshotDir, "seeten-todo-stage-a-1440.png"), fullPage: false });

    // Mobile 390: kein Seiten-Overflow, Snap-Scroll, Listen-Navigation, Bottom-Sheet.
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mobileContext.setExtraHTTPHeaders(ownerHeaders);
    const mobile = await mobileContext.newPage();
    const mobileErrors = collectErrors(mobile);
    await mobile.goto(`${base}/admin`);
    await mobile.waitForSelector("#admin-app:not([hidden])");
    await mobile.locator('[data-tab="todos"]').click();
    await mobile.waitForSelector("#pane-todos:not([hidden]) .todo-card");
    const mobileDims = await mobile.evaluate(() => {
      const wrap = document.querySelector("#todo-board-wrap");
      const nav = document.querySelector("#todo-list-nav");
      return {
        viewport: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
        wrapClient: wrap.clientWidth,
        wrapScroll: wrap.scrollWidth,
        navDisplay: getComputedStyle(nav).display,
        navButtons: nav.querySelectorAll("button").length,
      };
    });
    assert.equal(mobileDims.scroll, mobileDims.viewport);
    assert.ok(mobileDims.wrapScroll > mobileDims.wrapClient);
    assert.equal(mobileDims.navDisplay, "flex");
    assert.equal(mobileDims.navButtons, 20);
    await mobile.locator("#todo-list-nav button").nth(1).click();
    await mobile.waitForFunction(() => document.querySelector("#todo-board-wrap").scrollLeft > 0);
    const mobileCard = mobile.locator('.todo-list[data-list-id="open"] .todo-card').first();
    await mobileCard.click();
    await mobile.waitForSelector("#todo-dialog[open]");
    const dialogBox = await mobile.locator("#todo-dialog").boundingBox();
    assert.ok(dialogBox && dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= 390.5, "Dialog muss in 390px passen");
    await mobile.locator("#todo-dialog-close").click();
    await mobile.screenshot({ path: join(screenshotDir, "seeten-todo-stage-a-390.png"), fullPage: false });
    assert.deepEqual(mobileErrors, []);
    await mobileContext.close();

    // Admin-Rolle darf Board bearbeiten, aber keine Team-Mitglieder verwalten.
    const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await adminContext.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ email: "helper@example.test", pair }) });
    const adminPage = await adminContext.newPage();
    await adminPage.goto(`${base}/admin`);
    await adminPage.waitForSelector("#admin-app:not([hidden])");
    await adminPage.locator('[data-tab="todos"]').click();
    await adminPage.waitForSelector(".todo-list");
    const adminAdd = await adminPage.evaluate(async () => {
      const response = await fetch("/admin/api/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Admin-Karte", status: "open" }),
      });
      return response.status;
    });
    assert.equal(adminAdd, 201);
    const adminTeam = await adminPage.evaluate(async () => {
      const response = await fetch("/admin/api/admins", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "neu@example.test" }),
      });
      return response.status;
    });
    assert.equal(adminTeam, 403);
    await adminContext.close();

    // Gast/Anonym: kein Adminbereich, API verweigert.
    const guestContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const guestPage = await guestContext.newPage();
    const guestResponse = await guestPage.goto(`${base}/admin`);
    await guestPage.waitForSelector("#admin-loading", { state: "hidden" });
    const guestApi = await guestPage.evaluate(async () => {
      const response = await fetch("/admin/api/todos", { headers: { accept: "application/json" } });
      return response.status;
    });
    assert.ok([401, 403].includes(guestApi), `Gast-API-Status ${guestApi}`);
    const guestAppHidden = await guestPage.locator("#admin-app").evaluate((node) => node.hidden);
    assert.equal(guestAppHidden, true);
    assert.ok([200, 302, 401, 403].includes(guestResponse.status()));
    await guestContext.close();

    assert.deepEqual(errors, []);
    console.log(`[A1 screenshots] ${join(screenshotDir, "seeten-todo-stage-a-1440.png")} , ${join(screenshotDir, "seeten-todo-stage-a-390.png")}`);
    await ownerContext.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
