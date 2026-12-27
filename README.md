# Seeten-Festival

Webanwendung für das Seeten-Festival mit etwa 100 Gästen: öffentliche Landingpage, geschützter Gästebereich und Adminbereich.

## Funktionen

- Öffentliche Retro-Disco-/Camping-Landingpage unter `/`
- Banner-Pop-up für direkten Login mit E-Mail + Code
- Geschützter Gästebereich unter `/anmeldung`
  - Anmeldung mit E-Mail und persönlichem Einladungscode
  - eigene Festivaldaten abrufen
  - Teilnahme, Camping, Anreise, Abreise und Nachricht pflegen
  - Sitzung sicher über HttpOnly-Cookie
- Geschützter Adminbereich unter `/admin`
  - Übersicht mit Zusagen, Absagen, offenen Antworten und Camping
  - Gästeliste und CSV-Export
  - Einladungen erstellen, Code einmalig anzeigen, Code neu erzeugen, widerrufen und löschen
  - Festivaldaten und private Infos für angemeldete Gäste pflegen
  - Owner kann weitere Admins einrichten und entfernen
- SQLite-Datenhaltung ohne externe npm-Abhängigkeiten
- Cloudflare Access für den Adminbereich mit serverseitiger JWT-Prüfung

## Lokal starten

Voraussetzung: Node.js 22 oder neuer.

```bash
SESSION_SECRET="$(openssl rand -hex 32)" \
CODE_PEPPER="$(openssl rand -hex 32)" \
ADMIN_EMAIL="du@example.de" \
APP_ORIGIN="http://127.0.0.1:4173" \
npm start
```

Dann http://127.0.0.1:4173 öffnen. Die Werte sind nur ein lokales Beispiel; für den echten Betrieb werden sie über die Produktionsumgebung gesetzt.

## Tests

```bash
npm run check
npm run test:e2e
```

`npm run check` prüft Syntax und führt die Sicherheits- und API-Tests aus. `npm run test:e2e` benötigt eine lokal installierte Playwright-Version und startet einen temporären Testserver.

## Architektur

```text
server.mjs              HTTP-Server, Gäste- und Admin-API, statische Auslieferung
src/db.mjs              SQLite-Schema und Datenzugriff
src/security.mjs        Hashing, Codes, Cookies, CSV-Schutz
src/cf-access.mjs       kryptografische Prüfung der Cloudflare-Access-JWTs
public/index.html       öffentliche Landingpage
public/landing.js       Eventdaten und Banner-Login
public/anmeldung/       Gästebereich
public/admin/           Adminbereich
public/festival.css     Designsystem für alle Seiten
test/                   Unit-, API- und Browsertests
```

## Rollen

| Rolle | Zugang | Rechte |
|---|---|---|
| Gast | E-Mail + persönlicher Einladungscode | eigene Anmeldung und eigene Festivaldaten |
| Admin | Cloudflare Access + aktive Adminrolle in der App | Gäste, Einladungen, Festivaldaten |
| Owner | Cloudflare Access + Ownerrolle in der App | zusätzlich Admins einrichten und entfernen |

Die Cloudflare-Access-Anwendung „Seeten Festival Admin“ schützt `/admin` und `/admin/api`. Neue Admins werden in der App durch den Owner eingetragen und können sich anschließend per E-Mail-Einmalcode über Cloudflare Access anmelden. Die eigentliche Rolle wird immer serverseitig aus SQLite gelesen.

## Produktionsumgebung

Der Dienst läuft auf dem 1blu-VPS als systemd-Unit `seeten-festival.service` und wird über den Cloudflare Tunnel `seeten` unter `https://seeten-festival.hholk.de` veröffentlicht.

Produktionswerte liegen ausschließlich auf dem Server in `/etc/seeten-festival/env` (Modus `0600`):

- `SESSION_SECRET`
- `CODE_PEPPER`
- `ADMIN_EMAIL`
- `CF_ACCESS_TEAM_DOMAIN`
- `CF_ACCESS_AUD`
- `APP_ORIGIN=https://seeten-festival.hholk.de`
- `DATABASE_PATH=/var/lib/seeten-festival/seeten.sqlite`
- `TRUST_PROXY=true`
- `COOKIE_SECURE=true`

Datenbank und Backups liegen unter `/var/lib/seeten-festival`, nie im Release-Verzeichnis.

## Offene Angaben vor Produktivstart

Termin, Ort, Preis und die vollständigen Rechtstexte sind noch nicht bestätigt. Sie werden im Adminbereich gepflegt beziehungsweise vor dem öffentlichen Produktivbetrieb ergänzt. E-Mail-Versand ist bewusst nicht eingebaut: Einladungscodes werden vom Admin erzeugt und persönlich weitergegeben.

## Lizenz

MIT, siehe `LICENSE`.
