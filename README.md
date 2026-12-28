# Seeten-Festival

Öffentliche Landingpage, geschützte E-Mail-Code-Anmeldung und Admin-Leitstand für das private **Seeten-Festival** (**Freitag, 30. Juli – Sonntag, 1. August 2027**, **Remseder Straße 21, 49196 Bad Laer**, linker Teil der Halle).

- **Live:** [seeten-festival.hholk.de](https://seeten-festival.hholk.de)
- **Anmeldung:** [seeten-festival.hholk.de/anmeldung](https://seeten-festival.hholk.de/anmeldung)
- **Admin:** [seeten-festival.hholk.de/admin](https://seeten-festival.hholk.de/admin) (Cloudflare Access)

## Architektur (Cloudflare Free Tier)

- **Cloudflare Workers + Static Assets** (`src/worker.mjs`, `public/`) — statische Dateien unbegrenzt kostenlos, bis 100.000 API-Requests/Tag frei.
- **Cloudflare D1 (EU)** (`migrations/0001_init.sql`, `src/d1-store.mjs`) — SQLite am Edge (5 Mio. Reads/Tag, 100.000 Writes/Tag, 5 GB Speicher frei).
- **E-Mail-Code-Anmeldung** (`src/mailer.mjs`) — Magic Link und 6-stelliger Einmalcode (15 Minuten gültig). Versand über den eigenen Stalwart-Server (JMAP, `mail-api.hholk.de`), ersatzweise Resend, Brevo oder Cloudflare Email Binding.
- **Admin-Schutz** (`src/cf-access-web.mjs`) — Cloudflare Access (beliebige dort konfigurierte Login-Methoden wie Google, E-Mail-Einmalcode oder Passkeys) + serverseitige RS256-JWKS-Prüfung und Rollenprüfung in D1.
- **Admin-Funktionen** — WYSIWYG-Inhalte mit serverseitigem Allowlist-Sanitizer, Google-Fotos-Album-Link, Antwortübersicht nach E-Mail, Trello-artige Todos, Newsletter mit Vorschau/Batching, Gast-zu-Admin-Freischaltung (nur Owner).

## KI / MCP (Admin)

- **Endpunkt:** `https://seeten-festival.hholk.de/mcp` (Streamable HTTP, modern 2026-07-28 + ältere 2025er Clients)
- **Auth:** OAuth 2.1 Authorization Code + PKCE S256 über `@cloudflare/workers-oauth-provider` (v1.5.0); Admin-Anmeldung per E-Mail-Einmalcode nur für aktive Admins in D1 (optional zusätzlich signiertes Cloudflare-Access-JWT). Keine geteilten API-Tokens.
- **Admin-Tab:** `KI / MCP` im Adminbereich mit Endpunkt, Anleitungen für ChatGPT und Claude, Scopes, Beispiel-Prompts und per-Admin-Widerruf.
- **Scopes:** `mcp:read`, `mcp:todos.write`, `mcp:content.write`, `mcp:event.write`, `offline_access`.
- **Sicherheitsgrenzen:** Kein Löschen, keine E-Mails/Einladungen, keine Rollen-/Owner-Änderungen und keine Zugriffs-Schalter (`registrationOpen`/`invitationOnly`) über MCP. Jeder Tool-Aufruf prüft Admin-Status und Scopes frisch aus D1; Audit ohne Inhalte/Secrets; Idempotenzschlüssel (nur Hash) in `mcp_idempotency`. Schreibende Tools mit Revision (`update_todo`, `update_todo_list`, `update_content`, `update_event`) nutzen atomare CAS-Prüfungen; `create_todo`/`create_todo_list` verlangen einen Idempotenzschlüssel.
- **KV-Konsistenz:** Cloudflare KV ist eventuell konsistent. Der Admin-Status wird bei jedem Aufruf sofort aus D1 geprüft (Deaktivierung wirkt sofort); Token-/Grant-Widerruf über den OAuth-Provider wird über KV verteilt und greift in der Regel innerhalb weniger Sekunden, nicht garantiert sofort weltweit. OTP-Codes sind zweckgetrennt (`guest` vs. `mcp_admin`) und einmalig verwendbar.
- **Benötigte Produktionskonfiguration (nicht automatisch angelegt):** KV-Namespace `OAUTH_KV` anlegen (`npx wrangler kv namespace create OAUTH_KV`) und in `wrangler.jsonc` als `"kv_namespaces": [{ "binding": "OAUTH_KV", "id": "<namespace-id>" }]` eintragen. Ohne Bindung bleiben die MCP-Routen sicher mit 503 deaktiviert. Migration `0013_mcp_idempotency.sql` muss mit angewendet werden.

## Lokal testen

Node.js >= 22; für MCP sind `@cloudflare/workers-oauth-provider`, `@modelcontextprotocol/server` und `zod` als Runtime-Abhängigkeiten installiert:

```bash
npm run check
npm run test:e2e
```

## Deployment

```bash
npx wrangler d1 migrations apply seeten-festival --remote
npx wrangler deploy
```

Für den KI-/MCP-Zugang zusätzlich vor dem Deploy den KV-Namespace `OAUTH_KV` anlegen und in `wrangler.jsonc` binden (siehe oben). `compatibility_flags` enthält dafür `nodejs_compat` und `global_fetch_strictly_public` (SSRF-Schutz für Client-ID-Metadata-Dokumente).

Benötigte Worker-Secrets:
- `SESSION_SECRET` (mind. 32 Zeichen)
- `CODE_PEPPER` (mind. 32 Zeichen)
- `STALWART_PASSWORD` für den Versand von Anmeldecodes und Newsletter über den eigenen Mailserver.
- Admin-Login und Identity Provider (z. B. Google) werden ausschließlich in Cloudflare Access konfiguriert. Die App prüft das Cloudflare-Access-JWT (Header oder `CF_Authorization`-Cookie) und danach die Rolle in D1.
