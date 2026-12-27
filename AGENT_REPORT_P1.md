# AGENT_REPORT_P1 — Social Auth, Admin Render & Admin-Features

Worktree: `~/Projects/seeten-festival-p1`
Branch: `feat/social-auth-admin-render` (nicht committet, nicht gepusht)

## 1. Geänderte / neue Dateien

**Neue Dateien**
- `migrations/0002_admin_features.sql` — Tabellen `admin_sessions`, `oauth_states`, `admin_invite_tokens`, `todos`, `content_blocks`, `newsletter_log`.
- `src/google-oidc.mjs` — Google-OIDC-Authorization-Code-Flow (state, nonce, PKCE S256, ID-Token-JWKS/RS256, E-Mail/nonce/iss/aud/exp-Prüfung), Admin-Session-Cookie, Logout-Helfer, injizierbares `fetchImpl`/Verifier.
- `src/html-sanitizer.mjs` — serverseitiger Allowlist-Rich-Text-Sanitizer (keine DOM-Abhängigkeit, kein `style`, keine Event-Handler, sichere Links/Bilder).
- `src/photo-album.mjs` — URL-Validierung für Google-Fotos-Alben (nur https, `photos.app.goo.gl`, `photos.google.com`, `google.com/photos`).
- `test/admin-features.test.mjs` — Tests für Google-OIDC, State/Nonce/PKCE/Cookies, Sanitizing/XSS, Fotoalbum, Newsletter, Answers, Todos, Admin-from-registration, Admin-Einladungslink, Migrationen.
- `AGENT_REPORT_P1.md` — dieser Bericht.

**Geändert**
- `src/app.mjs` — neue öffentliche und Admin-Endpunkte, Google-OAuth-Routen, Admin-Auth über Google-Session **oder** Cloudflare Access, Newsletter-Batching, Content-/Album-/Answers-/Todos-/Admin-Logik, CSP `img-src 'self' data: https:`.
- `src/d1-store.mjs` — D1-Helfer für Admin-Sessions, OAuth-States, Admin-Invite-Tokens, Content-Blöcke, Newsletter-Empfänger/Log, Answers, Todos.
- `src/mailer.mjs` — `buildNewsletterBodyHtml`, `buildNewsletterEmail`, `sendNewsletterEmail`; gemeinsamer `sendMailMessage`-Pfad für Custom/Stalwart/Resend/Brevo/Cloudflare mit Batch- und Fehlerbericht.
- `src/sqlite-d1.mjs` — lädt alle `migrations/*.sql` sortiert in Reihenfolge.
- `server.mjs` — Google-OAuth-Konfiguration/Verifier und `fetchImpl`-Injektion für lokale Tests.
- `package.json` — neue `node --check`-Dateien und `test/admin-features.test.mjs` in `npm test`.
- `public/admin/index.html`, `public/admin/admin.js`, `public/festival.css` — Admin-Login-Hinweis mit Google-Button, Tabs „Inhalte & Fotos“, „Antworten“, „Todos“, „Newsletter“, WYSIWYG-Editor, Bild-URL-Einfügen, Todo-Board + Dialog, Newsletter-Vorschau/Versandhistorie, Owner-Formular „Gast zum Admin machen“.
- Hinweis: Auf `/admin` existiert zusätzlich zur Google-Anmeldung ein Endpunkt `POST /admin/api/admins/invite-link` (nur Owner) sowie `POST /admin/api/auth/invite`, über den ein Admin ohne Google-Konfiguration per Einmal-Link angemeldet werden kann.
- `public/index.html`, `public/landing.js` — öffentliche Content-Blöcke und optionales Fotoalbum.
- `public/anmeldung/index.html`, `public/anmeldung/anmeldung.js` — öffentliche Gäste-Content-Blöcke.
- `test/helpers.mjs` — Cookie-Helfer und Google-Testoptionen.
- `test/e2e.mjs` — `localhost:4173` als erlaubte Origin ergänzt (stabilisiert bestehenden E2E-Lauf).

## 2. API-Verträge (neu / erweitert)

### Öffentlich
- `GET /api/content`
  - Antwort `200`: `{ content: { landing_hero, landing_camp, landing_disclaimer, guests_welcome, guests_info }, photoAlbum: { url, title, updatedAt } | null }`
  - Inhalte sind serverseitig sanitized HTML-Strings.
- `GET /api/event` — unverändert.

### Admin-Authentifizierung
- `GET /admin/api/auth/google/start`
  - Ohne `Accept: application/json`: `302` zu Google mit Query `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email profile`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`, `prompt=select_account`; setzt HttpOnly-Cookie `seeten_oauth_csrf` (`SameSite=Lax`, `Path=/admin/api/auth/google`, in Produktion `Secure`).
  - Mit `Accept: application/json`: `200 { authorizationUrl, state, expiresAt }` + Cookie.
  - Rate-Limit: 20 Starts / 15 Min / IP. `503`, wenn `GOOGLE_OAUTH_CLIENT_ID` fehlt oder `GOOGLE_OAUTH_REDIRECT_URI` nicht zu `APP_ORIGIN` passt.
- `GET /admin/api/auth/google/callback?code=…&state=…`
  - Prüft State-Cookie-Bindung, Einmal-State, Token-Exchange mit PKCE `code_verifier`, RS256-ID-Token gegen Google-JWKS, `iss`, `aud`, `exp`, `nonce`, `sub`, `email`, `email_verified` und aktive Adminrolle in D1.
  - Erfolg (Browser): `302` auf `/admin?auth=ok`, setzt HttpOnly-Admin-Cookie `seeten_admin` (`SameSite=Lax`, `Path=/admin`, `Max-Age=8h`, in Produktion `Secure`), löscht State-Cookie. Es werden **keine** OAuth-Tokens gespeichert.
  - Erfolg (`Accept: application/json`): `200 { ok: true, email, role }` + Admin-Cookie.
  - Fehler: JSON `400 { error, reason }` (z. B. `denied`, `missing_params`, `missing_state_cookie`, `invalid_or_expired_state`, `state_cookie_mismatch`, `token_exchange_failed`, `no_id_token`, `id_token_nonce`, `id_token_audience`, `id_token_issuer`, `id_token_expired`, `id_token_signature`, `not_admin`) oder Redirect `/admin?authError=<reason>`.
- `POST /admin/api/auth/logout` — löscht serverseitige Admin-Session (falls Cookie vorhanden) und setzt Admin-Cookie zurück (`200 { ok: true }`). Origin-geschützt.
- `POST /admin/api/auth/invite` — Body `{ token }`; löst einen vom Owner erzeugten Einmal-Admin-Link ein und setzt eine 8h-Admin-Session. `200 { ok, email, role }`, sonst `400/401/403`.
- Admin-API akzeptiert weiterhin Cloudflare Access **oder** die Google-/Invite-Admin-Session. `/admin/api/me` liefert zusätzlich `authMethod`, `googleConfigured`, `mailProvider`.

### Inhalte & Bilder
- `GET /admin/api/content` → `200 { content, meta, keys }`
- `PUT /admin/api/content` — Body `{ content: { landing_hero, landing_camp, landing_disclaimer, guests_welcome, guests_info } }` (auch direkt als flaches Objekt möglich). Jeder Wert wird serverseitig mit Allowlist sanitized (max. 8.000 Zeichen); unbekannte Keys werden ignoriert. Antwort `200 { ok: true, content: {…sanitized…} }`.
- Erlaubte Rich-Text-Tags: `p`, `br`, `hr`, `ul`, `ol`, `li`, `h2`, `h3`, `h4`, `blockquote`, `pre`, `strong`, `b`, `em`, `i`, `u`, `s`, `a`, `code`, `span`, `sub`, `sup`, `small`, `mark`, `img`. Erlaubte Attribute: `a[href]` (nur `https:`, `http:`, `mailto:`, `/…`, `#…`; immer `target="_blank" rel="noopener noreferrer nofollow"`), `img[src]` (nur `https:` oder gleiche Origin `/…`, kein `data:`), `img[alt]`. `script`, `style`, `iframe`, `svg`, `object` etc. werden samt Inhalt entfernt. `style`-Attribute werden nie ausgegeben.
- Bild-URLs: Admin-UI fügt `https`-Bild-URLs in den Editor ein. Uploads in D1 wurden bewusst nicht implementiert (keine R2-/D1-Blob-Komplexität); UI weist darauf hin.

### Google-Fotos-Album
- `GET /admin/api/photo-album` → `200 { photoAlbum }`
- `PUT /admin/api/photo-album` — Body `{ url, title }` oder direkt String. Leerer Wert entfernt das Album. Nur `https://photos.app.goo.gl/…`, `https://photos.google.com/…`, `https://www.google.com/photos/…`; keine Credentials, kein abweichender Port, keine Leer-/Steuerzeichen, Fragment wird entfernt. `400` bei ungültiger URL. Antwort `200 { ok: true, photoAlbum }`.
- Öffentlich erscheint das Album nur, wenn gesetzt, in `GET /api/content.photoAlbum` und als Link-Karte auf der Landingpage.

### Antworten, Todos, Admin-Promotion
- `GET /admin/api/answers` → `200 { answers: [{ invitationId, email, name, invitationName, revokedAt, lastLoginAt, registrationId, attendance, camping, foodPreference, foodNotes, arrival, departure, guestsCount, notes, privacyAcceptedAt, createdAt, updatedAt }], total }` (nach E-Mail/Invitation gruppiert).
- `GET /admin/api/todos` → `200 { todos }`
- `POST /admin/api/todos` — Body `{ title*, assignee, due_date: "JJJJ-MM-TT"|null, status: open|doing|done, details, priority: low|medium|high|urgent }` → `201 { ok, todo }`.
- `GET /admin/api/todos/:id` → `200 { todo }` / `404`
- `PATCH /admin/api/todos/:id` — Teilfelder desselben Modells → `200 { ok, todo }` / `400/404`
- `DELETE /admin/api/todos/:id` → `200 { ok: true }` / `404`
- `POST /admin/api/admins/from-registration` — **nur Owner** (sonst `403`); Body `{ email }` oder `{ invitationId }`. Promotion nur, wenn eine aktive Invitation existiert (`404` sonst). Antwort `201 { ok, id, email, invitationId, reactivated }`.
- `POST /admin/api/admins/invite-link` — **nur Owner**; Body `{ email }` eines aktiven Admins. Antwort `201 { ok, email, token, expiresAt, path: "/admin?invite=<token>" }`. Token 15 Min gültig, einmalig, gehasht in D1.
- `DELETE /admin/api/admins/:id` — zusätzlich werden alle Admin-Sessions der Person serverseitig gelöscht.

### Newsletter
- `GET /admin/api/newsletter?audience=all|registered|accepted` → `200 { recipientsCount, recipients: [{ email, name }], log, mailProvider }`.
  - `all`: alle aktiven `invitations` (`revoked_at IS NULL`) mit E-Mail. `registered`: nur mit `last_login_at`. `accepted`: nur mit `registrations.attendance = 'zugesagt'`.
- `POST /admin/api/newsletter/preview` — Body `{ subject*, text, html?, audience?, recipientName? }` → `200 { ok: true, preview: { subject, text, html }, previewBodyHtml }`. HTML wird allowlist-sanitized; `previewBodyHtml` ist CSP-sicher ohne Inline-Styles.
- `POST /admin/api/newsletter/send` — Body `{ subject*, text*, html?, audience?, campaignId?, offset?, limit? }`. Startet eine Kampagne, versendet einen begrenzten Batch (max. 40 Empfänger/Request, Stalwart max. 12) über den bestehenden Mailer (Custom/Stalwart/Resend/Brevo/Cloudflare) und schreibt `newsletter_log` + Audit.
  - Antwort `200 { ok, partial, campaignId, newsletterId, provider, total, batchTotal, sent, failed, failures: [{ to, error }], audience, offset, nextOffset, remaining, done }`.
  - `503` ohne Mailprovider, `400` ohne Empfänger, `429` bei >10 Starts/10 Min pro Admin.
- `POST /admin/api/newsletter/continue` — gleicher Body mit `campaignId` + `offset`; nur für dieselbe Kampagne desselben Admins (`403` sonst). Das Admin-UI ruft Start und Fortsetzungen automatisch sequenziell bis `done`.
- Newsletter-HTML wird immer serverseitig sanitized; der Text-Versand ist Plaintext-Fallback und enthält keinen Code/Token.

## 3. Datenmodell / Migration

`migrations/0002_admin_features.sql` legt an:
- `admin_sessions(token_hash PK, admin_id FK, email, auth_method, expires_at, created_at, last_seen_at)`
- `oauth_states(state_hash PK, csrf_hash, nonce, code_verifier, redirect_uri, created_at, expires_at, consumed_at)`
- `admin_invite_tokens(token_hash PK, email, expires_at, consumed_at, created_by, created_at)`
- `todos(id PK, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at)`
- `content_blocks(content_key PK, value_html, updated_by, updated_at)`
- `newsletter_log(id PK, subject, body_text, body_html, recipients_total, sent_count, failed_count, failed_recipients, provider, sent_by, created_at)`

Settings werden weiter in `settings` gespeichert: `photo_album` (`{ url, title, updatedAt }`), `newsletter-campaign:<id>` (Owner-Bindung für Fortsetzungen). `src/sqlite-d1.mjs` lädt alle `migrations/*.sql` alphabetisch/idempotent.

## 4. Sicherheit / Annahmen

- Keine OAuth-Tokens, Session-Tokens oder Admin-Tokens in `localStorage`; Admin-Session ist serverseitig gehasht (HMAC-SHA256) in D1 und per HttpOnly-Cookie gebunden.
- `secureCookies` steuert `Secure` (Produktion `COOKIE_SECURE=true`). `seeten_admin` nutzt `Path=/admin` und bewusst kein `__Host-`-Präfix (erfordert `Path=/`).
- Cloudflare Access bleibt unverändert als zweiter Auth-Pfad aktiv.
- Newsletter „alle angemeldeten“ = alle aktiven `invitations` mit E-Mail (`revoked_at IS NULL`); `registered`/`accepted` sind optionale Filter.
- Kein Bild-Upload; nur sichere `https`-Bild-URLs in Content-Blöcken (CSP `img-src 'self' data: https:`). D1/R2-Blobs wurden nicht eingeführt.
- Newsletter-Versand ist batchweise (Worker-Subrequest-Limit); bei Fehlern wird der Versand nicht automatisch wiederholt, die Ergebnisliste/Historie weist Fehler aus.

## 5. Tests & Checks

Ausgeführt im Worktree:
- `npm run check` → Syntaxchecks + 26 Tests, **26 pass, 0 fail**.
- `npm run test:e2e` → 1 Browser-Test, **1 pass, 0 fail**.
- Zusätzlicher manueller Playwright-Smoke über Admin-UI: Editor-Toolbar (7 Buttons), Content speichern (inkl. https-Bild-URL), Fotoalbum ungültig/valid, Todo-Karte + Dialog, Newsletter-Vorschau ohne CSP-Verstoß, mobiles 390px ohne Overflow, Landingpage zeigt gespeichertes Album und Hero-Text.

## 6. Offene Annahmen / Deployment-Hinweise

- Google-OAuth-Client in Google Cloud Console als „Webanwendung“ anlegen; autorisierte Redirect-URI muss exakt `GOOGLE_OAUTH_REDIRECT_URI` bzw. `APP_ORIGIN + /admin/api/auth/google/callback` entsprechen.
- Neue Worker-Variablen/Secrets: `GOOGLE_OAUTH_CLIENT_ID` (Var/Secret), `GOOGLE_OAUTH_CLIENT_SECRET` (Secret, bei Google-Web-Client i. d. R. erforderlich), optional `GOOGLE_OAUTH_REDIRECT_URI`.
- Cloudflare-Access-Schutz von `/admin` und `/admin/api/*` muss für den Google-Redirect ergänzt werden: `/admin` und `/admin/api/auth/google/*` müssen ohne Cloudflare-Access-JWT erreichbar sein, damit der Google-Login starten und zurückkehren kann. `/admin/api/*` (außer `/auth/google/*`) bleibt durch Cloudflare Access und zusätzlich durch die App-Rollenprüfung geschützt.
- Migration vor Deployment anwenden: `cf d1 migrations apply 389dc772-4ab6-40d3-95ef-59d834baee87 --dir migrations`.
- Kein Commit/Push durchgeführt.
