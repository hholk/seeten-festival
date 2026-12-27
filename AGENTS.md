# Seeten-Festival

## Projekt

- Kanonischer Checkout: `~/Projects/seeten-festival`
- Öffentliches Repository: `hholk/seeten-festival`
- Produktion: `https://seeten-festival.hholk.de`
- Laufzeit: ein Node.js-Prozess mit `node:sqlite`, ohne externe npm-Abhängigkeiten
- Einstieg: `server.mjs`; Datenbank `src/db.mjs`; Sicherheitsfunktionen `src/security.mjs`; Cloudflare-Access-Prüfung `src/cf-access.mjs`
- Seiten: `/` Landingpage, `/anmeldung` Gästebereich, `/admin` Adminbereich, `/impressum`, `/datenschutz`
- Tests: `npm run check` und `npm run test:e2e`

## Sicherheitsregeln

- Gäste melden sich ausschließlich mit E-Mail + persönlichem Einladungscode an. Codes werden nie im Klartext gespeichert.
- Sessions sind serverseitig, gehasht und über HttpOnly-/Secure-Cookies gebunden. Keine Tokens in `localStorage`.
- `/admin` und `/admin/api/*` sind zusätzlich durch Cloudflare Access geschützt; die App prüft das Access-JWT kryptografisch und danach die Rolle in SQLite.
- Nur der Owner darf Admins einrichten oder entfernen. Der Owner kann über die normale Adminverwaltung nicht entfernt werden.
- Keine persönlichen Daten, Zugangscodes oder Secrets in Git, Logs oder Builds. Produktionswerte liegen in `/etc/seeten-festival/env`, Modus `0600`.
- API-Antworten sind `no-store`; CSP bleibt ohne `unsafe-inline`. Inline-Styles sind zu vermeiden.
- Vor jedem Commit: `npm run check` und bei sichtbaren Änderungen `npm run test:e2e`.

## Deployment

- Release nach `/opt/seeten-festival/releases/<sha>`, Symlink `/opt/seeten-festival/current`.
- Datenbank und Backups außerhalb des Releases unter `/var/lib/seeten-festival`.
- systemd-Unit: `seeten-festival.service`; Cloudflare Tunnel: `vps-cloudflared@seeten.service`.
- Cloudflare Access App nur für `/admin` und `/admin/api`.
- Kein `npm install` nötig; der Dienst startet direkt mit `node server.mjs`.
