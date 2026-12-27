# Seeten-Festival

Öffentliche Landingpage, geschützte E-Mail-Code-Anmeldung und Admin-Leitstand für das private **Seeten-Festival** (**Donnerstag, 29. Juli – Sonntag, 1. August 2027**, **Remseder Straße 21, 49196 Bad Laer**, linker Teil der Halle).

- **Live:** [seeten-festival.hholk.de](https://seeten-festival.hholk.de)
- **Anmeldung:** [seeten-festival.hholk.de/anmeldung](https://seeten-festival.hholk.de/anmeldung)
- **Admin:** [seeten-festival.hholk.de/admin](https://seeten-festival.hholk.de/admin) (Cloudflare Access)

## Architektur (Cloudflare Free Tier)

- **Cloudflare Workers + Static Assets** (`src/worker.mjs`, `public/`) — statische Dateien unbegrenzt kostenlos, bis 100.000 API-Requests/Tag frei.
- **Cloudflare D1 (EU)** (`migrations/0001_init.sql`, `src/d1-store.mjs`) — SQLite am Edge (5 Mio. Reads/Tag, 100.000 Writes/Tag, 5 GB Speicher frei).
- **E-Mail-Code-Anmeldung** (`src/mailer.mjs`) — Magic Link und 6-stelliger Einmalcode (15 Minuten gültig). Versand per Gmail-SMTP, sobald `GMAIL_USER` und `GMAIL_APP_PASSWORD` gesetzt sind (`src/gmail-smtp.mjs`), sonst Resend, Stalwart JMAP, Brevo oder Cloudflare Email Binding.
- **Admin-Schutz** (`src/cf-access-web.mjs`) — Cloudflare Access (beliebige dort konfigurierte Login-Methoden wie Google, E-Mail-Einmalcode oder Passkeys) + serverseitige RS256-JWKS-Prüfung und Rollenprüfung in D1.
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
- Mailversand: `GMAIL_USER` + `GMAIL_APP_PASSWORD` (Google-App-Passwort, hat Vorrang) oder `STALWART_PASSWORD`, `RESEND_API_KEY`, `BREVO_API_KEY`.
- Admin-Login und Identity Provider (z. B. Google) werden ausschließlich in Cloudflare Access konfiguriert. Die App prüft das Cloudflare-Access-JWT (Header oder `CF_Authorization`-Cookie) und danach die Rolle in D1.
