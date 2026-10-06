# PinScout

Sammelt Meme-Kandidaten von Pinterest fuer einen deutschsprachigen
YouTube-Shorts-Kanal, filtert/bewertet sie automatisch, und stellt sie in
einer Weboberflaeche zum schnellen Durchsehen bereit. Angenommene Memes
werden (seit dem Umbau, siehe unten) direkt in den Memecutter
(`/root/memetool`) importiert.

## Die drei pm2-Prozesse

- **`pinscout`** (`index.js`) - der Sammler. Endlosschleife: Pinterest-Seite
  oeffnen (Startseite, siehe unten), langsam scrollen, dabei Pinterests
  eigene `/resource/.../get/`-API-Antworten im Netzwerkverkehr mitschneiden
  (`src/mitschnitt.js`) und Pin-Objekte herausziehen - KEIN DOM-Scraping,
  robust gegen Layout-Aenderungen. Danach Vorfilter (Herzen, `src/pipeline.js`),
  Download, Duplikat-Pruefung (`src/bild.js`, perceptual hash).
- **`pinscout-vision`** (`vision.js`) - eigener, unabhaengiger Prozess, kein
  Browser. Bilderkennung ueber Claude Haiku Vision (`src/klassifizierung.js`)
  + Endbewertung/Ranking (`src/endbewertung.js`) + Verschieben nach
  `ausgabe/NNNN/` (`src/ablage.js`).
- **`pinscout-web`** (`web.js`) - Weboberflaeche, Port 8090, Basic Auth
  (`config/einstellungen.json`: `webBenutzername`/`webPasswort` - NICHT in
  `.env`, siehe "Offene Punkte"). Oeffentlicher Zugriff ueber den
  Cloudflare-Tunnel (pm2-Prozess `pinscout-tunnel`), lauscht sonst nur auf
  `127.0.0.1`.

Alle drei teilen sich `pins.db` (SQLite, WAL-Modus + busy_timeout, siehe
`src/db.js`) - kein gemeinsamer Prozessspeicher, Kommunikation nur ueber die
DB (z.B. Abbruch-Wunsch, Warteschlange).

## Login

Kein automatisiertes Passwort-Login. `cookies.json` (gitignored, echte
Session-Cookies) wird manuell per Chrome-Erweiterung "Cookie-Editor"
exportiert und per WinSCP hochgeladen. `src/cookies.js` rechnet das Format
in Playwright-Cookies um, `src/browser.js` injiziert sie bei JEDEM
Programmstart neu in einen frischen Browser-Context (keine dauerhafte
Chrome-Profil-Session) und prueft per `pruefeAngemeldet()`, ob Pinterest auf
die Login-Seite umleitet (= Cookies abgelaufen). `de.pinterest.com`
(nicht `www.`) ist Absicht - der `csrftoken`-Cookie ist hostOnly darauf
beschraenkt.

**Nur EIN Schreibzugriff auf das echte Pinterest-Konto** ist vorgesehen:
`src/board.js` (`merken`/`entfernen`, Pin auf ein geheimes Board legen) -
gated hinter `config/einstellungen.json`: `geheimesBoardId`. Alles andere
ist rein lesend (Scrollen, API-Mitschnitt, Herzen-Abfrage) - **kein**
automatisches Liken/Klicken irgendwo im Code.

## Config-Dateien (`config/`)

- `einstellungen.json` - alles Zahlenmaessige. Die meisten Werte wirken erst
  nach `pm2 restart pinscout`/`pinscout-vision` (werden per `require()`
  einmalig gecacht) - **Ausnahme:** `automatikBetrieb`,
  `quelleStartseiteAktiv`, `quelleAehnlichePinsAktiv` werden vom Sammler bei
  JEDER Entscheidung frisch von der Platte gelesen (`liveEinstellungen()` in
  `index.js`), wirken also sofort.
- `begriffe.json` - Suchbegriffe je Thema+Sprache (vor dem Umbau die
  Haupt-Quelle, seitdem nicht mehr genutzt, siehe unten).
- `bewertung.json` - alte, nicht mehr aufgerufene Punkte-Tabelle (bleibt
  stehen, siehe Kommentar in `pipeline.js`).
- `rang_punkte.json` - Herzen-Schwellen -> Punkte 1-10 je Sprache (seit dem
  Umbau: Sprache = erkannte Sprache **im Bildtext**, nicht die Such-Sprache).

## Datenmodell (`pins.db`, `src/db.js`)

Eine `pins`-Tabelle, ein Pin durchlaeuft Status-Werte wie `gesammelt` ->
`zu_wenig_herzen`/`wird_geladen` -> `vorgemerkt`/`doppelt` -> (Vision)
`kein_meme`/`videobild`/`falsche_sprache`/`vision_fehler` ->
`angenommen` (= erfolgreich nach `ausgabe/` verschoben). Dazu
`warteschlange` (manuell angestossene Einzel-Suchbegriffe/Auftraege),
`laeufe` (abgeschlossene Sammel-Durchlaeufe), `laufsteuerung` (Abbruch-Flag).

## Ablage

- `roh/` - alles Heruntergeladene, flach, bleibt liegen (auch Verworfenes -
  wird nie automatisch geloescht).
- `ausgabe/NNNN/` - nur angenommene Pins (Bild + `.json`-Metadatei), in
  Ordnern zu `maxBilderProOrdner` Stueck.

## Feste Regeln

1. **Nie mit echten Pinterest-Aktionen gegen das echte Konto testen**, ausser
   es ist explizit Teil des Auftrags und wird einzeln bestaetigt - ein
   automatisiertes Script, das zu oft/zu schnell mit dem echten Konto
   interagiert, ist ein Konto-Risiko (Sperre), kein rein technisches.
2. **Vor riskanten DB-Migrationen/Schema-Aenderungen:** Backup von `pins.db`
   (`cp pins.db pins.db.backup-<datum>` o.ae.) - die Datei ist
   Produktionsdaten, kein Testbestand (analog zu memetool CLAUDE.md Punkt
   "Produktionsdaten").
3. **`pm2 env`/`pm2 describe` zeigt teils veraltete Werte** - siehe
   memetool CLAUDE.md, gilt hier genauso.
4. Browser-Tests (Playwright) wie in memetool CLAUDE.md: sparsam mit
   Speicher, ein Context pro Testlauf, `finally` schliesst immer.

## Offene Punkte

- `webPasswort` steht im Klartext in `config/einstellungen.json`, nicht in
  `.env` (inkonsistent zur sonstigen `.env`-Konvention in diesem/im
  memetool-Projekt).
