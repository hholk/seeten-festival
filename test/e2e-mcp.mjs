import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createApp } from "../server.mjs";
import { adminToken, createVerifier } from "./helpers.mjs";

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

test("Browser B: KI/MCP-Tab, Anleitung, OAuth-Login + Einwilligung im echten Browser, 320/390/1440", async (t) => {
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
    sendMail: async (mail) => sentEmails.push(mail),
  });
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const server = createApp({
    databasePath: ":memory:",
    sessionSecret: "e2e-session-secret-0123456789abcdef0123456789",
    codePepper: "e2e-code-pepper-0123456789abcdef0123456789",
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: [`http://localhost:${port}`, base, "http://127.0.0.1:4173"],
    sendMail: async (mail) => sentEmails.push(mail),
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const browserBase = `http://localhost:${port}`;
  const browser = await chromium.launch({ headless: true, ...((await findExecutable()) ? { executablePath: await findExecutable() } : {}) });
  const shots = tmpdir();
  const callbacks = [];
  const callbackServer = http.createServer((request, response) => {
    callbacks.push(request.url || "");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Callback</title><p id=\"cb\">Callback erhalten</p>");
  });
  await new Promise((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${callbackServer.address().port}/cb`;
  try {
    // --- Admin-Tab 1440 ---
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await adminCtx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await adminCtx.setExtraHTTPHeaders({ "cf-access-jwt-assertion": adminToken({ pair }) });
    const adminPage = await adminCtx.newPage();
    const adminErrors = collectErrors(adminPage);
    await adminPage.goto(`${browserBase}/admin`);
    await adminPage.waitForSelector("#admin-app:not([hidden])");
    await adminPage.locator('[data-tab="mcp"]').click();
    await adminPage.waitForSelector("#pane-mcp:not([hidden]) .mcp-endpoint");
    assert.match(await adminPage.locator(".mcp-endpoint").innerText(), new RegExp(`${browserBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/mcp`));
    assert.match(await adminPage.locator("#mcp-content").innerText(), /MCP-Server verfügbar/);
    const tabText = await adminPage.locator("#mcp-content").innerText();
    assert.match(tabText, /ChatGPT/);
    assert.match(tabText, /Claude/);
    assert.match(tabText, /Add custom MCP server/);
    assert.match(tabText, /Add custom connector/);
    assert.match(tabText, /Keine Codes oder Tokens in den Chat kopieren/);
    assert.match(tabText, /Nur lesen/);
    assert.match(tabText, /expectedRevision/);
    assert.doesNotMatch(tabText, /access_token|refresh_token|seeten_mcp_auth/);
    const copyButton = adminPage.locator(".mcp-endpoint-row .mcp-copy button");
    await copyButton.focus();
    assert.equal(await adminPage.evaluate(() => document.activeElement?.closest(".mcp-copy") !== null), true);
    await copyButton.click();
    await adminPage.waitForFunction(() => document.querySelector(".mcp-endpoint-row .mcp-copy button")?.textContent.includes("Kopiert"));
    const clipboard = await adminPage.evaluate(() => navigator.clipboard.readText());
    assert.equal(clipboard, `${browserBase}/mcp`);
    await adminPage.screenshot({ path: join(shots, "seeten-b-mcp-admin-tab-1440.png"), fullPage: true });

    await adminPage.setViewportSize({ width: 390, height: 844 });
    await adminPage.waitForTimeout(120);
    const dims390 = await adminPage.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert.equal(dims390.scroll, dims390.viewport, "kein Overflow auf 390px");
    await adminPage.screenshot({ path: join(shots, "seeten-b-mcp-admin-tab-390.png"), fullPage: true });
    await adminPage.setViewportSize({ width: 320, height: 640 });
    await adminPage.waitForTimeout(120);
    const dims320 = await adminPage.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert.equal(dims320.scroll, dims320.viewport, "kein Overflow auf 320px");
    await adminPage.screenshot({ path: join(shots, "seeten-b-mcp-admin-tab-320.png"), fullPage: true });
    assert.deepEqual(adminErrors, []);
    await adminCtx.close();

    // --- OAuth-Flow im echten Browser (ohne Access-Header, Admin-OTP) ---
    const clientRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: browserBase },
      body: JSON.stringify({
        client_name: "Browser Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    const client = await clientRes.json();
    const verifierPkce = crypto.randomBytes(40).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifierPkce).digest("base64url");
    const authUrl = new URL(`${browserBase}/authorize`);
    Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "browser-state",
      resource: `${browserBase}/mcp`,
      scope: "mcp:read mcp:todos.write",
    }).forEach(([key, value]) => authUrl.searchParams.set(key, value));

    const userCtx = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const userPage = await userCtx.newPage();
    const userErrors = collectErrors(userPage);
    await userPage.goto(authUrl.toString());
    await userPage.waitForSelector(".oauth-card form");
    assert.match(await userPage.locator(".oauth-card").innerText(), /Admin-Anmeldung/);
    await userPage.screenshot({ path: join(shots, "seeten-b-mcp-login-1440.png"), fullPage: true });
    await userPage.locator('input[name="email"]').fill("owner@example.test");
    await userPage.locator('button[type="submit"]').click();
    await userPage.waitForSelector('input[name="code"]');
    assert.equal(await userPage.evaluate(() => document.activeElement?.getAttribute("name")), "code");
    const mail = [...sentEmails].reverse().find((entry) => entry.to === "owner@example.test");
    assert.ok(mail?.code);
    assert.match(mail.subject, /Admin-Code für den KI-Zugang/);
    assert.doesNotMatch(mail.text, /\/anmeldung#/);
    await userPage.screenshot({ path: join(shots, "seeten-b-mcp-code-1440.png"), fullPage: true });
    await userPage.locator('input[name="code"]').fill(mail.code);
    await userPage.locator('button[type="submit"]').click();
    await userPage.waitForSelector('input[name="handle"]', { state: 'attached' });
    assert.match(await userPage.locator(".oauth-card").innerText(), /Browser Test Client/);
    assert.match(await userPage.locator(".oauth-card").innerText(), /Lokaler Client/);
    assert.match(await userPage.locator(".oauth-card").innerText(), /Todos & Listen bearbeiten/);
    assert.equal(await userPage.locator('input[name="scope"][value="mcp:todos.write"]').isChecked(), true);
    await userPage.screenshot({ path: join(shots, "seeten-b-mcp-consent-1440.png"), fullPage: true });
    await userPage.setViewportSize({ width: 390, height: 844 });
    await userPage.waitForTimeout(100);
    const consentDims = await userPage.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert.equal(consentDims.scroll, consentDims.viewport, "Consent-Seite ohne Overflow auf 390px");
    await userPage.screenshot({ path: join(shots, "seeten-b-mcp-consent-390.png"), fullPage: true });
    await userPage.setViewportSize({ width: 1000, height: 900 });
    await userPage.locator('button[value="approve"]').click();
    await userPage.waitForURL(/\/cb\?/);
    await userPage.waitForSelector("#cb");
    const callbackUrl = new URL(callbacks.find((entry) => entry.startsWith("/cb?")), redirectUri);
    assert.equal(callbackUrl.searchParams.get("state"), "browser-state");
    assert.equal(callbackUrl.searchParams.get("iss"), browserBase);
    assert.ok(callbackUrl.searchParams.get("code"));
    assert.deepEqual(userErrors, []);
    await userCtx.close();

    // --- Reduced-Motion-Kontext: Consent bleibt vollständig nutzbar ---
    const rmCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    const rmPage = await rmCtx.newPage();
    await rmPage.goto(authUrl.toString());
    await rmPage.waitForSelector(".oauth-card form");
    const rmStyle = await rmPage.evaluate(() => {
      const card = getComputedStyle(document.querySelector(".oauth-card"));
      return { animation: card.animationName, transition: card.transitionDuration };
    });
    assert.equal(rmStyle.animation, "none");
    await rmCtx.close();

    console.log(
      `[B screenshots] ${join(shots, "seeten-b-mcp-admin-tab-1440.png")} , ${join(shots, "seeten-b-mcp-admin-tab-390.png")} , ${join(shots, "seeten-b-mcp-admin-tab-320.png")} , ${join(shots, "seeten-b-mcp-login-1440.png")} , ${join(shots, "seeten-b-mcp-code-1440.png")} , ${join(shots, "seeten-b-mcp-consent-1440.png")} , ${join(shots, "seeten-b-mcp-consent-390.png")}`,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => callbackServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});
