import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adminToken,
  cookieFrom,
  createVerifier,
  makeHarness,
  request,
  signJwt,
  TEST_ORIGIN,
} from "./helpers.mjs";
import { sanitizeRichText } from "../src/html-sanitizer.mjs";
import { validatePhotoAlbumUrl } from "../src/photo-album.mjs";
import { buildNewsletterEmail, sendNewsletterEmail } from "../src/mailer.mjs";
import { openSqliteD1 } from "../src/sqlite-d1.mjs";

test("Rich-Text-Sanitizer entfernt Skripte, Event-Handler und javascript:-Links, erlaubt aber Formatierung", () => {
  const dirty =
    '<h1 onclick="alert(1)">Titel</h1><p style="color:red">Hallo <strong>Welt</strong> <em>!</em></p>' +
    '<script>alert("xss")</script><img src=x onerror="alert(2)">' +
    '<a href="javascript:alert(3)">Bad</a><a href="https://example.com/a?b=1" onmouseover="x()">Good</a>' +
    '<ul><li>Eins</li><li>Zwei</li></ul><iframe src="https://evil.example"></iframe>';
  const clean = sanitizeRichText(dirty);
  assert.match(clean, /<h2>Titel<\/h2>/);
  assert.match(clean, /<strong>Welt<\/strong>/);
  assert.match(clean, /<em>!<\/em>/);
  assert.match(clean, /<ul><li>Eins<\/li><li>Zwei<\/li><\/ul>/);
  assert.match(clean, /href="https:\/\/example\.com\/a\?b=1"/);
  assert.match(clean, /rel="noopener noreferrer nofollow"/);
  assert.doesNotMatch(clean, /<script/i);
  assert.doesNotMatch(clean, /onerror/i);
  assert.doesNotMatch(clean, /onclick/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /<img/i);
  assert.doesNotMatch(clean, /style=/i);
  assert.doesNotMatch(clean, /<iframe/i);
  assert.equal(sanitizeRichText("<p>ok</p><svg onload=alert(1)><circle/></svg>"), "<p>ok</p>");
  assert.equal(sanitizeRichText("<a href=\"/\\evil.example\">x</a>"), "<a>x</a>");
  assert.equal(sanitizeRichText("<strong>offen"), "<strong>offen</strong>");
  assert.equal(sanitizeRichText("<div>Zeile 1</div><div><br></div><div>Zeile 2</div>"), "<p>Zeile 1</p><br><p>Zeile 2</p>");
  assert.equal(sanitizeRichText("<div><p>Nur Absatz</p></div>"), "<p>Nur Absatz</p>");
  assert.equal(
    sanitizeRichText('<img src="https://example.com/a.jpg" alt="Halle" onerror="alert(1)" class="x">'),
    '<img src="https://example.com/a.jpg" alt="Halle" loading="lazy" decoding="async">',
  );
  assert.equal(sanitizeRichText('<img src="javascript:alert(1)"><img src="http://example.com/a.jpg"><img src="/assets/x.jpg">'),
    '<img src="/assets/x.jpg" alt="" loading="lazy" decoding="async">');
  assert.match(
    sanitizeRichText('<img src="https://example.com/a.jpg" alt="&quot; onerror=&quot;x">'),
    /alt="&quot; onerror=&quot;x"/,
  );
});

test("Admin-API speichert sanitizten Rich-Text und öffentliche API liefert ihn sicher aus", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const before = await request(h.base, "/api/content", { origin: null });
    assert.equal(before.status, 200);
    assert.match(before.data.content.landing_camp, /Zelt/);
    assert.equal(before.data.photoAlbum, null);

    const saved = await request(h.base, "/admin/api/content", {
      method: "PUT",
      headers: owner,
      body: {
        content: {
          landing_hero: '<p>Neu <strong>fett</strong><script>alert(1)</script></p>',
          landing_camp: '<h2>Camping 2027</h2><p onclick="evil()">Bitte <em>Zelt</em> mitbringen.</p><img src=x onerror=alert(1)><img src="https://example.com/halle.jpg" alt="Halle" onerror=alert(2)>',
          guests_welcome: '<p>Willkommen <a href="javascript:alert(1)">hier</a> <a href="https://example.com">Link</a></p>',
          unknown_key: "wird ignoriert",
        },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.content.landing_hero, "<p>Neu <strong>fett</strong></p>");
    assert.equal("unknown_key" in saved.data.content, false);

    const after = await request(h.base, "/api/content", { origin: null });
    assert.equal(after.data.content.landing_hero, "<p>Neu <strong>fett</strong></p>");
    assert.match(after.data.content.landing_camp, /<h2>Camping 2027<\/h2>/);
    assert.doesNotMatch(after.data.content.landing_camp, /script|onerror|onclick|src=x/i);
    assert.match(after.data.content.landing_camp, /<img src="https:\/\/example\.com\/halle\.jpg" alt="Halle" loading="lazy" decoding="async">/);
    assert.doesNotMatch(after.data.content.guests_welcome, /javascript:/i);
    assert.match(after.data.content.guests_welcome, /<a href="https:\/\/example\.com\/" target="_blank" rel="noopener noreferrer nofollow">Link<\/a>/);
    // Nicht gespeicherte Defaults bleiben öffentlich gesetzt
    assert.match(after.data.content.landing_disclaimer, /E-Mail-Code/);

    // Admin-API ohne Auth bleibt gesperrt; Gast-Origin-Schutz greift
    assert.equal((await request(h.base, "/admin/api/content", { origin: null })).status, 403);
    assert.equal(
      (await request(h.base, "/admin/api/content", { method: "PUT", headers: owner, origin: "https://evil.example", body: { content: {} } })).status,
      403,
    );
  } finally {
    await h.close();
  }
});

test("Fotoalbum-URL-Validierung akzeptiert nur https-Google-Links und speichert sie in Settings", async () => {
  assert.equal(validatePhotoAlbumUrl("https://photos.app.goo.gl/AbCdEf123456").ok, true);
  assert.equal(validatePhotoAlbumUrl("https://photos.google.com/share/AF1QipABC").ok, true);
  assert.equal(validatePhotoAlbumUrl("https://www.google.com/photos/share/xyz").ok, true);
  assert.equal(validatePhotoAlbumUrl("https://photos.app.goo.gl/AbCdEf123456#fragment").url, "https://photos.app.goo.gl/AbCdEf123456");
  assert.equal(validatePhotoAlbumUrl("https://photos.google.com/share/AF1?authuser=0").ok, true);
  assert.equal(validatePhotoAlbumUrl("https://photos.google.com/share/AF1?authuser=0\u0001").ok, false);
  assert.equal(validatePhotoAlbumUrl("https://photos.app.goo.gl/AbCdEf123456?x=1").ok, true);
  assert.equal(validatePhotoAlbumUrl("HTTPS://PHOTOS.APP.GOO.GL/AbCdEf123456").ok, true);
  assert.equal(validatePhotoAlbumUrl("https://Photos.Google.com/share/abc").ok, true);
  for (const bad of [
    "http://photos.app.goo.gl/abc",
    "https://evil.example/photos",
    "https://photos.app.goo.gl.evil.example/abc",
    "https://photos.app.goo.gl@evil.example/abc",
    "https://user:pass@photos.app.goo.gl/abc",
    "https://photos.app.goo.gl:8443/abc",
    "javascript:alert(1)",
    "https://www.google.com/search?q=x",
    "https://photos.app.goo.gl/",
    "https://photos.app.goo.gl/abc def",
  ]) {
    assert.equal(validatePhotoAlbumUrl(bad).ok, false, bad);
  }
  assert.deepEqual(validatePhotoAlbumUrl(""), { ok: true, url: null });
  assert.deepEqual(validatePhotoAlbumUrl(null), { ok: true, url: null });

  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const bad = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { url: "javascript:alert(1)" },
    });
    assert.equal(bad.status, 400);
    assert.equal((await request(h.base, "/api/content", { origin: null })).data.photoAlbum, null);

    const good = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { url: "https://photos.app.goo.gl/AbCdEf123456", title: "Seeten 2027 <script>" },
    });
    assert.equal(good.status, 200);
    assert.equal(good.data.photoAlbum.url, "https://photos.app.goo.gl/AbCdEf123456");
    const pub = await request(h.base, "/api/content", { origin: null });
    assert.equal(pub.data.photoAlbum.url, "https://photos.app.goo.gl/AbCdEf123456");
    assert.doesNotMatch(pub.data.photoAlbum.title, /<script>/);

    const cleared = await request(h.base, "/admin/api/photo-album", { method: "PUT", headers: owner, body: { url: "" } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.photoAlbum, null);
    assert.equal((await request(h.base, "/api/content", { origin: null })).data.photoAlbum, null);
  } finally {
    await h.close();
  }
});

test("Newsletter: Builder bereinigt HTML, Versanddersand batched mit Fehlerbericht, API loggt und auditiert", async () => {
  const built = buildNewsletterEmail({
    subject: "Hallo\r\nWelt",
    text: "Zeile 1\n\nZeile 2 <script>",
    html: '<p>Hi <strong>alle</strong></p><script>alert(1)</script><img src=x onerror=alert(1)>',
    eventName: "Seeten-Festival",
    recipientName: "Lena",
  });
  assert.equal(built.subject, "Hallo Welt");
  assert.match(built.html, /<strong>alle<\/strong>/);
  assert.doesNotMatch(built.html, /<script|onerror|<img/i);
  assert.match(built.text, /Hallo Lena/);

  const sent = [];
  const batchResult = await sendNewsletterEmail(
    { sendMail: async (mail) => { if (mail.to === "bad@example.com") throw new Error("Boom"); sent.push(mail); } },
    {
      subject: "Test",
      text: "Inhalt",
      recipients: ["good1@example.com", "bad@example.com", "good2@example.com", "good1@example.com"],
      batchSize: 2,
    },
  );
  assert.equal(batchResult.total, 3);
  assert.equal(batchResult.sent, 2);
  assert.equal(batchResult.failed, 1);
  assert.equal(batchResult.failures[0].to, "bad@example.com");
  assert.equal(sent.length, 2);
  assert.equal("code" in sent[0], false);

  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    // Zwei aktive Einladungen, eine widerrufen
    const a = await request(h.base, "/admin/api/invitations", { method: "POST", headers: owner, body: { email: "aktiv1@example.com", name: "A" } });
    const b = await request(h.base, "/admin/api/invitations", { method: "POST", headers: owner, body: { email: "aktiv2@example.com", name: "B" } });
    const c = await request(h.base, "/admin/api/invitations", { method: "POST", headers: owner, body: { email: "revoked@example.com" } });
    await request(h.base, `/admin/api/invitations/${c.data.invitation.id}/revoke`, { method: "POST", headers: owner, body: {} });
    assert.ok(a.data.invitation.id && b.data.invitation.id);

    const overview = await request(h.base, "/admin/api/newsletter", { headers: owner });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.recipientsCount, 2);
    assert.deepEqual(overview.data.recipients.map((r) => r.email).sort(), ["aktiv1@example.com", "aktiv2@example.com"]);

    const preview = await request(h.base, "/admin/api/newsletter/preview", {
      method: "POST",
      headers: owner,
      body: { subject: "News", text: "Text", html: "<p>Hi</p><script>x</script>" },
    });
    assert.equal(preview.status, 200);
    assert.doesNotMatch(preview.data.preview.html, /<script>/);
    assert.match(preview.data.preview.html, /<p>Hi<\/p>/);

    h.sentEmails.length = 0;
    const send = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: { subject: "Festival-Update", text: "Bitte Zelt mitbringen.", audience: "all" },
    });
    assert.equal(send.status, 200, JSON.stringify(send.data));
    assert.equal(send.data.ok, true);
    assert.equal(send.data.total, 2);
    assert.equal(send.data.sent, 2);
    assert.equal(send.data.failed, 0);
    assert.equal(h.sentEmails.length, 2);
    assert.deepEqual(h.sentEmails.map((mail) => mail.to).sort(), ["aktiv1@example.com", "aktiv2@example.com"]);
    assert.match(h.sentEmails[0].subject, /Festival-Update/);
    assert.equal("code" in h.sentEmails[0], false);

    const after = await request(h.base, "/admin/api/newsletter", { headers: owner });
    assert.equal(after.data.log.length, 1);
    assert.equal(after.data.log[0].sent_count, 2);
    const audit = await request(h.base, "/admin/api/audit", { headers: owner });
    assert.ok(audit.data.audit.some((entry) => entry.action === "newsletter_sent"));

    // Empfängerkreis "accepted" ist leer, weil niemand zugesagt hat
    const accepted = await request(h.base, "/admin/api/newsletter", { headers: owner, origin: null });
    assert.equal(accepted.status, 200);
    const emptySend = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: { subject: "Nur Zusagen", text: "Hi", audience: "accepted" },
    });
    assert.equal(emptySend.status, 400);
  } finally {
    await h.close();
  }
});

test("Answers, Todos-CRUD und Admin-from-registration mit Owner-Regel", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const guest = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "gast@example.com", name: "Gast" },
    });
    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "gast@example.com", code: guest.data.code },
    });
    assert.equal(login.status, 200);
    const guestCookie = cookieFrom(login.response);
    await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie: guestCookie,
      body: {
        displayName: "Lena Gast",
        guestsCount: 3,
        attendance: "zugesagt",
        camping: "wohnwagen",
        foodPreference: "vegan",
        foodNotes: "keine Nüsse",
        arrival: "Donnerstag",
        departure: "Sonntag",
        notes: "Bringe Salat",
        privacyAccepted: true,
      },
    });

    const answers = await request(h.base, "/admin/api/answers", { headers: owner });
    assert.equal(answers.status, 200);
    assert.equal(answers.data.total, 1);
    const entry = answers.data.answers[0];
    assert.equal(entry.email, "gast@example.com");
    assert.equal(entry.name, "Lena Gast");
    assert.equal(entry.attendance, "zugesagt");
    assert.equal(entry.camping, "wohnwagen");
    assert.equal(entry.foodPreference, "vegan");
    assert.equal(entry.foodNotes, "keine Nüsse");
    assert.equal(entry.guestsCount, 3);
    assert.equal(entry.notes, "Bringe Salat");
    assert.ok(entry.updatedAt);
    assert.ok(entry.lastLoginAt);

    // Todos CRUD
    const created = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Bier kaufen", assignee: "Max", due_date: "2027-07-20", priority: "high", details: "2 Kisten" },
    });
    assert.equal(created.status, 201);
    const todoId = created.data.todo.id;
    assert.equal(created.data.todo.status, "open");
    const list = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(list.data.todos.length, 1);
    assert.equal(list.data.todos[0].title, "Bier kaufen");
    const patched = await request(h.base, `/admin/api/todos/${todoId}`, {
      method: "PATCH",
      headers: owner,
      body: { status: "done", details: "erledigt" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.todo.status, "done");
    assert.equal(patched.data.todo.details, "erledigt");
    const invalid = await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "" } });
    assert.equal(invalid.status, 400);
    const deleted = await request(h.base, `/admin/api/todos/${todoId}`, { method: "DELETE", headers: owner });
    assert.equal(deleted.status, 200);
    assert.equal((await request(h.base, `/admin/api/todos/${todoId}`, { headers: owner })).status, 404);

    // from-registration: Nicht-Owner bekommt 403, unbekannter Gast 404
    await request(h.base, "/admin/api/admins", { method: "POST", headers: owner, body: { email: "helper@example.com" } });
    const helper = { "cf-access-jwt-assertion": adminToken({ pair, email: "helper@example.com" }) };
    const forbidden = await request(h.base, "/admin/api/admins/from-registration", {
      method: "POST",
      headers: helper,
      body: { email: "gast@example.com" },
    });
    assert.equal(forbidden.status, 403);
    const missing = await request(h.base, "/admin/api/admins/from-registration", {
      method: "POST",
      headers: owner,
      body: { email: "niemand@example.com" },
    });
    assert.equal(missing.status, 404);

    const promoted = await request(h.base, "/admin/api/admins/from-registration", {
      method: "POST",
      headers: owner,
      body: { invitationId: guest.data.invitation.id },
    });
    assert.equal(promoted.status, 201);
    assert.equal(promoted.data.email, "gast@example.com");
    const guestAsAdmin = await request(h.base, "/admin/api/me", {
      headers: { "cf-access-jwt-assertion": adminToken({ pair, email: "gast@example.com" }) },
    });
    assert.equal(guestAsAdmin.status, 200);
    assert.equal(guestAsAdmin.data.role, "admin");
    assert.equal(guestAsAdmin.data.isOwner, false);
  } finally {
    await h.close();
  }
});

test("Lokaler SQLite-Loader lädt alle Migrationen in Reihenfolge idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seeten-migrations-"));
  const dbPath = join(dir, "mig.sqlite");
  try {
    const first = openSqliteD1(dbPath);
    const tables1 = first.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => row.name);
    for (const expected of ["todos", "content_blocks", "newsletter_log", "settings"]) {
      assert.ok(tables1.includes(expected), `Tabelle ${expected} fehlt`);
    }
    first.close();
    // Erneutes Öffnen führt alle Migrationen erneut aus (IF NOT EXISTS)
    const second = openSqliteD1(dbPath);
    const tables2 = second.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(tables2, tables1);
    second.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
