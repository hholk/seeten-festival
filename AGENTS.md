# Seeten-Festival

## Projekt

- Kanonischer Checkout: `~/Projects/seeten-festival`
- Öffentliches Repository: `hholk/seeten-festival`
- Produktion: `https://seeten-festival.hholk.de`
- Laufzeit Produktion: **Cloudflare Workers + Static Assets + D1 (EU)** (Free Tier, `wrangler.jsonc`, Einstieg `src/worker.mjs`)
- Laufzeit Lokal/Tests: Node.js 22 (`server.mjs` mit `src/sqlite-d1.mjs` über `node:sqlite`; MCP nutzt offizielle `@cloudflare/workers-oauth-provider`/`@modelcontextprotocol/server`-Pakete mit lokalem In-Memory-KV)
- Kernmodule: `src/app.mjs` (Router/API), `src/d1-store.mjs` (D1-Datenschicht), `src/web-security.mjs` (Web Crypto), `src/cf-access-web.mjs` (JWKS RS256), `src/mailer.mjs` (E-Mail-Code-Versand)
- Seiten: `/` Landingpage (mit Luftbild Remseder Straße 21), `/anmeldung` Gästebereich (E-Mail-Code-Login + Schlafen/Essen-Formular), `/admin` Admin-Leitstand, `/impressum`, `/datenschutz`
- Tests: `npm run check` und `npm run test:e2e`

## Sicherheitsregeln

- Gäste melden sich über 6-stellige Einmalcodes per E-Mail (`POST /api/auth/request-code`, 15 Min gültig, Einmalverwendung) oder über persönliche Admin-Einladungscodes an. Codes werden nie im Klartext gespeichert (`PBKDF2-SHA256` + `HMAC-SHA256` Pepper).
- Sessions sind serverseitig in D1/SQLite gehasht und über HttpOnly-/Secure-Cookies gebunden. Keine Tokens in `localStorage`.
- `/admin` und `/admin/api/*` sind durch Cloudflare Access geschützt; die App prüft das Access-JWT kryptografisch (Web Crypto RS256) und danach die Rolle in D1.
- Nur der Owner darf Admins einrichten oder entfernen.
- Keine persönlichen Daten, Zugangscodes oder Secrets in Git, Logs oder Builds. Worker-Secrets (`SESSION_SECRET`, `CODE_PEPPER`, optional `RESEND_API_KEY` oder `BREVO_API_KEY`) liegen ausschließlich in Cloudflare Workers Secrets.
- API-Antworten sind `no-store`; CSP bleibt ohne `unsafe-inline` und nutzt selbst gehostete WOFF2-Fonts unter `public/fonts/`.
- Vor jedem Commit: `npm run check` und bei sichtbaren Änderungen `npm run test:e2e`.

## Deployment

- D1-Migration anwenden: `cf d1 migrations apply 389dc772-4ab6-40d3-95ef-59d834baee87 --dir migrations`
- Worker deployen: `npx wrangler deploy`
- Secrets setzen: `npx wrangler secret put SESSION_SECRET`, `npx wrangler secret put CODE_PEPPER`, `npx wrangler secret put RESEND_API_KEY` (oder `BREVO_API_KEY`)
- Cloudflare Access App „Seeten Festival Admin“ schützt `/admin` und `/admin/api`.
