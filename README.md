# Seeten-Festival

Öffentliche Landingpage, geschützte E-Mail-Code-Anmeldung und Admin-Leitstand für das private **Seeten-Festival** (**Donnerstag, 29. Juli – Sonntag, 1. August 2027**, **Remseder Straße 21, 49196 Bad Laer**, linker Teil der Halle).

- **Live:** [seeten-festival.hholk.de](https://seeten-festival.hholk.de)
- **Anmeldung:** [seeten-festival.hholk.de/anmeldung](https://seeten-festival.hholk.de/anmeldung)
- **Admin:** [seeten-festival.hholk.de/admin](https://seeten-festival.hholk.de/admin) (Cloudflare Access)

## Architektur (Cloudflare Free Tier)

- **Cloudflare Workers + Static Assets** (`src/worker.mjs`, `public/`) — statische Dateien unbegrenzt kostenlos, bis 100.000 API-Requests/Tag frei.
- **Cloudflare D1 (EU)** (`migrations/0001_init.sql`, `src/d1-store.mjs`) — SQLite am Edge (5 Mio. Reads/Tag, 100.000 Writes/Tag, 5 GB Speicher frei).
- **E-Mail-Code-Anmeldung** (`src/mailer.mjs`) — 6-stellige, 15 Minuten gültige Einmalcodes per Resend (`RESEND_API_KEY`), Brevo (`BREVO_API_KEY`) oder Cloudflare Email Binding.
- **Admin-Schutz** (`src/cf-access-web.mjs`, `src/google-oidc.mjs`) — Cloudflare Access E-Mail-Einmalcode **oder** Google-OIDC-Login (Authorization Code + PKCE S256, RS256-JWKS-Prüfung, HttpOnly-Session) + Rollenprüfung in D1.
- **Admin-Funktionen** — WYSIWYG-Inhalte mit serverseitigem Allowlist-Sanitizer, Google-Fotos-Album-Link, Antwortübersicht nach E-Mail, Trello-artige Todos, Newsletter mit Vorschau/Batching, Gast-zu-Admin-Freischaltung (nur Owner).

## Lokal testen

Keine externen Runtime-Abhängigkeiten; Node.js >= 22 reicht:

```bash
npm run check
npm run test:e2e
```

## Deployment

```bash
npx wrangler d1 migrations apply seeten-festival --remote
npx wrangler deploy
```

Benötigte Worker-Secrets:
- `SESSION_SECRET` (mind. 32 Zeichen)
- `CODE_PEPPER` (mind. 32 Zeichen)
- `RESEND_API_KEY` (oder `BREVO_API_KEY`) für den automatischen Versand der 6-stelligen E-Mail-Anmeldecodes.
- `GOOGLE_OAUTH_CLIENT_ID` und `GOOGLE_OAUTH_CLIENT_SECRET` für den optionalen Google-Admin-Login (authorized Redirect-URI: `https://seeten-festival.hholk.de/admin/api/auth/google/callback`; optional `GOOGLE_OAUTH_REDIRECT_URI`).
- Cloudflare Access muss für `/admin` und `/admin/api/auth/google/*` den Google-Login zulassen (bzw. diese Pfade ohne Access-JWT erreichbar machen), damit der Google-OIDC-Flow starten kann. `/admin/api/*` bleibt zusätzlich durch die App-Rollenprüfung geschützt.
