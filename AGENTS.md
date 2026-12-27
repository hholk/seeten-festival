# Seeten-Festival

## Projekt

- Kanonischer Checkout: `~/Projects/seeten-festival`
- Öffentliches Repository: `hholk/seeten-festival`
- Laufzeit: schlanke statische Web-App, ausgeliefert durch `server.mjs`
- Inhalte: `public/program.js` (editierbare Festivaldaten), `public/app.js` (Darstellung und Interaktion)
- Gestaltung: `public/styles.css`, Tokens und mobile Regeln dort zentral
- Tests: `test/*.test.mjs` (Unit) und `test/e2e.mjs` (Browser, optional)

## Regeln

- Keine erfundenen Termine, Preise, Veranstaltungsorte, Ticketlinks oder Künstler als Fakten ausgeben. Unbekanntes bleibt sichtbar offen.
- Keine echten personenbezogenen Daten oder Secrets in `public/program.js` oder im Repository.
- Änderungen an Festivaldaten nur in `public/program.js`, nicht in der Darstellung duplizieren.
- Vor jedem Commit: `npm run check`; bei sichtbaren Änderungen zusätzlich eine Browserprüfung.
- `.runtime/` und `.local/` bleiben unversioniert.
