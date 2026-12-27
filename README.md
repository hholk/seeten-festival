# Seeten-Festival

Ein eigenständiger Webstarter für das Seeten-Festival. Die Seite läuft ohne Build-Schritt, ohne Fremdpakete und ohne Datenbank direkt in einem Browser.

## Was schon funktioniert

- Responsive Festival-Landingpage mit ruhigem See-Farbraum und klarer Typografie
- Programmbereich mit Suche, Tages- und Kategoriefilter
- Alle fünf Demo-Programmpunkte erscheinen als Karten und lassen sich nach Tag, Kategorie und Suchbegriff filtern
- „Merkzettel“ im Browser (`localStorage`) für ausgewählte Programmpunkte
- Eigene Programmpunkte über einen einfachen Dialog hinzufügen, bearbeiten und entfernen
- Demo-Inhalte werden sichtbar als Beispiele gekennzeichnet, solange kein bestätigter Programmpunkt eingetragen ist
- Export und Import des persönlichen Programms als JSON
- `public/program.js` als einzige Quelle für echte Festivaldaten

Die Startseite enthält bewusst keine erfundenen Termine, Bands oder Preise. Solange keine echten Festivaldaten eingetragen sind, zeigt die Seite Beispiele für die geplante Struktur und kennzeichnet sie entsprechend.

## Starten

Voraussetzung: Node.js 22 oder neuer. Es werden keine Pakete installiert.

```bash
npm start
```

Dann http://127.0.0.1:4173 öffnen. Ein anderer Port ist über die Umgebungsvariable `PORT` möglich.

Alternativ reicht für einen schnellen Blick:

```bash
python3 -m http.server 4173 --directory public
```

Die Seite nutzt ausschließlich relative URLs und kann auch auf jedem statischen Host ausgeliefert werden.

## Inhalte pflegen

`public/program.js` exportiert `festival` und `program`. Ein Programmpunkt sieht so aus:

```js
{
  id: "eroeffnung",
  title: "Eröffnung am See",
  day: "Freitag, 12. Juni",
  time: "18:00",
  category: "Auftakt",
  place: "Uferbühne",
  description: "Kurze Begrüßung und gemeinsamer Start in den Abend.",
  status: "geplant"
}
```

Pflichtfelder sind `id`, `title` und `category`. Alle anderen Felder dürfen leer bleiben. Ein leeres Datum, ein leerer Ort oder eine fehlende Beschreibung wird in der Oberfläche offen angezeigt statt erfunden.

## Prüfen

```bash
npm run check
```

Der Check führt Syntaxprüfung und Unit-Tests mit dem eingebauten Node-Testrunner aus. Die optionale Browserprüfung braucht eine lokal installierte Playwright-Version:

```bash
npm run test:e2e
```

Die Browserprüfung startet keinen dauerhaften Dienst, sondern nutzt einen temporären lokalen Server.

## Mit T3 Code arbeiten

Das Projekt ist in T3 Code als `Seeten-Festival` mit dem Workspace `~/Projects/seeten-festival` registriert. Neue Arbeit im Stammverzeichnis des Projekts anlegen; T3 Code legt bei Bedarf eigene Worktrees an.

## Struktur

```text
public/
  index.html       Markup und semantische Struktur
  styles.css       Designsystem und responsive Regeln
  program.js       editierbare Festivaldaten
  app.js           Filter, Merkzettel, Dialog, Import/Export
  icon.svg         Favicon
server.mjs         kleiner lokaler Static-Server ohne Abhängigkeiten
test/
  program.test.mjs Unit-Tests für Filter, Validierung und Persistenzlogik
  e2e.mjs          optionale Playwright-Prüfung
```

## Lizenz

MIT, siehe `LICENSE`.
