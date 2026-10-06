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
5. **Notbremse gegen Pinterest-Drosselung/-Sperre** (eingefuehrt nach einem
   echten HTTP-429-Vorfall am 2026-10-06, siehe "Offene Punkte"): JEDER
   `page.goto()` im ganzen Projekt laeuft ausschliesslich ueber
   `browser.js: geheZuUndPruefen()` - direkte `page.goto()`-Aufrufe anderswo
   sind ein Bug, der die Notbremse umgeht. Diese Funktion prueft VOR jedem
   Aufruf eine evtl. aktive Sperre (`db.pinterestSperrStatus`) und das harte
   Tageslimit (`db.seitenaufrufZaehlen`, `einstellungen.
   sammlerMaxSeitenaufrufeProTag`), haelt `einstellungen.
   mindestabstandSeitenaufrufMs` zwischen zwei Aufrufen ein, und prueft
   DANACH auf HTTP 429 oder eine praktisch leere Seite (`PinterestGesperrtError`,
   beides loest in `index.js`/`web.js` eine `db.pinterestSperren()`-Pause von
   `einstellungen.sperrstundenBeiVerdacht` (Default 24) Stunden aus - zeigt
   sich prominent in der Web-UI, NIE automatisch vor Ablauf erneut versucht).
   Der Sammler (`index.js: startseitenLaufMitZielUndZeitlimit`) pausiert
   zusaetzlich nach jedem Durchlauf OHNE neuen Pin (`einstellungen.
   sammlerLeerBackoffMinuten`, eskalierend) und beendet den Tageslauf nach
   `einstellungen.sammlerLeerDurchlaufAbbruch` leeren Durchlaeufen IN FOLGE,
   statt endlos weiterzumachen. Max. 1 Startseiten-Lauf pro Kalendertag
   (Automatik UND manueller Knopf zaehlen zusammen, siehe `db.
   istHeutigerSammlerLaufSchonGestartet`). **Testen ausschliesslich mit
   Mocks/simulierten Antworten (siehe Git-Historie fuer das Testskript),
   NIE gegen die echte Pinterest-Seite.**

## Schritt 2 (Zuordnen -> Memecutter-Import) und Schritt 3 (Lernen)

- **Zuordnen** (ersetzt den alten "Verwendet"-Button/die Taste V, siehe
  `public/index.html`: `#zuordnendlg`, `zdOeffnen()` etc.): importiert einen
  Pin als neues Meme direkt in einen Memecutter-Slot. `web.js` ruft dafuer
  server-zu-server memetools `POST /api/mc/import-meme` auf (Zugangsdaten in
  `.env`: `MEMETOOL_URL`/`MEMETOOL_WEB_USER`/`MEMETOOL_WEB_PASS`, die
  Oberflaeche sieht sie nie). Duplikat-Schutz ueber die Pin-URL
  (`herkunftUrl`) laeuft auf memetool-Seite (`mc_sync.js:
  findMemeByHerkunftUrl`). Die Meme-Analyse (deutscher Text) laeuft NUR im
  Memecutter-Browser selbst nach (siehe memetool CLAUDE.md/Commit `19f9919`)
  - ein importiertes Meme zeigt in Pinscout nichts davon, man muss dafuer
  memecutter_40.html einmal oeffnen.
- **Lernen** (`src/lernen.js`, Sortierung "Gelernt" in der Filterleiste):
  lernt aus `verwendet`/`schon_verwendet` (positiv) vs. `aussortiert`
  (negativ) einfache Merkmalsquoten (Thema, Humor-Typ, Format, Sprache,
  Quelle, Herzen-Bucket). Bewusst NUR eine zusaetzliche Sortier-Option, NICHT
  der Standard - der Nachweis (Commit `42aeb2a`) zeigt ein gemischtes Bild:
  bei einem zeitlichen Test (aelteres Training, neueres Testen) kaum Vorteil
  in den obersten 20% (0.99x gegenueber Zufall), bei zufaelligen Splits aber
  deutliches Signal (1.59x) - vermutlich Geschmacksdrift zwischen den
  Zeitraeumen oder ein zu kleines/neues Test-Fenster. Spaeter mit mehr
  Entscheidungen erneut pruefen.

## Offene Punkte

- `webPasswort` steht im Klartext in `config/einstellungen.json`, nicht in
  `.env` (inkonsistent zur sonstigen `.env`-Konvention in diesem/im
  memetool-Projekt).
- **2026-10-06, HTTP-429-Vorfall:** ein Bug im frisch gebauten Tagesplan-Loop
  (Schritt 1.2) loeste bei 0 gefundenen Pins SOFORT den naechsten Durchlauf
  aus - 26 Seitenaufrufe in 16 Minuten, Pinterest antwortete danach mit HTTP
  429 (leere Seite). Nutzer-Einschaetzung: Pinterest funktioniert von zu
  Hause mit demselben Konto normal weiter, wahrscheinlich nur die Server-IP
  gedrosselt, nicht das Konto gesperrt - trotzdem vorsorglich eine 24h-Pause
  gesetzt (siehe Feste Regeln #5, laeuft am 2026-10-07 ca. 16:52 UTC ab),
  da auch der WOCHENLANGE alte Absturz-Kreislauf (vor Schritt 1.1, ca.
  1x/Sekunde) als Hauptursache infrage kommt. `pinscout`/`pinscout-vision`
  bleiben gestoppt, bis der Nutzer das OK fuer einen neuen echten Testlauf
  gibt (danach: Schritt 1.5 mit ca. 10 Memes nachholen - war wegen des
  429-Vorfalls noch nicht erfolgreich abgeschlossen). Schritt 3.1
  (geheimes Board, `geheimesBoardId` noch nicht gesetzt) wartet ebenfalls
  auf das Nutzer-OK, bevor der erste echte Pinterest-Schreibzugriff
  stattfindet. Elf Pins stecken ausserdem seit laengerem auf
  `status='wird_geladen'` fest (HEIF/AVIF-Format, `sharp-phash` kann sie
  nicht dekodieren: "No decoding plugin installed for this compression
  format") - noch nicht behoben, ausserhalb des Notbremse-Auftrags.
