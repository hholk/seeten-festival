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
    assert.match(after.data.content.landing_disclaimer, /private Feier/);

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
      body: { photoAlbumUrl: "javascript:alert(1)" },
    });
    assert.equal(bad.status, 400);
    // Leeres Objekt darf ein gespeichertes Album nicht stillschweigend löschen.
    const missingField = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: {},
    });
    assert.equal(missingField.status, 400);
    assert.equal((await request(h.base, "/api/content", { origin: null })).data.photoAlbum, null);

    const good = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { photoAlbumUrl: "https://photos.app.goo.gl/AbCdEf123456", title: "Seeten 2027 <script>" },
    });
    assert.equal(good.status, 200);
    assert.equal(good.data.photoAlbum.url, "https://photos.app.goo.gl/AbCdEf123456");
    const pub = await request(h.base, "/api/content", { origin: null });
    assert.equal(pub.data.photoAlbum.url, "https://photos.app.goo.gl/AbCdEf123456");
    assert.doesNotMatch(pub.data.photoAlbum.title, /<script>/);

    // Erneutes leeres Objekt lässt das gespeicherte Album unangetastet.
    const emptyAgain = await request(h.base, "/admin/api/photo-album", { method: "PUT", headers: owner, body: {} });
    assert.equal(emptyAgain.status, 400);
    assert.equal((await request(h.base, "/api/content", { origin: null })).data.photoAlbum.url, "https://photos.app.goo.gl/AbCdEf123456");

    const cleared = await request(h.base, "/admin/api/photo-album", { method: "PUT", headers: owner, body: { photoAlbumUrl: "" } });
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

test("privacyAccepted wird strikt geprüft: Zeichenkette \"false\" und truthy Strings reichen nicht", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "privacy@example.com" },
    });
    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "privacy@example.com", code: created.data.code },
    });
    const cookie = cookieFrom(login.response);

    for (const truthy of ["false", "true", "1", 1, "yes", {}]) {
      const rejected = await request(h.base, "/api/me/registration", {
        method: "PUT",
        cookie,
        body: { displayName: "Strict", attendance: "zugesagt", privacyAccepted: truthy },
      });
      assert.equal(rejected.status, 400, `privacyAccepted=${JSON.stringify(truthy)} darf nicht akzeptiert werden`);
    }
    const registration = await h.server.appDb
      .prepare("SELECT privacy_accepted_at FROM registrations WHERE invitation_id = ?")
      .bind(created.data.invitation.id)
      .first();
    assert.equal(registration.privacy_accepted_at, null);

    const accepted = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: { displayName: "Strict", attendance: "zugesagt", privacyAccepted: true },
    });
    assert.equal(accepted.status, 200);
    assert.ok(accepted.data.registration.privacy_accepted_at);

    // Nach einmaliger Zustimmung darf ohne Flag aktualisiert werden; ein String "false" überschreibt nichts.
    const update = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: { displayName: "Strict 2", attendance: "zugesagt", privacyAccepted: "false" },
    });
    assert.equal(update.status, 200);
    assert.ok(update.data.registration.privacy_accepted_at);
    assert.equal(update.data.registration.display_name, "Strict 2");
  } finally {
    await h.close();
  }
});

test("Rollover-Daten werden bei Einladungen und Todos abgelehnt", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    for (const invalid of ["2026-02-31", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10"]) {
      const invitation = await request(h.base, "/admin/api/invitations", {
        method: "POST",
        headers: owner,
        body: { email: `date-${invalid}@example.com`, expiresAt: invalid },
      });
      assert.equal(invitation.status, 400, `expiresAt ${invalid} muss abgelehnt werden`);

      const todo = await request(h.base, "/admin/api/todos", {
        method: "POST",
        headers: owner,
        body: { title: "Datumstest", due_date: invalid },
      });
      assert.equal(todo.status, 400, `due_date ${invalid} muss abgelehnt werden`);
    }
    // Gültige Daten (inkl. Schaltjahr 2028) bleiben erlaubt.
    const leap = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Schaltjahr", due_date: "2028-02-29" },
    });
    assert.equal(leap.status, 201);
    assert.equal(leap.data.todo.due_date, "2028-02-29");
    const invitation = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "date-ok@example.com", expiresAt: "2027-07-29" },
    });
    assert.equal(invitation.status, 201);
    assert.equal(invitation.data.invitation.email, "date-ok@example.com");
  } finally {
    await h.close();
  }
});

test("OTP-Login wird abgelehnt, sobald die Einladung abgelaufen ist", async () => {
  let clock = Date.parse("2026-12-27T12:00:00.000Z");
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier, now: () => clock });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "expired@example.com", expiresAt: "2026-12-26" },
    });
    assert.equal(created.status, 201);
    assert.ok(created.data.invitation.id);
    assert.equal(created.data.invitation.id.length > 0, true);

    const reqCode = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "expired@example.com" },
    });
    assert.equal(reqCode.status, 200);
    assert.equal(h.sentEmails.length, 1);

    // OTP ist noch 15 Minuten gültig, die Einladung ist aber bereits am Vortag abgelaufen.
    const captured = h.sentEmails[0].code;
    clock += 60 * 1000;
    const rejected = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "expired@example.com", code: captured },
    });
    assert.equal(rejected.status, 401);
    assert.equal(cookieFrom(rejected.response), "");

    // Einladungscode funktioniert nach Ablauf ebenfalls nicht mehr.
    const inviteRejected = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "expired@example.com", code: created.data.code },
    });
    assert.equal(inviteRejected.status, 401);

    // Einladung, die erst am aktuellen Tag (23:59:59.999Z) abläuft, bleibt für OTP-Login gültig.
    const fresh = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "active@example.com", expiresAt: "2026-12-27" },
    });
    const freshReq = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "active@example.com" },
    });
    assert.equal(freshReq.status, 200);
    const freshCode = h.sentEmails[h.sentEmails.length - 1].code;
    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "active@example.com", code: freshCode },
    });
    assert.equal(login.status, 200);
    assert.match(cookieFrom(login.response), /^seeten_session=/);
    assert.ok(fresh.data.invitation.id);

    // Einladung ohne Ablaufdatum bleibt für OTP-Logins nutzbar.
    const forever = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email: "forever@example.com" },
    });
    const foreverReq = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "forever@example.com" },
    });
    assert.equal(foreverReq.status, 200);
    const foreverCode = h.sentEmails[h.sentEmails.length - 1].code;
    const foreverLogin = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "forever@example.com", code: foreverCode },
    });
    assert.equal(foreverLogin.status, 200);
    assert.match(cookieFrom(foreverLogin.response), /^seeten_session=/);
    assert.ok(forever.data.invitation.id);
  } finally {
    await h.close();
  }
});

test("consumeLoginCode ist atomar und neue Codes invalidieren ältere", async () => {
  const h = await makeHarness({ sendMail: false });
  try {
    const db = h.server.appDb;
    const { createLoginCode, consumeLoginCode, findActiveLoginCodes } = await import("../src/d1-store.mjs");
    const now = Date.parse("2026-12-27T12:00:00.000Z");
    const expires = new Date(now + 15 * 60 * 1000).toISOString();
    const firstId = await createLoginCode(db, { email: "otp@example.com", codeHash: "hash-1", expiresAt: expires }, now);
    const secondId = await createLoginCode(db, { email: "otp@example.com", codeHash: "hash-2", expiresAt: expires }, now + 1000);
    const active = await findActiveLoginCodes(db, "otp@example.com", now + 2000);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, secondId);
    assert.equal(await consumeLoginCode(db, firstId, now + 3000), false);
    assert.equal(await consumeLoginCode(db, secondId, now + 3000), true);
    assert.equal(await consumeLoginCode(db, secondId, now + 4000), false);
  } finally {
    await h.close();
  }
});

test("Mailer: Resend/Brevo-Fetch-Fehler werden als { ok: false } zurückgegeben", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError("network down");
  };
  try {
    const resend = await sendNewsletterEmail(
      { RESEND_API_KEY: "re_test" },
      { subject: "Test", text: "Inhalt", recipients: ["a@example.com"] },
    );
    assert.equal(resend.ok, false);
    assert.equal(resend.sent, 0);
    assert.equal(resend.failed, 1);
    assert.match(resend.failures[0].error, /network down/);

    const brevo = await sendNewsletterEmail(
      { BREVO_API_KEY: "xkeysib-test" },
      { subject: "Test", text: "Inhalt", recipients: ["a@example.com"] },
    );
    assert.equal(brevo.ok, false);
    assert.equal(brevo.failed, 1);
    assert.match(brevo.failures[0].error, /network down/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("touchSession schreibt last_seen_at höchstens alle 5 Minuten", async () => {
  const h = await makeHarness({ sendMail: false });
  try {
    const db = h.server.appDb;
    const { createSession, touchSession } = await import("../src/d1-store.mjs");
    const t0 = Date.parse("2026-12-27T12:00:00.000Z");
    // Foreign key auf invitations: Zeile direkt anlegen
    await db
      .prepare(
        "INSERT INTO invitations (id, email, code_issued_at, created_by, created_at, updated_at) VALUES ('inv-1','touch@example.com',?,'self',?,?)",
      )
      .bind(new Date(t0).toISOString(), new Date(t0).toISOString(), new Date(t0).toISOString())
      .run();
    await createSession(db, "hash-touch", "inv-1", new Date(t0 + 86400000).toISOString(), t0);
    const read = async () => (await db.prepare("SELECT last_seen_at FROM sessions WHERE token_hash = 'hash-touch'").first()).last_seen_at;
    assert.equal(await read(), new Date(t0).toISOString());
    await touchSession(db, "hash-touch", t0 + 60 * 1000);
    assert.equal(await read(), new Date(t0).toISOString());
    await touchSession(db, "hash-touch", t0 + 4 * 60 * 1000);
    assert.equal(await read(), new Date(t0).toISOString());
    await touchSession(db, "hash-touch", t0 + 5 * 60 * 1000 + 1);
    assert.equal(await read(), new Date(t0 + 5 * 60 * 1000 + 1).toISOString());
    await touchSession(db, "hash-touch", t0 + 6 * 60 * 1000);
    assert.equal(await read(), new Date(t0 + 5 * 60 * 1000 + 1).toISOString());
  } finally {
    await h.close();
  }
});

test("Footer: OTP- und Einladungsmails nutzen die konfigurierte APP_ORIGIN statt des Host-Headers", async () => {
  const { verifier, pair } = createVerifier();
  const sentEmails = [];
  const { createApp } = await import("../server.mjs");
  const dir = await mkdtemp(join(tmpdir(), "seeten-origin-"));
  const app = createApp({
    databasePath: join(dir, "o.sqlite"),
    sessionSecret: "origin-session-secret-0123456789abcdef0123456789",
    codePepper: "origin-code-pepper-0123456789abcdef0123456789",
    adminEmail: "owner@example.test",
    cfVerifier: verifier,
    allowedOrigins: ["https://seeten.example.com/", "https://www.seeten.example.com///"],
    sendMail: async (mail) => { sentEmails.push(mail); },
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    const reqCode = await request(base, "/api/auth/request-code", {
      method: "POST",
      origin: "https://seeten.example.com",
      body: { email: "origin@example.com" },
    });
    assert.equal(reqCode.status, 200);
    assert.match(sentEmails[0].html, /https:\/\/seeten\.example\.com\/anmeldung/);
    assert.doesNotMatch(sentEmails[0].html, /127\.0\.0\.1/);

    // Zweite erlaubte Origin mit Slash-Varianten wird beim Origin-Matching normalisiert.
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = await request(base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      origin: "https://www.seeten.example.com",
      body: { email: "origin-invite@example.com", sendEmail: true },
    });
    assert.equal(created.status, 201);
    assert.equal(sentEmails.length, 2);
    assert.match(sentEmails[1].html, /https:\/\/seeten\.example\.com\/anmeldung/);
    assert.doesNotMatch(sentEmails[1].html, /127\.0\.0\.1/);

    const rejected = await request(base, "/api/auth/request-code", {
      method: "POST",
      origin: "https://evil.example.com",
      body: { email: "origin@example.com" },
    });
    assert.equal(rejected.status, 403);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Streaming-Body-Limit lehnt zu große Anfragen mit 413 ab", async () => {
  const h = await makeHarness({ sendMail: false });
  try {
    // Chunked ohne Content-Length: Limit muss beim Lesen der Chunks greifen, nicht erst am Ende.
    const http = await import("node:http");
    const { port } = h;
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/auth/request-code",
          method: "POST",
          headers: { "content-type": "application/json", origin: TEST_ORIGIN, "transfer-encoding": "chunked" },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.write("{");
      // Viele kleine Chunks, die zusammen die 64-KiB-Grenze überschreiten.
      for (let i = 0; i < 70; i += 1) req.write("x".repeat(1024));
      req.end("}");
    });
    assert.equal(response.status, 413);
    assert.match(response.body, /zu groß/);
    const small = await request(h.base, "/api/auth/request-code", {
      method: "POST",
      body: { email: "small@example.com" },
    });
    assert.equal(small.status, 503); // kein Mailprovider, aber Request wurde normal verarbeitet
  } finally {
    await h.close();
  }
});

test("Admin-Content: Roh-HTML-Länge > 16000 wird mit 413 abgelehnt, bevor gekürzt wird", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const raw = "<p>" + "a".repeat(9000) + "</p><script>" + "b".repeat(9000) + "</script>";
    const response = await request(h.base, "/admin/api/content", {
      method: "PUT",
      headers: owner,
      body: { content: { landing_hero: raw } },
    });
    assert.equal(response.status, 413);
    const underLimit = await request(h.base, "/admin/api/content", {
      method: "PUT",
      headers: owner,
      body: { content: { landing_hero: "<p>" + "a".repeat(100) + "</p>" } },
    });
    assert.equal(underLimit.status, 200);
  } finally {
    await h.close();
  }
});

test("Öffentliche Inhalte übernehmen Event-Claim/Hinweis, solange kein WYSIWYG-Override gesetzt ist", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const updated = await request(h.base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: {
        name: "Seeten-Festival",
        claim: "Sommer. Wiese. Freunde.",
        dates: "29. Juli – 1. August 2027",
        location: "Remseder Straße 21, 49196 Bad Laer",
        locationDetail: "Linker Teil der Halle",
        publicNote: "Eigener Hinweis aus den Festivaldaten.",
        description: "Beschreibung",
        privateInfo: "",
        contactEmail: "",
        registrationOpen: true,
        invitationOnly: false,
      },
    });
    assert.equal(updated.status, 200);
    const content = await request(h.base, "/api/content");
    assert.equal(content.status, 200);
    assert.equal(content.data.content.landing_hero, "Sommer. Wiese. Freunde.");
    assert.equal(content.data.content.landing_disclaimer, "Eigener Hinweis aus den Festivaldaten.");
  } finally {
    await h.close();
  }
});

test("Fotoalbum-Titel bewahrt Sonderzeichen (&) über mehrere Speicherzyklen und entfernt Script-Blöcke", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const save1 = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { photoAlbumUrl: "https://photos.app.goo.gl/abc123", title: "Seeten & Gäste" },
    });
    assert.equal(save1.status, 200);
    assert.equal(save1.data.photoAlbum.title, "Seeten & Gäste");

    const save2 = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { photoAlbumUrl: "https://photos.app.goo.gl/abc123", title: save1.data.photoAlbum.title },
    });
    assert.equal(save2.status, 200);
    assert.equal(save2.data.photoAlbum.title, "Seeten & Gäste");

    const scriptSave = await request(h.base, "/admin/api/photo-album", {
      method: "PUT",
      headers: owner,
      body: { photoAlbumUrl: "https://photos.app.goo.gl/abc123", title: "<script>alert(1)</script>Seeten" },
    });
    assert.equal(scriptSave.status, 200);
    assert.equal(scriptSave.data.photoAlbum.title, "Seeten");
  } finally {
    await h.close();
  }
});

test("Newsletter: Anmeldung abonniert, Abmeldelink und Admin-Verwaltung wirken auf die Empfänger", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
  const recipients = async () =>
    (await request(h.base, "/admin/api/newsletter", { headers: owner })).data.recipients.map((r) => r.email);
  try {
    await request(h.base, "/api/auth/request-code", { method: "POST", body: { email: "abo@example.com" } });
    await request(h.base, "/api/auth/login", { method: "POST", body: { email: "abo@example.com", code: h.sentEmails[0].code } });
    const added = await request(h.base, "/admin/api/subscribers", { method: "POST", headers: owner, body: { email: "neu@example.com" } });
    assert.equal(added.status, 201);
    assert.deepEqual((await recipients()).sort(), ["abo@example.com", "neu@example.com"]);

    await request(h.base, "/admin/api/newsletter/send", { method: "POST", headers: owner, body: { subject: "Hallo", text: "Bald geht es los" } });
    const mail = h.sentEmails.find((m) => m.to === "abo@example.com" && m.subject === "Hallo");
    const link = new URLSearchParams(mail.text.match(/abmelden#(\S+)/)[1]);
    const forged = await request(h.base, "/api/newsletter/unsubscribe", { method: "POST", body: { id: link.get("id"), token: "x" } });
    assert.equal(forged.status, 400);
    const done = await request(h.base, "/api/newsletter/unsubscribe", { method: "POST", body: Object.fromEntries(link) });
    assert.equal(done.status, 200);
    assert.deepEqual(await recipients(), ["neu@example.com"]);
    const again = await request(h.base, "/admin/api/subscribers", { method: "POST", headers: owner, body: { email: "abo@example.com" } });
    assert.equal(again.status, 409);

    const list = await request(h.base, "/admin/api/subscribers", { headers: owner });
    const neu = list.data.subscribers.find((s) => s.email === "neu@example.com");
    await request(h.base, `/admin/api/subscribers/${neu.id}`, { method: "DELETE", headers: owner });
    assert.deepEqual(await recipients(), []);
  } finally {
    await h.close();
  }
});

test("Todo-Board: Listen-CRUD verschiebt Karten beim Löschen und nummeriert neu", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const initial = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data.lists.map((list) => [list.id, list.title]), [["open", "Offen"], ["doing", "In Arbeit"], ["done", "Erledigt"]]);
    assert.ok(initial.data.labels.includes("important"));

    const createdList = await request(h.base, "/admin/api/todo-lists", {
      method: "POST",
      headers: owner,
      body: { title: "  Bühne & Technik  " },
    });
    assert.equal(createdList.status, 201);
    const listId = createdList.data.list.id;
    assert.equal(createdList.data.list.title, "Bühne & Technik");

    const card = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Mikrofone prüfen", status: listId },
    });
    assert.equal(card.status, 201);
    assert.equal(card.data.todo.status, listId);

    const renamed = await request(h.base, `/admin/api/todo-lists/${listId}`, {
      method: "PATCH",
      headers: owner,
      body: { title: "Technik" },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.list.title, "Technik");

    // Nach links verschieben: Position wird persistiert und die Reihenfolge bleibt stabil.
    const movedList = await request(h.base, `/admin/api/todo-lists/${listId}`, {
      method: "PATCH",
      headers: owner,
      body: { position: 1 },
    });
    assert.equal(movedList.status, 200);
    const afterMove = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(afterMove.data.lists.map((list) => list.id), ["open", listId, "doing", "done"]);

    const deleted = await request(h.base, `/admin/api/todo-lists/${listId}`, { method: "DELETE", headers: owner });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.movedCards, 1);
    assert.equal(deleted.data.targetListId, "open");
    const afterDelete = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(afterDelete.data.lists.map((list) => list.id), ["open", "doing", "done"]);
    assert.equal(afterDelete.data.todos.length, 1);
    assert.equal(afterDelete.data.todos[0].status, "open");
    assert.equal(afterDelete.data.todos[0].title, "Mikrofone prüfen");

    // Letzte Liste darf nicht gelöscht werden.
    for (const id of ["doing", "done"]) {
      assert.equal((await request(h.base, `/admin/api/todo-lists/${id}`, { method: "DELETE", headers: owner })).status, 200);
    }
    const last = await request(h.base, "/admin/api/todo-lists/open", { method: "DELETE", headers: owner });
    assert.equal(last.status, 400);

    // Validierung: leerer Name, unbekannte Liste, falscher Typ.
    assert.equal((await request(h.base, "/admin/api/todo-lists", { method: "POST", headers: owner, body: { title: " " } })).status, 400);
    assert.equal((await request(h.base, "/admin/api/todo-lists", { method: "POST", headers: owner, body: { title: "x".repeat(200) } })).data.list.title.length, 60);
    assert.equal((await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Geist", status: "gibt-es-nicht" } })).status, 400);
    assert.equal((await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Kaputt", labels: ["hacker"] } })).status, 400);
    assert.equal((await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Kaputt", priority: "extreme" } })).status, 400);
  } finally {
    await h.close();
  }
});

test("Todo-Board: Verschieben, Reihenfolge, Labels und Checkliste werden persistiert", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const a = await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "A" } });
    const b = await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "B" } });
    const c = await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "C" } });
    assert.deepEqual([a.data.todo.position, b.data.todo.position, c.data.todo.position], [0, 1, 2]);

    // B nach oben in Offen verschieben.
    const reordered = await request(h.base, `/admin/api/todos/${b.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { position: 0 },
    });
    assert.equal(reordered.status, 200);
    assert.equal(reordered.data.todo.position, 0);
    let listing = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(listing.data.todos.filter((todo) => todo.status === "open").map((todo) => todo.title), ["B", "A", "C"]);

    // A nach In Arbeit an Position 0, Labels und Checkliste dazu.
    const withExtras = await request(h.base, `/admin/api/todos/${a.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: {
        status: "doing",
        position: 0,
        labels: ["important", "food", "important"],
        checklist: [
          { text: "  Einkauf  ", done: true },
          { text: "Kochen", done: false },
        ],
      },
    });
    assert.equal(withExtras.status, 200);
    assert.deepEqual(withExtras.data.todo.labels, ["important", "food"]);
    assert.deepEqual(withExtras.data.todo.checklist.map((item) => [item.text, item.done]), [["Einkauf", true], ["Kochen", false]]);
    const firstChecklistId = withExtras.data.todo.checklist[0].id;

    // C in dieselbe Liste an Position 1 einschieben: A, C; alte Liste bleibt B.
    await request(h.base, `/admin/api/todos/${c.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { status: "doing", position: 1 },
    });
    listing = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(listing.data.todos.filter((todo) => todo.status === "doing").map((todo) => todo.title), ["A", "C"]);
    assert.deepEqual(listing.data.todos.filter((todo) => todo.status === "open").map((todo) => [todo.title, todo.position]), [["B", 0]]);

    // Checkliste aktualisieren: erster Punkt bleibt (ID stabil), zweiter gelöscht, dritter neu.
    const updated = await request(h.base, `/admin/api/todos/${a.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { checklist: [{ id: firstChecklistId, text: "Einkauf", done: false }, { text: "Tisch decken", done: true }] },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.todo.checklist.length, 2);
    assert.equal(updated.data.todo.checklist[0].id, firstChecklistId);
    assert.equal(updated.data.todo.checklist[0].done, false);
    assert.equal(updated.data.todo.checklist[1].text, "Tisch decken");

    // Ungültige Eingaben werden abgelehnt, ohne den Bestand zu verändern.
    const badChecklist = await request(h.base, `/admin/api/todos/${a.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { checklist: "keine Liste" },
    });
    assert.equal(badChecklist.status, 400);
    const emptyItem = await request(h.base, `/admin/api/todos/${a.data.todo.id}`, {
      method: "PATCH",
      headers: owner,
      body: { checklist: [{ text: "   " }] },
    });
    assert.equal(emptyItem.status, 400);

    // Karte löschen entfernt auch die Checklisten-Einträge und lässt Geschwister lückenlos zurück.
    await request(h.base, `/admin/api/todos/${a.data.todo.id}`, { method: "DELETE", headers: owner });
    listing = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(listing.data.todos.filter((todo) => todo.status === "doing").map((todo) => [todo.title, todo.position]), [["C", 0]]);
    const remaining = await h.server.appDb
      .prepare("SELECT COUNT(*) AS count FROM todo_checklist_items WHERE todo_id = ?")
      .bind(a.data.todo.id)
      .first();
    assert.equal(Number(remaining.count), 0);

    // Audit-Log dokumentiert Anlegen und Löschen.
    const audit = await request(h.base, "/admin/api/audit", { headers: owner });
    assert.equal(audit.status, 200);
    const actions = (audit.data.audit || []).map((entry) => entry.action);
    assert.ok(actions.includes("todo_created"));
    assert.ok(actions.includes("todo_deleted"));
  } finally {
    await h.close();
  }
});

test("Migration 0004 erhält bestehende Todo-Karten und entfernt den Status-CHECK", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seeten-todo-migration-"));
  const dbPath = join(dir, "legacy.sqlite");
  try {
    // Datenbank auf Stand vor 0004 bringen.
    const { DatabaseSync } = await import("node:sqlite");
    const { readFileSync } = await import("node:fs");
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON");
    raw.exec("CREATE TABLE local_migrations (name TEXT PRIMARY KEY)");
    for (const name of ["0001_init.sql", "0002_admin_features.sql", "0003_party_newsletter.sql"]) {
      raw.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
      raw.prepare("INSERT INTO local_migrations (name) VALUES (?)").run(name);
    }
    const insert = raw.prepare(
      "INSERT INTO todos (id, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("11111111-1111-4111-8111-111111111111", "Alt offen", "Max", null, "open", "Details", "high", "owner@example.test", "2026-01-01T10:00:00.000Z", "2026-01-01T10:00:00.000Z");
    insert.run("22222222-2222-4222-8222-222222222222", "Alt erledigt", "", "2026-02-01", "done", "", "low", "owner@example.test", "2026-01-02T10:00:00.000Z", "2026-01-02T10:00:00.000Z");
    // Der alte CHECK lehnt fremde Statuswerte ab.
    assert.throws(() => insert.run("33333333-3333-4333-8333-333333333333", "Alt kaputt", "", null, "custom", "", "medium", "x", "2026-01-03", "2026-01-03"));
    raw.close();

    const migrated = openSqliteD1(dbPath);
    const lists = migrated.sqlite.prepare("SELECT id, title, position FROM todo_lists ORDER BY position").all();
    assert.deepEqual(lists.map((list) => list.id), ["open", "doing", "done"]);
    const rows = migrated.sqlite.prepare("SELECT id, title, assignee, due_date, status, details, priority, labels, position FROM todos ORDER BY created_at").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].title, "Alt offen");
    assert.equal(rows[0].assignee, "Max");
    assert.equal(rows[0].priority, "high");
    assert.equal(rows[0].status, "open");
    assert.equal(rows[0].labels, "[]");
    assert.equal(rows[1].title, "Alt erledigt");
    assert.equal(rows[1].status, "done");
    assert.equal(rows[1].due_date, "2026-02-01");

    // Neuer Status ist ohne CHECK erlaubt, aber nur für existierende Listen (Trigger-Invariante).
    migrated.sqlite
      .prepare("INSERT INTO todo_lists (id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("list-xyz", "Neu", 3, "2026-01-04", "2026-01-04");
    migrated.sqlite
      .prepare("INSERT INTO todos (id, title, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("44444444-4444-4444-8444-444444444444", "Neu", "list-xyz", "owner@example.test", "2026-01-04", "2026-01-04");
    const count = migrated.sqlite.prepare("SELECT COUNT(*) AS count FROM todos").get();
    assert.equal(Number(count.count), 3);
    migrated.close();

    // Erneutes Öffnen führt 0004 nicht noch einmal aus.
    const again = openSqliteD1(dbPath);
    assert.equal(Number(again.sqlite.prepare("SELECT COUNT(*) AS count FROM todos").get().count), 3);
    assert.equal(Number(again.sqlite.prepare("SELECT COUNT(*) AS count FROM local_migrations").get().count), 10);
    const revision = again.sqlite.prepare("SELECT revision FROM todos LIMIT 1").get();
    assert.equal(Number(revision.revision), 1);
    again.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
