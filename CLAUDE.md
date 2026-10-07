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
  Browser. Bilderkennung ueber Claude Haiku Vision (`src/klassifizierung.js`,
  liefert u.a. `original_text` = woertlicher Bildtext) + Endbewertung/Ranking
  (`src/endbewertung.js`) + Verschieben nach `ausgabe/NNNN/` (`src/ablage.js`).
  Die Sprache (`sprache_im_bild`) wird NICHT von der KI geschaetzt, sondern
  deterministisch aus `original_text` bestimmt (`src/sprache.js`, franc@5
  n-Gramm-Erkennung, Kandidaten-Whitelist auf ~15 Sprachen eingeschraenkt,
  siehe "Feste Regeln" #6).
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
`sprache_im_bild` kann seit Schritt B1 auch `'unklar'` sein (zu wenig Text/
franc unsicher, siehe "Feste Regeln" #6) - solche Pins bekommen zusaetzlich
`sprache_pruefen=1` und werden in Stufe 1 statt ueber `stufeFuerHerzen`
eingestuft, bis der Nutzer die Sprache per Sprach-Button manuell bestaetigt
(setzt `sprache_pruefen` wieder auf 0).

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
6. **Sprache wird NIE von der Bilderkennungs-KI selbst geschaetzt**
   (`sprache_im_bild`) - nur deterministisch aus dem woertlichen
   `original_text`-Feld per `src/sprache.js: spracheAusTextErmitteln()`
   (franc@5, `only:`-Whitelist auf die in `KANDIDATEN` gelisteten Sprachen
   beschraenkt - ohne Whitelist spielt franc bei kurzen Texten gegen ~400
   Sprachen und liefert zu oft Zufallstreffer). Unter `sprachMinWoerter`
   (Default 3, `config/einstellungen.json`) oder franc-Ergebnis `'und'`
   (unbestimmt) -> `'unklar'`, nie raten. Nicht `de`/`en` -> `'andere'`.
   Grund: die KI selbst war bei kurzen/gemischten Bildtexten unzuverlaessig,
   eine separate deterministische Bibliothek ist nachvollziehbar und ohne
   Zusatzkosten pro Pin nachpruefbar.
7. **Bild-Downloads in HEIC/HEIF/AVIF werden automatisch konvertiert, nicht
   verworfen.** `src/bild.js: bildHerunterladenUndHashen()` versucht zuerst
   `phash()` direkt: scheitert das mit einem HEIF/Format-Fehler, wird ueber
   `ffmpeg` (dynamisch gegen die System-`libheif` gelinkt, ANDERS als
   `sharp`, siehe unten) in ein PNG umgewandelt und `phash()` erneut
   versucht - **immer per temporaerer Datei, NIE per stdin/stdout-Pipe**
   (HEIC/HEIF ist intern ein "Grid" aus Kacheln, ffmpeg braucht dafuer
   seekbaren Datei-Zugriff, "non seekable input" bei Pipes). `sharp`
   selbst kann hierfuer NICHT ertuechtigt werden - `node_modules/@img/
   sharp-libvips-*` bringt ein komplett statisch gebundenes libvips/libheif
   mit, voellig unabhaengig von system-installierten Paketen (`apt install
   libheif-plugin-libde265` hat nachweislich KEINEN Effekt auf sharp).

## Weboberflaeche (`public/index.html`)

Standard-Einstieg ist der **Durchgeh-Modus** (`durchgehenStarten()`, ein Pin
nach dem anderen), NICHT das Raster - `?raster=1` in der URL oeffnet direkt
das Raster zum gezielten Filtern. Der Steuerungsbereich zeigt standardmaessig
nur "Prozesse" + "Betriebsmodus"; Quellen/Warteschlange/abgeschlossene
Laeufe/Suchbegriffe-Verwaltung liegen eingeklappt unter "Erweitert"
(`#st_erw_kopf`/`#st_erw_inhalt`) - die Suchbegriffs-Felder sind dort nur
per `display:none` ausgeblendet, nicht aus dem DOM entfernt (bewusst
erhalten, falls spaeter wieder gebraucht). Oben in der Kopfzeile zeigt der
"Heute"-Block (`#heutezeile`, gefuellt aus `/api/kopf` -> `db.js:
heuteStatistiken()`) neue Funde + Zuordnungen seit Mitternacht,
Seitenaufruf-Resttageslimit, Sperrstatus und Anzahl "Sprache pruefen" in
einer Zeile. Filterleiste hat zusaetzlich `#f_sprache_pruefen` (nur Pins mit
`sprache_pruefen=1`). Nach erfolgreichem Zuordnen zeigt der Erfolgshinweis
einen Link "im Memecutter öffnen" (`toastZeigen()`'s neuer optionaler
dritter Parameter fuer vertrauenswuerdiges HTML). Die Tunnel-Adresse wird
dafuer NICHT fest konfiguriert, sondern bei jedem Zuordnen frisch aus
`/root/.pm2/logs/mc-tunnel-error.log` gelesen (`src/
memecutterTunnel.js: memecutterTunnelUrlErmitteln()`, dieselbe Methode wie
`/root/tunnel-urls.sh`) - der oeffentliche Memecutter-Tunnel ist ein
cloudflared Quick Tunnel ohne feste Adresse (neue Zufalls-URL bei jedem
Neustart), eine feste `.env`-Variable wuerde also nach jedem
Tunnel-Neustart veralten. Liefert das Log keine Adresse (Tunnel down),
zeigt der Hinweis nur den Slot-Namen als Text. Der Link oeffnet
memecutter_40.html mit `?slot=<id>`, was den Ziel-Slot dort automatisch
aufklappt und ins Blickfeld scrollt.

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
  bleiben bis dahin gestoppt.
  **Nutzer-Vorgabe fuer den ersten Lauf danach (2026-10-07):** GENAU EIN
  Lauf, Ziel 10 Memes, mit allen Schutzmechanismen (Feste Regeln #5). Bei
  erneutem HTTP 429 SOFORT abbrechen, NICHT automatisch wiederholen,
  dem Nutzer berichten. Danach, wenn der Testlauf sauber war: Ziel wieder
  auf 60 setzen und das Ergebnis kategorisiert berichten (gesehen/
  Werbung/kein Meme/NSFW/Duplikat/durchgekommen, mit Stufen und erkannter
  Sprache je durchgekommenem Pin). Der automatische 6-Uhr-Tageslauf wird
  erst aktiviert, wenn dieser Testlauf sauber lief - nicht vorher.
  Schritt 3.1 (geheimes Board, `geheimesBoardId` noch nicht gesetzt)
  wartet weiterhin auf gesondertes Nutzer-OK, bevor der erste echte
  Pinterest-Schreibzugriff stattfindet (unabhaengig vom Testlauf oben).
- **HEIF/AVIF-Fix ist seit B2 (Commit `f797c58`) vorhanden** (siehe "Feste
  Regeln" #7), aber die elf seit laengerem auf `status='wird_geladen'`
  feststeckenden Pins wurden noch NICHT damit nachverarbeitet.
  **Nutzer-Entscheidung:** nach Ablauf der Sperre (siehe oben) zusammen mit
  dem ersten Testlauf erledigen.
- **B1-Nachbewertung bestehender Pins steht noch aus:** die neue
  deterministische Spracherkennung (siehe "Feste Regeln" #6) kann nur auf
  Pins angewendet werden, die bereits ein `original_text`-Feld haben - das
  gab es vor diesem Umbau nicht, daher hat KEIN bestehender Pin es.
  **Nutzer-Entscheidung:** nur Pins neu bewerten, die der Nutzer noch NICHT
  durchgesehen hat (`status='angenommen' AND verwendet=0 AND
  aussortiert=0`) - am 2026-10-07 waren das 10 Pins. Vorher Anzahl +
  geschaetzte Kosten nennen und auf explizites OK warten, bevor der
  erneute Vision-Durchlauf (= echte API-Kosten) angestossen wird.
