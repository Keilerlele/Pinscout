# PinScout

Sammelt Meme-Kandidaten von Pinterest fuer einen deutschsprachigen
YouTube-Shorts-Kanal, filtert/bewertet sie automatisch, und stellt sie in
einer Weboberflaeche zum schnellen Durchsehen bereit. Angenommene Memes
werden (seit dem Umbau, siehe unten) direkt in den Memecutter
(`/root/memetool`) importiert.

## Die drei pm2-Prozesse

- **`pinscout`** (`index.js`) - der Sammler. KEIN Endlosbetrieb (siehe
  "Feste Regeln" #9): im Leerlauf alle ~30s eine Pruefung, nur bei einem
  Trigger (Warteschlange/manueller Knopf/Tagesplan) einen Browser oeffnen,
  einen Suchseiten-Lauf fahren, danach komplett schliessen. Suchseite
  oeffnen, langsam scrollen, dabei Pinterests eigene `/resource/.../get/`-
  API-Antworten im Netzwerkverkehr mitschneiden (`src/mitschnitt.js`) und
  Pin-Objekte herausziehen - KEIN DOM-Scraping, robust gegen Layout-
  Aenderungen. Danach Vorfilter (Herzen, `src/pipeline.js`), Download,
  Duplikat-Pruefung (`src/bild.js`, perceptual hash). **Die Startseite wird
  NIE angefragt** (Nutzer-Entscheidung nach dem 429-Ursachen-Test vom
  2026-10-13, siehe "Feste Regeln" #9/"Offene Punkte") - der komplette
  Suchbegriff-Zufluss laeuft ueber Warteschlange + Suchbegriff-Liste.
  Im SELBEN Prozess laeuft zusaetzlich `boardImportSchleife()` - ein von
  der Suche unabhaengiger Hintergrund-Job, der alle ~30 Minuten Pins vom
  eigenen, oeffentlichen Pinterest-Board des Nutzers uebernimmt, KOMPLETT
  OHNE Login (RSS-Feed + Bild-CDN, kein Browser), siehe "Feste Regeln" #24.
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

## GitHub-Anbindung

Dieses Repo ist mit dem privaten GitHub-Repo `Keilerlele/Pinscout` verbunden
(Remote `origin`, SSH via Deploy-Key `/root/.ssh/pinscout_deploy`, Host-Alias
`github-pinscout` in `/root/.ssh/config` - NICHT der Memetool-Deploy-Key).
Eingerichtet und per Test-Commit bestaetigt am 2026-12-22, nach exakt
demselben Muster wie beim Memetool (siehe dort `CLAUDE.md`
"GitHub-Anbindung" fuer den Grundgedanken).

**Regel: Wird direkt auf diesem Server etwas an Code/Konfiguration
geaendert (egal ob durch eine Claude-Code-Sitzung oder von Hand), sofort
committen UND nach GitHub pushen.** Server-Stand und GitHub-Stand duerfen
nie laenger als eine Sitzung auseinanderlaufen - sonst greift das
automatische Uebernehmen (naechster Absatz) nicht mehr sauber.

Umgekehrt zieht `/root/pinscout-autodeploy.sh` per Cron (jede Minute)
automatisch nach: ist `origin/main` neuer als der lokale Stand UND gibt es
KEINE lokalen Aenderungen (inkl. untrackter Dateien - `git status
--porcelain` zaehlt beides!), wird per `git pull --ff-only` aktualisiert.
Gibt es lokale Aenderungen oder ist kein Fast-Forward moeglich, wird NICHTS
ueberschrieben, nur eine Warnung nach `/root/pinscout-deploy.log`
geschrieben. **Deshalb duerfen keine dauerhaft untrackten, aber nicht
gitignoreten Dateien im Arbeitsverzeichnis liegen bleiben** (live erlebt:
zwei absichtlich noch nicht freigegebene Diagnose-Skripte haben das erste
automatische Pull komplett blockiert, bis sie in `.gitignore` aufgenommen
wurden) - ein neues "spaeter committen"-File gehoert entweder zuegig
committet oder in `.gitignore`.

Nach einem erfolgreichen Pull startet das Skript genau die pm2-Prozesse neu,
deren Code sich tatsaechlich geaendert hat (per `require()` geladene
Dateien, transitiv):
- **`pinscout`** (`index.js`): `config/einstellungen.json` + `src/{ablage,
  bild,browser,cookies,db,lernen,logger,mitschnitt,pipeline,quellen}.js`.
- **`pinscout-vision`** (`vision.js`): `config/{einstellungen,
  rang_punkte}.json` + `src/{ablage,db,endbewertung,klassifizierung,lernen,
  logger,sprache}.js`.
- **`pinscout-web`** (`web.js`): `config/{einstellungen,rang_punkte}.json`
  + `src/{ablage,board,browser,cookies,db,endbewertung,klassifizierung,
  lernen,logger,memecutterTunnel,quellen}.js`.

`config/begriffe.json` und `public/index.html` loesen NIE einen Neustart
aus (beide werden live von der Platte gelesen/ausgeliefert, siehe
"Config-Dateien" oben bzw. "Weboberflaeche" unten) - genau wie beim
Memetool fuer `public/*.html`. Aendert sich `package.json`/
`package-lock.json`, laeuft vorher `npm install --omit=dev`, und ALLE drei
Prozesse gelten dann als betroffen (gemeinsames `node_modules/`).

**Ein laufender Sammel-Durchlauf wird durch einen faelligen
`pinscout`-Neustart NICHT abgebrochen:** das Skript prueft vorher
`pins.db: laeufe.status='laeuft'` (dieselbe Spalte wie `src/db.js:
laufAktuell()`), aber zusaetzlich mit einem 2-Stunden-Alters-Schwellwert
auf `gestartet_am` - siehe naechster Absatz, warum das noetig ist. Ist ein
echter, junger Durchlauf aktiv, wird der Neustart verschoben
(Marker-Datei `/root/pinscout-restart-pending`) und beim naechsten
Cron-Tick nachgeholt, sobald der Durchlauf fertig ist (ohne erneuten
Logeintrag pro Minute Wartezeit - nur beim Verschieben und beim
Nachholen). `pinscout-vision`/`pinscout-web` werden ohne diese Pruefung
sofort neu gestartet (kein vergleichbares "laufender Durchlauf"-Risiko).

**Live entdeckter, bestehender App-Bug (2026-12-22, beim Bau dieser
Pruefung aufgefallen, NICHT behoben - ausserhalb dieses Auftrags):** 28
Zeilen in `laeufe` standen zum Pruefzeitpunkt dauerhaft auf
`status='laeuft'` (die aelteste seit 2026-11-24), weil ein bestimmter
Fehlschlagpfad (u.a. `quelle='kette'`) die Zeile nie auf `'fehler'`
umsetzt. Ein reiner Status-Check ohne Alters-Schwelle (wie `laufAktuell()`
ihn selbst macht - fuer die reine Anzeige im Kopfbereich unkritisch, blockiert
dort nichts) haette den `pinscout`-Neustart dadurch auf unbestimmte Zeit
verschoben. Zusaetzlich: am 2026-12-22 sind die Pinterest-Login-Cookies
abgelaufen (`pinscout-error.log`: "Pinterest hat auf die Anmeldeseite
umgeleitet") - der Sammler kann sich aktuell gar nicht mehr anmelden, bis
`cookies.json` per Chrome-Erweiterung "Cookie-Editor" neu exportiert und
hochgeladen wird (siehe "Login" unten). Beides nur gemeldet, nicht
behoben.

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
  `quelleAehnlichePinsAktiv` werden vom Sammler bei JEDER Entscheidung
  frisch von der Platte gelesen (`liveEinstellungen()` in `index.js`),
  wirken also sofort. `quelleStartseiteAktiv` gibt es seit Schritt 4
  (2026-10-13) nicht mehr - die Startseite ist komplett entfernt.
- `begriffe.json` - **seit Schritt 4 (2026-10-13) wieder der Haupt-
  Quellen-Zufluss** (Suchbegriffe je Thema+Sprache) - war zwischen
  Schritt 1.2 und Schritt 4 ungenutzt (Startseite war der Hauptpfad),
  jetzt wieder aktiv als "Suchbegriff-Liste" in der Oberflaeche, auch
  `liveBegriffeConfig()` in `index.js` liest sie bei jedem Lauf frisch von
  der Platte (genau wie `einstellungen.json`'s "live"-Werte).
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
   istHeutigerSammlerLaufSchonGestartet`). **`browserStarten()` (browser.js)
   faengt JEDEN eigenen Fehler (inkl. des ersten Login-Check-Seitenaufrufs)
   selbst ab, schliesst den Browser und wirft weiter** - `haupt()` (index.js)
   umschliesst den `browserStarten()`-Aufruf im SELBEN try/catch wie den
   eigentlichen Lauf danach. Grund (echter Vorfall 2026-10-08): vorher lag
   `browserStarten()` AUSSERHALB des Notbremse-try/catch - ein 429 GENAU dort
   (statistisch der wahrscheinlichste Ort kurz nach Ablauf einer Sperre)
   blieb unabgefangen, stuerzte den ganzen Prozess ab (pm2-Neustart) OHNE
   dass die 24h-Sperre gesetzt wurde. **Testen ausschliesslich mit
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
8. **`pm2 stop`/`restart pinscout` stoppt NUR den von pm2 selbst gestarteten
   Prozess - ein anderweitig (z.B. per `nohup`/direktem `node index.js &`
   in einer inzwischen geschlossenen Shell) gestarteter, verwaister
   `node index.js`-Prozess UEBERLEBT das unbemerkt.** Echter Vorfall
   (2026-10-08): ein solcher Waisen-Prozess lief seit dem Original-429-
   Vorfall vom 2026-10-06 zwei Tage lang durchgehend weiter, unabhaengig
   von jedem `pm2 stop`, und fuhr unsupervised einen kompletten
   180-Minuten-Tagesplan-Lauf (449 Durchlaeufe, siehe "Offene Punkte").
   **Nach JEDEM `pm2 stop pinscout` zur Sicherheit pruefen:**
   `ps -eo pid,ppid,lstart,cmd | grep "node index.js"` - darf NUR Zeilen mit
   `PPID` = der echten pm2-Daemon-PID zeigen (siehe `ps -eo pid,ppid,cmd |
   grep "God Daemon"` oder einfach: die pm2-gelistete PID muss mit der
   einzigen gefundenen PID uebereinstimmen). Eine zusaetzliche Zeile mit
   `PPID 1` (verwaist) oder einer anderen PPID ist ein derartiger
   Waisen-Prozess und muss separat beendet werden (`kill`), `pm2 stop`
   erreicht ihn nicht.
9. **Die Startseite wird NIE mehr angefragt** (Nutzer-Entscheidung
   2026-10-13, nach einem gezielten Ursachen-Test fuer den 429). Echte
   Test-Ergebnisse (je EINE Anfrage, mind. 5-10 Min. Abstand, Playwright
   headless):
   - curl ohne Cookies, UA eines normalen Browsers, Pin-Detailseite -> 200.
   - **Playwright headless, ohne Cookies, Startseite -> 429** (komplett
     leere Antwort).
   - Playwright headless, ohne Cookies, DIESELBE Pin-Detailseite wie oben
     -> 200 (echter Inhalt, kein Block).
   - Playwright headless, ohne Cookies, Suchseite (`/search/pins/?q=...`)
     -> 200, Pins werden vom echten Mitschnitt (`pinsAusJsonZiehen`)
     korrekt extrahiert (25/25 in `BaseSearchResource`).
   **Schlussfolgerung:** kein allgemeiner Bot-Erkennungs-Block (derselbe
   Client-Typ kam auf der Pin-Seite problemlos durch) - die Startseite
   selbst ist gezielt staerker geschuetzt als Pin-/Suchseiten
   (vermutlich, weil sie ohne echten Login/Session ohnehin wenig Sinn
   ergibt). `browserStarten()` (`browser.js`) navigiert deshalb seit
   Schritt 2 (2026-10-13) selbst NIRGENDWO mehr hin - jeder Aufrufer
   navigiert explizit zu seinem echten ersten Ziel (Such- oder
   Pin-Detailseite), nie zur Startseite. `STARTSEITE_URL`/`quellenRotation`
   in `quellen.js` bleiben als totes Feature stehen, werden aber nirgends
   mehr aufgerufen.
   **Ohne Cookies fehlen Herzen/Saves komplett** (bestaetigt im Suchseiten-
   Test oben: `herzen: null, saves: null, repins: null`) - deshalb bleibt
   der Login/die Cookie-Session fuer die Suche aktiv (Nutzer-Entscheidung),
   nur die Startseite ist raus.
10. **Täglicher Lauf (`index.js: taeglichenLaufDurchfuehren()`, Schritt 4,
    2026-10-13): ERST die komplette Warteschlange (ungekappt, unabhaengig
    vom Tagesziel), DANN die Suchbegriff-Liste (am laengsten nicht gesucht
    zuerst, `einstellungen.maxScrollsProSuchbegriff` gekappt pro Begriff).**
    "Aehnliche Pins" wird dabei von bereits ZUGEORDNETEN Memes ausgeloest
    (neueste Zuordnung zuerst, `db.js: naechsterZugeordneterFuerAehnliche()`
    + `pins.aehnliche_ausgeloest` verhindert Mehrfachverwendung desselben
    Pins), NICHT mehr vom Rang innerhalb einer Suche (die alte, per
    `quelleAehnlichePinsAktiv` abschaltbare Logik in `batchVerarbeiten()`
    bleibt als totes Feature bestehen) - gekappt auf
    `einstellungen.aehnlichePinsAusZugeordnetenAnteil` (Default 0.2) der
    GESAMT-Durchlaeufe in diesem Lauf (Approximation fuer "Anteil der
    Seitenaufrufe", keine exakte Zaehlung). Ein einzelner wartender
    Warteschlangen-Eintrag loest - wie schon vor Schritt 4 - IMMER sofort
    einen Lauf aus, unabhaengig vom "1x/Tag"-Limit, dann aber NUR fuer die
    Warteschlange (`nurWarteschlange:true`), OHNE in die Liste
    weiterzugehen - sonst waere die Warteschlange an Tagen mit bereits
    gelaufenem Tagesplan nutzlos. Der Leer-Durchlauf-Backoff/Abbruch
    (Notbremse 2a) gilt seit Schritt 4 auch fuer Warteschlangen-Durchlaeufe
    (vorher nur fuer den Tagesplan) - eine bewusste Verschaerfung.
    **"1x/Tag" selbst wird ueber `laufsteuerung.letzter_grosser_lauf_tag`
    (db.js: `grosserLaufHeuteSetzen()`/`istHeutigerSammlerLaufSchonGestartet()`)
    erkannt, NICHT ueber `laeufe.quelle` ableiten** - ein echter Vorfall
    (2026-10-13) zeigte, dass eine Ableitung aus `quelle` bei der naechsten
    Architekturaenderung (wie hier: `quelle='startseite'` verschwand
    komplett) sofort kaputt geht, OHNE dass das auffaellt, bis die Schleife
    schon Hochfrequenz-Browser-Starts produziert (kein Pinterest-Zugriff,
    aber echter Ressourcenverbrauch). Der Marker wird SOFORT gesetzt, wenn
    der grosse Lauf beschlossen wird (vor `browserStarten()`), nicht erst
    nach einem erfolgreichen Abschluss.
11. **Allgemeine Schleifenwaechter (`index.js`/`db.js`, 2026-10-13, nach dem
    DRITTEN unkontrollierten Loop-Vorfall) - UNABHAENGIG von der
    jeweiligen Ursache, zusaetzlich zu allen anderen Notbremsen:**
    - `haupt()`s `while(true)`-Schleife hat eine UNBEDINGTE Mindestpause
      (`einstellungen.mindestSchleifenpauseMs`, Default 3000ms) als
      ALLERERSTE Zeile jeder Runde, vor jeder Bedingung - verhindert, dass
      eine kuenftige Logik-Luecke jemals zu 0ms zwischen zwei Runden
      fuehrt (genau das war der Vorfall, siehe Regel #10 oben).
    - Feste Stunden-/Minuten-Eimer (`db.js: browserStartsZaehlen()` /
      `laeufeZaehlen()` / `fehlerZaehlen()`, Limits
      `waechterMaxBrowserStartsProStunde`/`waechterMaxLaeufeProStunde`/
      `waechterMaxFehlerProMinute` in `einstellungen.json`, Default
      10/20/5). `laeufeZaehlen()`/`fehlerZaehlen()` werden auch im
      "Aehnliche Pins"-Pfad geprueft (der Fehler dort sonst nie
      weiterwirft).
    - Bei Ueberschreitung: `WaechterError` -> `db.js: waechterAusloesen()`
      setzt einen DAUERHAFTEN, DB-gestuetzten Stopp (`laufsteuerung.
      waechter_ausgeloest`) - **ueberlebt einen pm2-Neustart** (der Check
      steht am Schleifenanfang, vor allem anderen), **kein automatischer
      Neustart-Versuch**. Deutlicher Banner in der Oberflaeche
      (`#waechterbanner`, gleiches Muster wie der Pinterest-Sperre-
      Banner), Zuruecksetzen NUR explizit per Button (`POST
      /api/waechter/zuruecksetzen` -> `db.js: waechterZuruecksetzen()`).
    - Getestet per Simulation (Zaehler isoliert hochgezaehlt, Schwelle
      ueberschritten, `waechterAusloesen()` manuell ausgeloest) - der
      echte laufende `pinscout`-Prozess erkannte den DB-Marker innerhalb
      der naechsten Runde (~Sekunden) und hielt sich selbst an, Banner im
      echten Browser sichtbar+funktionsfaehig.
12. **Filterleiste (`public/index.html`, 2026-10-13) zeigt nur noch
    Sortierung, Thema, Mindest-Stufe (EIN Dropdown "ab Stufe N", ersetzt
    die alten von/bis-Felder), den "Sprache prüfen"-Hinweis-Chip (nur
    sichtbar wenn `d.statistiken.sprachePruefen > 0`, Klick togglet
    `spracheProblem`) und den "Durchgehen"-Button.** Sprachen/Quellen/
    Suchbegriffe liegen unter einklappbarem "Mehr Filter"
    (`#mehr_filter_kopf`/`#mehr_filter_inhalt`, gleiches Auf/Zu-Muster wie
    die Steuerung-"Erweitert"-Sektion). "nur unbenutzte" ist fest auf an
    verdrahtet (keine Checkbox mehr, Backend unveraendert). **Themen-
    Grossschreibung wird vereinheitlicht** (`db.js: visionErgebnisSpeichern()`
    normalisiert `tags.thema` IMMER zu `trim().toLowerCase()`, zusaetzlich
    zur ohnehin festen Kleinschreib-Enum im KI-Prompt, siehe
    `klassifizierung.js`) - 3 betroffene Altbestand-Pins ("Familie" vs.
    "familie") in der echten DB einmalig korrigiert.
13. **Startansicht ist IMMER das normale Raster** (`public/index.html`,
    2026-10-13) - der Durchgeh-Modus startet ausschliesslich ueber den
    "▶ Durchgehen"-Button, nicht mehr automatisch bei Seitenaufruf/Reload
    (die alte `?raster=1`-Sonderbehandlung ist dafuer entfallen, jeder
    Aufruf laedt jetzt dasselbe Raster). Tastaturbedienung INNERHALB des
    Durchgeh-Modus unveraendert.
14. **Zuordnen-Dialog (`public/index.html`, 2026-10-13): Suchfeld statt
    reiner Klickliste.** `#zd_suche` liegt direkt unter dem Stufe-Feld,
    wird beim Oeffnen automatisch fokussiert+vorbelegt mit dem erkannten
    Thema des Pins. Volle/fertige Slots werden ausgeblendet (nicht nur
    deaktiviert+markiert wie vorher). Das Thema eines Slots wird aus
    `slot.name` abgeleitet (`zdThemaVonSlot()`, gleiche "Pt./Teil
    N"-Regex wie memecutter_40.html: `stripPt()`), NICHT aus dem
    gespeicherten `slot.base`-Feld - echte Daten zeigten, dass `base`
    bei manchen Alt-Slots inkonsistent/falsch ist (z.B. "Auto pt. 3" hatte
    `base:"auto pt. 3"` statt `"auto"`), waehrend der Name selbst immer
    korrekt bleibt. `zdKandidatenAktualisieren()` berechnet bei jedem
    Tastendruck den besten Vorschlag ganz oben (a: offener Slot zum exakt
    getippten Thema, hoechste Nummer bei mehreren; b: alle Slots des
    Themas voll -> "Neu: Thema Pt. N+1"; c: Thema unbekannt -> "Neu:
    Thema") + eine live gefilterte Liste weiterer offener Slots
    (Substring-Match). Enter uebernimmt den markierten Kandidaten
    (`ZD.auswahlIndex`, Default 0 = oberster), Pfeil hoch/runter
    wechselt die Markierung, Esc schliesst. Zahlentasten setzen IMMER
    die Stufe (auch mit Cursor im Suchfeld) - Ausnahme ist nur das
    Stufe-Feld selbst (`zd_stufe`), das Ziffern normal entgegennimmt.
15. **Feste Mindest-Herzen-Grenzen je erkannter Bildsprache
    (`einstellungen.json`: `mindestHerzenDeutsch`=250,
    `mindestHerzenEnglisch`=1000, 2026-10-13), IMMER aktiv - ersetzt die
    Stufe-1-4-Staffelung als Ausschlusskriterium** (die Staffelung selbst
    bleibt im Code, `endbewertung.js: stufeFuerHerzen`, wird aber
    praktisch nie mehr erreicht). `sprache_im_bild='unklar'` faellt auf
    die englische (strengere) Grenze. Zwei Pruefpunkte, NICHT derselbe
    Mechanismus wie das aeltere, weiterhin per `herzenVorfilterAktiv`
    abschaltbare Prozent-System (`vorfilterAnteil`/`vorfilterMindestHerzen`,
    bleibt bestehen, ist orthogonal):
    - VOR der Bilderkennung (`pipeline.js: vorfilterAnwenden`): die
      Sprache ist hier noch nicht bekannt, deshalb greift schon die
      NIEDRIGERE Grenze (`mindestHerzenDeutsch`) als harter, sprachfreier
      Vorfilter - spart Download+Vision-Kosten, ohne deutsche Memes
      faelschlich zu verwerfen.
    - NACH der Bilderkennung (`endbewertung.js: endbewertungDurchfuehren`,
      `mindestHerzenFuerSprache()`): die sprachspezifische Grenze gilt
      verbindlich, UNABHAENGIG vom alten `herzenVorfilterAktiv`-Schalter.
    - Schon gesammelte, noch nicht durchgesehene Pins unter der Grenze
      werden im Raster ausgeblendet, nicht geloescht
      (`db.js: memesBedingungenBauen()`, gemeinsames SQL-Fragment
      `herzenUnterGrenzeSql()`) - Anzahl erscheint in der "Heute"-Zeile
      (`db.js: kopfstatistiken() -> herzenZuWenig`). Bei der Einfuehrung
      waren das 430 Pins im echten Bestand.
16. **Suchbegriff-Liste robust gegen Einzelfehler (2026-11-16/17, nach
    einem echten Vorfall).** Am 14./15.11. beendete ein einzelner
    `page.goto`-Timeout (gelegentliche Pinterest-Ladezeit-Flakiness,
    ~20-30% in einer gezielten Diagnose gemessen, KEIN Block - kein 429,
    keine Sperre, keine leere Seite) den kompletten restlichen Tageslauf:
    der Fehler lief ungefangen durch `taeglichenLaufDurchfuehren()` nach
    oben, und weil `grosserLaufHeuteSetzen()` schon VOR dem Lauf gesetzt
    wird, triggerte die Suchbegriff-Liste fuer den Rest des Tages nicht
    erneut (die Warteschlange ist durch `haupt()`s eigene Wiederanlauf-
    Schleife bereits selbstheilend, die Liste war es nicht). Neuer Wrapper
    `einenListenEintragMitRetryAbarbeiten()` (`index.js`), NUR fuer die
    Liste: 1 Wiederholungsversuch nach 20-30s Pause, dann ueberspringen +
    in der neuen Tabelle `begriffe_fehler` vermerken (`src/db.js:
    begriffFehlerVermerken`/`begriffErfolgVermerken`/`begriffeFehlerAlle`,
    geloescht bei naechstem Erfolg). 3 Begriffe HINTEREINANDER endgueltig
    gescheitert (nach je einem Wiederholungsversuch) wirft einen normalen
    Error, der durch den SCHON VORHANDENEN `fehlerHintereinander`-Pfad in
    `haupt()` laeuft - bewusst KEIN zweiter, paralleler Zaehler. Echte
    Blockaden (429/Sperrverdacht) werden weiterhin sofort durchgereicht,
    unveraendert. Zusaetzlicher Fix: `begriffeLetzteLaeufe()` schloss
    bisher nur `status='laeuft'` aus, jetzt zusaetzlich `'fehler'` - ein
    gescheiterter Lauf zaehlte vorher faelschlich als "gesucht" und
    wanderte ans Ende der "laengste nicht gesucht zuerst"-Reihenfolge.
    Oberflaeche (`web.js`: `/api/begriffe`, `public/index.html`:
    `begriffeLaden()`) zeigt pro Begriff "⚠ fehlgeschlagen am ... : Grund",
    ab 3x hintereinander zusaetzlich deutlich markiert ("N× hintereinander
    gescheitert!"). Getestet ohne jede Pinterest-Anfrage (DB-Funktionen
    gegen eine Kopie von `pins.db`, Kontrollfluss-Logik isoliert mit 6
    Szenarien nachgebaut, Oberflaeche mit temporaeren Testdaten) UND am
    echten Morgenlauf vom 17.11. live bestaetigt: "Geographie Memes"
    scheiterte exakt einmal mit dem bekannten Timeout, wurde nach 20s
    wiederholt, der zweite Versuch gelang, die Liste lief normal bis zum
    Tagesziel weiter (125/60 Memes, keine Sperre, kein Waechter). Commit
    `8843b83`.
17. **Text-Filter: mindestens 2 "echte" Woerter, "unklar" mit genug Text auf
    die deutsche Herzen-Grenze (2026-11-17).** Neue harte Aussortier-Stufe
    `status='ohne_text'` (`vision.js`, zwischen `kein_meme` und
    `falsche_sprache`): ein Fund braucht mindestens `mindestWoerterText`
    (Startwert 2, `einstellungen.json`) "echte" Woerter in `original_text` -
    Wasserzeichen/Plattform-Namen, `@`Benutzernamen, Links und einzelne
    Buchstaben/Ziffern zaehlen NICHT (`src/klassifizierung.js:
    echteWortanzahl`/`hatGenugText`). Nicht geloescht: versteckter Bereich
    "Ohne Text" unter Erweitert (`GET /api/ohne-text`), Knopf "Zurück in die
    Durchsicht" (`POST /api/meme/:id/ohne-text-zurueckholen` -> setzt
    `status='vorgemerkt'`, wird vom naechsten normalen `vision.js`-Zyklus
    ganz regulaer bewertet, keine Spezialbehandlung noetig).
    `tags.original_text === null/undefined` (die KI hat das Feld technisch
    gar nicht geliefert, ANDERS als ein echtes leeres `""`) gilt als
    Fehlschlagen der Texterkennung - wird NICHT aussortiert, nur geloggt.
    `src/endbewertung.js: mindestHerzenFuerSprache()` bekam eine neue
    Ausnahme: hat ein `'unklar'`-Fund (franc konnte die Sprache nicht sicher
    bestimmen) trotzdem genug echten Text, gilt die deutsche (250) statt der
    englischen (1000) Grenze - `'unklar'` ist dann ein reines
    Sprach-Rateproblem, kein Text-Mangel. Echtes `'en'` bleibt unveraendert
    bei 1000. Lauf-Verlauf zaehlt "ohne Text aussortiert" zusaetzlich mit.
    Getestet ohne Pinterest-Anfragen (Logik isoliert mit 20+ Faellen,
    DB-Funktionen gegen eine Kopie von `pins.db`, Oberflaeche live nur
    lesend gegen `pinscout-web` geprueft) und durch einen echten,
    fehlerfreien `vision.js`-Zyklus nach dem Neustart bestaetigt. Commit
    `784aebf`.
    **Nebenbefund beim Testen (kein Datenschaden, aber erwaehnenswert):**
    ein versehentliches `node -e "require('./vision.js')"` (sollte nur
    `require('./src/endbewertung')` pruefen, `vision.js` fuehrt aber seinen
    `haupt()`-Loop beim `require` selbst aus) lief ca. 1-3 Minuten lang
    parallel zum regulaer laufenden `pinscout-vision`-Prozess, bevor es
    bemerkt und beendet wurde - hat dabei ca. 20 echte Pins mit der (schon
    fertigen, korrekten) neuen Logik klassifiziert, inkl. echter
    Anthropic-API-Kosten fuer diese Pins. Kein Fehler in den Ergebnissen
    selbst, nur ausserhalb des kontrollierten Neustart-Zeitpunkts passiert -
    Lehre: so ein Skript NIE per `require()` pruefen, nur per `node -c`
    (Syntax) oder in einer isolierten Kopie.
18. **Pins ohne Herzen: durchlassen + markieren statt ausschliessen
    (2026-11-17).** Ein neu gefundener Pin ohne ermittelbare Herzzahl (auch
    nach der Einzelabfrage, `src/pipeline.js: herzenAbfragen`) wird NICHT
    mehr auf `status='zu_wenig_herzen'` gesetzt und ausgeschlossen -
    stattdessen `keine_herzen=1` (neue Spalte), `herzen` bleibt `NULL`
    (ehrlich "unbekannt", nicht 0). EIN Wiederholungsversuch NUR bei einem
    Timeout der Einzelabfrage (gleiche Flakiness wie beim Suchseiten-goto,
    siehe "Feste Regeln" #16) - ein echter Fehler (z.B. Antwort ohne
    `reaction_counts`, "ausgeblendet") wird NICHT wiederholt. Beide
    Herzpruefungen ueberspringen ihre Schwelle fuer solche Pins komplett:
    `pipeline.js: vorfilterAnwenden()` behandelt sie getrennt von der
    normalen Herzen-Rangfolge (immer `wird_geladen`, kein `rang_im_lauf`,
    KEIN "aehnliche Pins"-Trigger - kein verlaesslicher Rang moeglich) -
    die Rangfolge/Schwelle fuer alle anderen Pins bleibt dadurch komplett
    unveraendert. `endbewertung.js: endbewertungDurchfuehren()` ueberspringt
    die sprachbasierte Mindest-Herzen-Grenze dafuer (sonst waere
    `null < Schwelle` in JS faelschlich immer wahr gewesen).
    `stufeFuerHerzen()` faellt fuer `herzen=null` schon vorher sinnvoll auf
    die unterste Stufe zurueck, keine Aenderung dort noetig. Pin laeuft
    normal durch Bilderkennung/Text-Filter/alle anderen Filter, Durchsicht
    zeigt deutlich "keine Herzen" statt `♥ ?` (Raster-Badge + Lightbox,
    `web.js: keine_herzen`-Feld). Bei 429/Blockade weiterhin sofortiger
    Stopp, kein Retry dafuer. Gilt nur fuer neue Funde (reine
    Collector-Pipeline-Aenderung), nicht rueckwirkend. Getestet ohne
    Pinterest-Anfragen: `herzenAbfragen` mit gemocktem `page`-Objekt (4
    Faelle: Timeout+Erfolg im 2. Versuch, Timeout zweimal, echter Fehler
    ohne Retry, 429 wirft sofort ohne Retry), `herzenSicherstellen`/
    `vorfilterAnwenden`/`endbewertungDurchfuehren` gegen Kopien von
    `pins.db` mit synthetischen Pins. Commit `82b0b62`.
19. **Einstellungen werden vor jedem Lauf/Zyklus neu eingelesen, nicht mehr
    nur beim Prozessstart (2026-11-17, Schritt 5).** `einstellungen` in
    `index.js`/`vision.js` war `const` - jetzt `let`. `index.js` schreibt
    den ohnehin schon vorhandenen `liveEinstellungen()`-Stand (vorher nur
    fuer `automatikBetrieb`/`quelleAehnlichePinsAktiv` benutzt) bei jedem
    Schleifendurchlauf in `haupt()` in die Modul-Variable zurueck;
    `vision.js` liest vor jedem Zyklus neu (`liveEinstellungenLesen()`).
    Ueber 20 Stellen tief im Code (z.B. `pipeline.js: vorfilterAnwenden`,
    `index.js: pinHerunterladenUndFinalisieren`, `vision.js:
    einBildVerarbeiten`) lesen den blossen Bezeichner `einstellungen`
    statt ihn als eigenen Parameter zu bekommen - die Neuzuweisung wirkt
    dadurch automatisch ueberall, keine Funktionssignatur musste
    angepasst werden. Eine Aenderung ueber die Oberflaeche (Herz-Schwellen,
    Vorfilter, Text-Filter-Schwelle usw.) wirkt damit jetzt ohne
    `pm2 restart`. Commit `30127e7`.
20. **Tagesziel zaehlt seit 2026-11-17 angenommene Pins (in der Durchsicht
    angekommen), nicht mehr heruntergeladene.** Vorher beendete
    `taeglichenLaufDurchfuehren()` den Tageslauf bei
    `gesamtHeruntergeladen >= sammlerZielMemesProTag` - bei einer
    Durchsicht-Quote von oft nur ~5-10% (siehe Suchbegriff-Statistik) war
    das Ziel von 60 heruntergeladenen Pins viel zu schnell erreicht,
    obwohl kaum etwas wirklich in der Durchsicht ankam. Jetzt: neue
    Einstellung `zielAngenommenProTag` (Standard 100), Abbruch erst bei
    `gesamtAngenommen >= zielAngenommenProTag`. Da die Bilderkennung
    (`pinscout-vision`) ein EIGENER, unabhaengiger Prozess ist (kein
    geteilter Speicher), muss der Sammler nach jedem Durchlauf (Suche UND
    "Aehnliche Pins") erst auf ihren Abschluss warten, bevor er die
    `angenommen`-Zahl fuer genau diesen Lauf zaehlen kann -
    `warteAufVisionAbschlussFuerLauf()` pollt dafuer alle 15s
    `db.js: pinsInBearbeitungFuerLauf()` (Status `'vorgemerkt'` = einzige
    "noch nicht fertig"-Zwischenstufe, deckt sowohl "noch nicht
    klassifiziert" als auch "klassifiziert, aber noch nicht endbewertet/
    abgelegt" ab), hoechstens 10 Minuten, dann wird trotzdem mit dem
    Zwischenstand weitergemacht (Nutzer-Vorgabe). `sammlerZielMemesProTag`
    bleibt in den Einstellungen stehen (nur noch Info-Logging "X
    heruntergeladen"), wird fuer die Abbruch-Entscheidung nicht mehr
    gelesen. `sammlerMaxSeitenaufrufeProTag` (bestehendes hartes
    Tageslimit, `browser.js`, gilt schon immer fuer alle Lauf-Arten
    zusammen) auf 100 gesenkt (vorher 300) - reiner Konfigwert, kein neuer
    Code, da genau diese Eigenschaft ("alle Lauf-Arten, Warteschlange UND
    Aehnliche Pins") schon vorher galt. Beide Werte (`zielAngenommenProTag`/
    `sammlerMaxSeitenaufrufeProTag`) jetzt in der Oberflaeche editierbar
    (`/api/einstellungen`, Block "Betriebsmodus") statt nur per Hand in
    `config/einstellungen.json` - wirken dank Punkt 19 ohne Neustart.
    Lauf-Verlauf zeigt zusaetzlich `seitenaufrufe_verbraucht` (Schnappschuss
    beim Anlegen in `laufAnlegen()`, Differenz beim Abschliessen in
    `laufAbschliessen()` - der globale Tageszaehler resettet um
    Mitternacht, die Differenz muss deshalb VOR dem naechsten Tag berechnet
    werden) und `beendet_grund` (`letztenLaufGrundSetzen()`, schreibt auf
    den zuletzt angelegten Lauf - der Tageslauf selbst hat keine eigene
    Zeile, daher nachtraeglich: `ziel_erreicht`/`seitenaufruf_grenze`/
    `3_stunden_limit`/`liste_leer`/`blockade`/`feed_leer_oder_blockade_verdacht`/
    `nutzer_abbruch`). Suchbegriff-Liste zeigt zusaetzlich die Quote
    (angenommen/gefunden, rein im Frontend aus den schon vorhandenen
    `begriffeStatistiken()`-Zahlen berechnet) und markiert einen Begriff rot
    als "schwach" ab 100 gesehenen Pins mit unter 5% Quote - NICHT
    automatisch geloescht (Nutzer entscheidet selbst ueber den
    bestehenden ✕-Knopf), nur sortierbar per Checkbox. Getestet gegen eine
    Kopie von `pins.db` (ZZZTEST-Laeufe/-Pins, db.js-Funktionen direkt:
    `laufAnlegen`/`laufAbschliessen`/`letztenLaufGrundSetzen`/
    `pinsInBearbeitungFuerLauf`/`angenommenAnzahlFuerLauf`) sowie eine
    portierte Kopie der Wartelogik (kurze Testzeiten statt echten 15s-
    Schritten: sofortige Rueckkehr bei 0 offenen Pins, Erkennung eines
    waehrend des Wartens fertig werdenden Pins, Timeout-Verhalten) - echter
    Live-Test ist der naechste Tageslauf. `pm2 restart pinscout
    pinscout-web` (kein Lauf aktiv) fehlerfrei. Commit `3167b86`.
21. **Mehrere Korrekturen vom 22.11. (Analyse eines echten 110-Seitenaufrufe-
    Tages):**
    - **Fehlendes `return` nach "Liste leer"** (`index.js`,
      `taeglichenLaufDurchfuehren`): ueberschrieb Log UND `beendet_grund`
      fälschlich mit "ziel_erreicht", sowohl im echten "Liste ist leer"-Fall
      als auch (haeufiger) wenn die Liste einmal komplett durchlaufen wurde,
      ohne das Tagesziel zu erreichen - live am 22.11. reproduziert
      ("Tagesziel erreicht: 69/100").
    - **Tageslimit-Pruef-Reihenfolge** (`browser.js`:
      `geheZuUndPruefen`/`scrollSchrittZaehlen`): `seitenaufrufZaehlen()`
      ERHOEHT den Zaehler als Nebeneffekt des Lesens - wurde bisher VOR der
      Pruefung aufgerufen, zaehlte also JEDEN Versuch mit, auch einen sofort
      abgebrochenen. Jetzt erst `seitenaufrufeHeute()` (reiner Lesezugriff)
      pruefen, NUR bei Erfolg `seitenaufrufZaehlen()`. Das allein erklaert
      aber noch nicht das wiederholte Oeffnen trotz bekanntem Limit -
      zusaetzlich in `haupt()`s Hauptschleife (index.js) eine neue, fruehe
      Pruefung (wie Sperrstatus/Waechter oben): ist das Tageslimit bereits
      erreicht, wird GAR KEIN Browser mehr geoeffnet, auch nicht fuer
      wartende Warteschlangen-Eintraege (die bleiben dabei unveraendert
      'wartend' stehen, werden NICHT als abgebrochen verbucht) - Sammler
      pausiert bis zur naechsten Kalendertag-Grenze (loest sich von selbst,
      `seitenaufrufeHeute()` resettet dort automatisch).
    - **9 echte Warteschlangen-Eintraege** ("GTA MEMes", "Deutsche Memes",
      "Jungs vs Mädchen", "Pokemon memes", "Lustige Schlaf Fakten",
      "Spongebob memes", "Hunde Memes" x2, "HUnde Memes"), die am 22.11. ab
      11:32 Uhr durch das alte Verhalten faelschlich als 'abgebrochen'
      verbucht wurden, per einmaligem Skript auf 'wartend' zurueckgesetzt
      (IDs 84-92, `warteschlange_reihenfolge`/`angelegt_am` unveraendert).
    - **Oberflaeche** (`/api/kopf`, `public/index.html`): "Seitenaufrufe-
      Tageslimit"-Zeile zeigt bei Stand 0 jetzt einen deutlichen Warnhinweis
      ("⛔ ... erreicht - weiter ab morgen") statt nur "0 von X übrig". Neues
      eigenes Feld `suchbegriffListeLeer` (nur die Liste selbst, anders als
      das bestehende, mit der Warteschlange ODER-verknuepfte
      `suchstoffVorhanden`) - zeigt einen eigenen Warnhinweis, wenn keine
      aktiven Suchbegriffe mehr uebrig sind.
    - **Herz-Einzelabfrage per Schalter, Standard AUS** (neue Einstellung
      `herzenEinzelabfrageAktiv`, UI-Checkbox in "Betriebsmodus"): kostet
      zwar KEIN Seitenaufruf-Budget (reiner `page.evaluate()+fetch()` aus der
      schon geladenen Seite, kein `page.goto()`), aber durch die feste
      Drosselung (max. 1 alle ~3-4.5s) massive Wartezeit - ein Lauf mit 51
      Pins ohne Herzzahl aus der Quelle brauchte dafuer ueber 3 Minuten.
      Deaktiviert: Pins ohne Herzzahl aus der Quelle werden SOFORT per
      `db.keineHerzenSetzen()` markiert (gleicher Mechanismus wie bisher bei
      einer erfolglosen Einzelabfrage), laufen normal durch alle anderen
      Filter, erscheinen in der Durchsicht als "keine Herzen". Herzen aus der
      Quelle selbst unveraendert, Schwellen gelten fuer sie weiter.
    - **Suchbegriff-Liste beginnt nach einem kompletten Durchlauf ohne
      erreichtes Tagesziel von vorn** (neue Funktion
      `naechsteBegriffeNachAlterMitSchwachZuletzt()`, ersetzt am einzigen
      Aufrufort `naechsteBegriffeNachAlter()` - die bleibt unveraendert
      bestehen) statt den Lauf zu beenden - als schwach markierte Begriffe
      (gleiche Schwelle wie die "schwach"-Anzeige in der Oberflaeche: ≥100
      gesehen, <5% angenommen) werden dabei ans Ende sortiert. Die
      bestehende "leerer Durchlauf"-Notbremse (3x in Folge keine neuen Pins)
      bleibt als zusaetzliche Absicherung gegen endloses, unproduktives
      Wiederholen bestehen.
    - Getestet: `naechsteBegriffeNachAlterMitSchwachZuletzt()` gegen die
      echten, aktuellen Daten (reiner Lesezugriff) - Reihenfolge entspricht
      exakt dem echten Morgenlauf. Tageslimit-Pruef-Reihenfolge gegen eine
      Kopie von `pins.db` isoliert nachgebaut (3 Faelle: knapp erlaubt, knapp
      verweigert, mehrere Versuche hintereinander erhoehen den Zaehler NICHT
      weiter - genau der Bug von heute). `herzenSicherstellen()` mit
      `herzenEinzelabfrageAktiv:false` gegen eine Kopie von `pins.db` mit
      3 synthetischen Pins - 0ms Laufzeit (keine Drosselung), korrekte
      `keine_herzen`-Markierung, Herzen aus der Quelle unberuehrt.
    - **Nebenwirkung beim Ausrollen:** das Zuruecksetzen der 9
      Warteschlangen-Eintraege fiel zusammen mit den letzten Versuchen des
      noch laufenden ALTEN Codes (vor dem eigentlichen `pm2 restart`) -
      zusammen ueberschritten diese kurzfristig die bestehende, DAVON
      UNABHAENGIGE Browser-Starts-Notbremse (`waechterMaxBrowserStartsProStunde`,
      Feste Regel 5 oben) und loesten sie aus (Sammler haelt seitdem
      korrekt anstandslos an, keine weiteren Versuche, keine neuen Fehler
      seit dem Neustart). Bewusst NICHT selbst zurueckgesetzt (per Design nur
      explizit per Oberflaeche) - siehe Bericht an den Nutzer.
22. **Kettensuche (Auftrag 2026-11-22), zweite neue Fundquelle neben
    Suche/Aehnliche Pins** - Schritt 1 (echter Test, 5 von 10 erlaubten
    Seitenaufrufen): "Aehnliche Suchen" auf der Suchergebnisseite
    **funktioniert nicht** (0 passende Links, Screenshot bestaetigt kein
    sichtbares Element) - dieser Teil wurde NICHT gebaut (Nutzer-Vorgabe:
    "wenn a) ... nicht funktioniert, baue den betroffenen Teil NICHT ein").
    Pin-Detailseiten liefern dagegen zuverlaessig viele "aehnliche Pins"
    (44/67/91 bei 0/1/2 Scroll-Schuebe im Test), ABER NIE eine Herzzahl
    direkt (anders als die normale Suche) - nur bei einem Teil `saves`
    (Pinnwand-Speicherungen). Bestehende "Aehnliche Pins"-Logik
    (`naechsterZugeordneterFuerAehnliche`) ist KEIN Ketten-Mechanismus,
    sondern ein Einzel-Hop pro bereits angenommenem Meme - bleibt
    unveraendert bestehen, komplett getrennter Code-Pfad.
    - **Start:** `db.js: naechsterKettenStart()` - ein bereits angenommenes
      ("verwendet") Meme mit vielen Herzen, eigenes Flag
      `ketten_start_benutzt` (NICHT dasselbe wie `aehnliche_ausgeloest`,
      damit sich beide Mechanismen nicht gegenseitig Kandidaten wegnehmen).
    - **Pro Schritt** (`index.js: kettenSchrittAusfuehren`): Pin-Detailseite
      oeffnen, `kettenMaxScrollsProSchritt` (Standard 1) Scroll-Schuebe,
      alle gesammelten "aehnlichen Pins" einsammeln. NUR die ersten
      `kettenTopNProSchritt` (Standard 25, Nutzer-Vorgabe: Reihenfolge wie
      Pinterest sie liefert, NICHT nach saves vorsortiert - saves nicht
      zuverlaessig genug) werden ueberhaupt gespeichert/heruntergeladen -
      begrenzt die Laufzeit (sonst wuerden bei 40-90 Pins/Schritt ALLE
      einzeln an der (seit Punkt 5 wieder aktiven) Herz-Einzelabfrage
      vorbeilaufen, mehrere Minuten pro Schritt). Diese N laufen durch
      dieselbe `batchVerarbeiten()`-Pipeline wie jeder andere Fund (`ebene:
      'kette'`, KEIN inline-Trigger fuer die alte Einzel-Aehnliche-Pins-
      Logik, die greift nur bei `ebene==='haupt'`) - Herzzahl kommt dabei
      automatisch aus `herzenSicherstellen()`, keine zusaetzliche eigene
      Abfrage noetig. Naechster Hop: unter diesen N die meisten ECHTEN
      Herzen, Kandidaten mit "meme" in Titel/Beschreibung bevorzugt
      (kostenlos), ein in UNSERER DB schon als `status='ohne_text'`
      bekannter Kandidat wird uebersprungen (naechstbester statt, ohne
      vorhandenen Bilderkennungs-Stand wird normal gewaehlt, nicht
      gewartet). Themen-Drift ist dabei erlaubt (keine Themen-Pruefung),
      der bestehende Kinder-/NSFW-Filter (`vorfilterAnwenden`/Bilderkennung)
      bleibt unveraendert aktiv fuer alle Kettenfunde.
    - **Abbruch einer Kette:** `kettenMaxSchritteOhneErfolg` (Standard 3)
      erfolglose Schritte in Folge ODER `kettenMaxSchritte` (Standard 15)
      erreicht ODER kein Hop-Kandidat mehr gefunden - danach startet die
      naechste Ketten-Einheit automatisch eine neue Kette. Kein verfuegbarer
      Ketten-Start mehr (`naechsterKettenStart` liefert nichts) pausiert die
      Kettensuche fuer den Rest DIESES Laufs (`kettenVerfuegbar=false`,
      verhindert eine Endlosschleife ohne Fortschritt), normale Suche
      uebernimmt das komplette Budget.
    - **Budget-Aufteilung** (`index.js: naechsteQuelleFuerBudget`,
      selbstausgleichend): vergleicht die HEUTE schon verbrauchten
      Seitenaufrufe je Quelle (`db.js: tagesStatistikProQuelle`, bereits
      vorhandene Daten aus `laeufe`) gegen `budgetAnteilKette` (Standard
      0.5) - waehlt die Quelle, deren bisheriger Anteil darunter liegt.
      Entscheidung bei JEDER Einheit neu (ein Suchbegriff ODER ein
      Kettenschritt), nicht nur einmal pro Lauf. `kettensucheAktiv=false`
      schaltet die Kette komplett ab (nur normale Suche, wie vorher).
    - **Wiederholung statt "von vorne beginnen"** (ersetzt das
      Verhalten aus Feste Regel 21 oben):
      `suchbegriffWiederholungsTageAktiv` (Standard true) - ein Suchbegriff
      wird fruehestens nach `suchbegriffWiederholungsTage` (Standard 3)
      Tagen wieder gesucht. Deaktiviert: alte "von vorne, sobald die Liste
      durch ist"-Logik (bleibt dafuer unveraendert im Code,
      `naechsteBegriffeNachAlter()` selbst ist unangetastet - die Filterung
      passiert in der NEUEN `naechsteBegriffeNachAlterMitSchwachZuletzt()`,
      die jetzt zusaetzlich `live` als Parameter bekommt).
    - **Herz-Einzelabfrage wieder auf `true`** (war seit demselben Tag kurz
      `false`, siehe Feste Regel 21) - die Kettensuche braucht echte
      Herzzahlen, kostet laut Aufschluesselung ohnehin kein Seitenaufruf-
      Budget (nur Wartezeit, durch die Top-N-Begrenzung oben eingedaemmt).
    - **Statistik pro Tag/Quelle** (`GET /api/kettenstatistik`,
      `db.js: tagesStatistikProQuelle`, Oberflaeche unter "Erweitert"):
      Seitenaufrufe, Pins in der Durchsicht/zugeordnet/abgelehnt,
      "Zugeordnet/Seitenaufruf" je Tag+Quelle - fuer den Vergleich nach ein
      paar Tagen Suche vs. Kette. Erste echte Zahlen (Lesezugriff, vor dem
      Bauen geprueft): 22.11. "aehnliche" lag bei 13/10=1.3 Zugeordnet pro
      Seitenaufruf, "suche" nur bei 4/103=0.04 - bestaetigt die Grundidee.
    - Getestet: Budget-Auswahl/Wiederholungstage-Filter/Hop-Kandidaten-
      Auswahl als portierte Kopien gegen synthetische Faelle (inkl. einer
      Kopie von `pins.db` fuer die Kandidaten-Auswahl: schon "ohne_text"
      bekannter Kandidat trotz meister Herzen korrekt uebersprungen, "meme"
      im Titel korrekt bevorzugt). `naechsterKettenStart`/
      `tagesStatistikProQuelle` live gegen die echten (unveraenderten)
      Daten geprueft. Der eigentliche Pinterest-Teil (Schritt 1) lief echt,
      Rest aus Zeit-/Budgetgruenden nur isoliert getestet - der echte
      Live-Test ist der naechste Tageslauf.
23. **Echter Bug gefunden (2026-11-22, auf Nutzer-Nachfrage zu "482 unter
    Mindest-Herzen ausgeblendet"): Pins mit unbekannter Herzzahl
    (`keine_herzen=1`, `herzen IS NULL`) waren komplett unsichtbar in der
    Durchsicht - OHNE in irgendeiner Statistik aufzutauchen.** Ursache:
    `db.js: memesBedingungenBauen()` filterte mit
    `NOT (herzen < grenze)` - SQL wertet `NULL < x` als NULL (weder wahr
    noch falsch), `NOT (NULL)` bleibt NULL, eine `WHERE`-Bedingung, die zu
    NULL auswertet, gilt wie `false` - die Zeile fiel raus. Live geprueft:
    333 von 815 unbenutzten, angenommenen Pins betroffen (482 waren
    korrekt als "zu wenig Herzen" ausgeblendet, 333 zusaetzlich UND
    unbemerkt durch diesen Bug). Fix: `(herzen IS NULL OR
    NOT (herzen < grenze))` - laesst Pins mit unbekannter Herzzahl jetzt
    durch (sie laufen seit Feste Regel 18 ohnehin schon korrekt durch
    Vorfilter/Endbewertung, OHNE Herzen-Schwelle). Die bestehende
    "♥ keine"-Markierung in Kachel/Detailansicht (`public/index.html`) war
    bereits korrekt verdrahtet, nur nie erreichbar. Neuer, sichtbarer
    Zaehler `herzenUnbekannt` (kopfstatistiken) in der "Heute"-Zeile -
    bewusst NICHT in `herzenZuWenig` mitgezaehlt ("unbekannt" ist sachlich
    etwas anderes als "zu wenig"). Getestet: Fix-Logik direkt gegen die
    echte, unveraenderte Datenbank nachgerechnet (333 vorher unsichtbar,
    nachher sichtbar, Summe 482+333=815 passt exakt), `herzenUnbekannt`
    live ueber `/api/kopf` bestaetigt (333). `pm2 restart pinscout
    pinscout-web` (kein Lauf aktiv) fehlerfrei.
24. **Board-Import (Auftrag 2026-12-15): vierte Fundquelle, eigener
    Hintergrund-Job (`index.js: boardImportSchleife`, laeuft im SELBEN
    `pinscout`-Prozess, kein eigener pm2-Prozess) - uebernimmt automatisch
    Pins vom eigenen, OEFFENTLICHEN Pinterest-Board des Nutzers
    (`config/einstellungen.json: boardUrl`), KOMPLETT OHNE Login
    (Nutzer-Vorgabe: Konto-Risiko vermeiden). Prueft alle
    `boardImportIntervallMinuten` (Standard 30, DB-gestuetzter Zeitstempel
    `laufsteuerung.letzter_board_import_am`, ueberlebt pm2-Neustart) -
    `boardImportAktiv` wirkt wie `automatikBetrieb` sofort ohne Neustart.
    **Zwei echte Fehlschlaege vor der funktionierenden Loesung (wichtig fuer
    kuenftige Aenderungen an diesem Code):**
    1. Die Board-SEITE selbst zeigt einem anonymen Besucher KEINE Pins, nur
       einen Login-Wall ("You are signed out") - obwohl das Board oeffentlich
       ist (Titel/Pin-Anzahl erscheinen korrekt im Seitentext). Normales
       Scrollen+Mitschneiden wie bei der Suche liefert deshalb IMMER 0 Pins.
    2. Der oeffentliche RSS-Feed des Boards (`https://www.pinterest.com/
       <nutzer>/<board>.rss` - NUR unter `www.`, nicht `de.`) ist zwar ohne
       Login erreichbar, liefert aber nur eine Pinterest-interne
       "e1_..."-Kurz-ID pro Pin. Ein anonymer Besuch von
       `de.pinterest.com/pin/<diese ID>/` kann sie NICHT aufloesen und
       landet (ohne erkennbaren Fehler/Redirect auf die Login-Seite, also
       von der bestehenden Notbremse `pruefeAngemeldet()` unbemerkt) auf der
       generischen `/ideas/`-Explore-Seite mit voellig unrelated Pins.
    **Tatsaechliche Loesung, KOMPLETT OHNE Playwright/Browser:**
    `index.js: boardRssLaden()` liest den RSS-Feed per `fetch()` (reiner
    HTTP-GET); jedes `<item>` enthaelt in der `<description>` bereits eine
    Bild-URL auf Pinterests oeffentlichem Bild-CDN (`i.pinimg.com` -
    demselben CDN, von dem `src/bild.js` ohnehin JEDES Bild im ganzen
    Projekt herunterlaedt, hier also kein neues Risiko), allerdings nur in
    niedriger `236x`-Aufloesung. `boardBildUrlAufloesen()` probiert per
    HEAD-Anfrage eine Prioritaetsliste groesserer Groessen-Segmente
    (`originals`/`736x`/`564x`/`474x` - nicht jede Groesse existiert fuer
    jedes Bild, echt getestet) und faellt sonst auf die kleine
    RSS-Vorschau zurueck. **Der RSS-Feed selbst ist gelegentlich
    kurzzeitig nicht erreichbar** (echt beobachtet: HTTP 404 "Board not
    found", direkt danach lief eine exakt identische Anfrage problemlos -
    dieselbe Art Pinterest-Flakiness wie beim `page.goto` in Feste Regel
    16, kein echter Block) - EIN Wiederholungsversuch nach 10s
    (`boardRssEinmalLaden`).
    - Der RSS-Feed listet nur die ~26 zuletzt gepinnten Pins, NICHT den
      gesamten Board-Bestand - fuer laufend neue Pins reicht das,
      bewusst in Kauf genommen (Nutzer-Entscheidung per Rueckfrage).
      Liefert auch KEINE Herzzahl und unterscheidet Bild-/Video-Pins nicht
      (ein Video-Pin bekaeme nur sein Vorschaubild als "Bild").
    - Jeder RSS-Pin bekommt `herzen:null` -> faellt automatisch auf
      "keine Herzen" (Feste Regel 18) - fuer quelle='board' ohnehin
      irrelevant (naechster Punkt).
    - **KEIN Herz-Filter, KEIN Text-Filter, KEIN Sprachfilter fuer
      `quelle='board'`** (Nutzer-Vorgabe: "die habe ich ja selbst
      ausgesucht, da soll nichts rausfliegen") - umgesetzt an GENAU vier
      Stellen, jeweils ein zusaetzlicher `quelle==='board'`-Zweig additiv
      zur bestehenden Logik: `pipeline.js: vorfilterAnwenden()` (Pins
      werden VOR jeder Herzen-Rangfolge/-Untergrenze herausgenommen, immer
      `wird_geladen`), `endbewertung.js: endbewertungDurchfuehren()`
      (ueberspringt `mindestHerzenFuerSprache()`), `vision.js:
      einBildVerarbeiten()` (ueberspringt `hatGenugText()` UND - seit
      2026-12-15, Nutzer-Nachfrage am selben Tag - `spracheAkzeptiert()`).
      NUR der kein_meme/NSFW-Grundfilter bleibt UNVERAENDERT aktiv.
      `stufeFuerHerzen()` berechnet die Stufe trotzdem ganz normal (faellt
      bei `herzen=null` auf Stufe 1 zurueck, wie jeder andere
      `keine_herzen`-Pin) - `sprache_im_bild` wird dafuer weiterhin ganz
      normal deterministisch bestimmt (siehe Feste Regel 6), nur die
      AUSSCHLUSS-Entscheidung danach entfaellt fuer `quelle='board'`.
      3 Board-Pins, die VOR dieser Erweiterung bereits als
      `falsche_sprache` (`sprache_im_bild='andere'`) aussortiert worden
      waren, wurden einmalig per Hand auf `status='vorgemerkt'`
      zurueckgesetzt (tags_json/punkte_vorlaeufig waren schon gesetzt,
      keine erneute Bilderkennung/API-Kosten noetig) - liefen danach ganz
      normal durch `endbewertungDurchfuehren()`/`ablageDurchfuehren()` bis
      `status='angenommen'`.
    - `pipeline.js: herzenSicherstellen()` ueberspringt fuer
      `quelle==='board'` zusaetzlich die gedrosselte Herzen-Einzelabfrage
      komplett (braucht zwingend eine offene, eingeloggte Pinterest-Seite -
      gibt es bei diesem Pfad gar nicht, `page` ist fuer board-Pins bewusst
      `null`, siehe `boardImportDurchfuehren()`).
    - **Durchsicht:** `db.js: memesAbfragen()`/`memesNachGelerntSortieren()`
      sortieren `quelle='board'`-Pins IMMER ganz oben, unabhaengig von der
      gewaehlten Sortierung (`ORDER BY (quelle = 'board') DESC, ...`).
      `web.js: memeFuersFrontendFormen()` liefert zusaetzlich `vonDir`
      (= `quelle==='board'`), `public/index.html` zeigt dafuer ein
      "📌 von dir"-Badge (Raster-Kachel, Durchgeh-Modus-Statuszeile,
      Lightbox-Detailansicht, "Abgeschlossene Laeufe"-Liste).
    - **Filter "📌 Von dir" (Auftrag 2026-12-16):** eigener Eintrag im
      Themen-Dropdown (`public/index.html: #f_thema_vondir`, direkt unter
      "Alle Themen", Wert `__vondir__`) statt im separaten Quelle-Filter
      unter "Mehr Filter" - zeigt NUR noch offene `quelle='board'`-Pins.
      `web.js: filterAusQuery()` uebersetzt `thema=__vondir__` additiv auf
      `quelle='board'` (ueberschreibt dabei bewusst einen zusaetzlich ueber
      "Mehr Filter" gewaehlten Quelle-Wert) - nutzt den schon bestehenden
      `quelle`-Zweig in `memesBedingungenBauen()`, keine neue SQL-Bedingung
      noetig. Zaehler `(N)` im Options-Text kommt wie `themenZaehler` ueber
      `/api/kopf` (`db.js: vonDirOffenAnzahl()`, alle 15s gepollt, nicht nur
      beim Laden wie die uebrigen Dropdown-Optionen aus
      `/api/filter-optionen`) - `fuellen()` behaelt beim Neuaufbau von
      `f_thema` deshalb jetzt die ERSTEN ZWEI statischen Optionen (Parameter
      `fest`, Standard weiterhin 1 fuer alle anderen Dropdowns), nicht nur
      die erste. Filter-Persistenz in der URL, Kombinierbarkeit mit jeder
      Sortierung, und Tastatur-/Durchgeh-Modus-Navigation (V/A/B springt zur
      naechsten Kachel) brauchten KEINEN Zusatzcode - alle drei laufen
      bereits ueber den generischen `thema`-Filterwert
      (`aktuelleFilter()`/`filterAlsParams()`/`ST.memes`), der
      `__vondir__` wie jeden anderen Themenwert transparent durchreicht.
      Live getestet (Playwright, echte Daten, OHNE echte Zuordnung/
      Ablehnung): Options-Text "📌 Von dir (13)", Filter zeigt exakt 13
      Kacheln (alle mit "von dir"-Badge), URL `?thema=__vondir__`, mit
      Sortierung "Herzen" kombiniert (`?sort=herzen&thema=__vondir__`),
      bleibt nach Reload erhalten, Durchgeh-Modus-Status zeigt
      "📌 von dir · 13 offen · 0 entschieden", "Alle Themen" setzt den
      Filter sauber zurueck. `pm2 restart pinscout-web` fehlerfrei.
    - Duplikat-Schutz braucht KEINEN Sonderfall: `pin_id` ist bereits
      PRIMARY KEY (`db.js: pinEinfuegenFallsNeu`) - ein Pin, der schon
      ueber Suche/Kette bekannt ist, wird beim Board-Import einfach
      uebersprungen (`status='doppelt'` nur bei echtem Bild-Duplikat via
      phash, ein bereits bekannter `pin_id` zaehlt separat als
      `doppelt_gesehen`-Erhoehung, kein neuer Eintrag).
    - `dbMod.pinExistiert()` (billiger Lesezugriff) verhindert, dass ein
      im RSS-Feed bereits bekannter Pin ueberhaupt erst angefasst wird.
    Live getestet (echtes Board, kein Mock): 1. Durchlauf wegen des
    Login-Wall-Problems 0 Pins (siehe oben), 2. Durchlauf (RSS+Pin-Detail-
    Versuch) ebenfalls 0 (e1_-ID-Problem, siehe oben), 3. Durchlauf (RSS+CDN,
    EIN RSS-Wiederholungsversuch noetig) **25 von 26 gelisteten Pins
    erfolgreich verarbeitet** (1 Eintrag ohne passendes `<description>`-
    Bild-Tag uebersprungen): 12 Duplikate (schon ueber Suche/Kette bekannt),
    13 `angenommen` (Stufe 1, `keine_herzen=1`, davon 3 mit
    `sprache_im_bild='andere'` - vor der Sprachfilter-Erweiterung
    desselben Tages zunaechst als `falsche_sprache` aussortiert, danach
    nachtraeglich zurueckgeholt, siehe oben) - alle 13 ueber die normale
    Vision-/Endbewertungs-Pipeline bis zur Durchsicht durchgelaufen,
    erscheinen dort nachweislich ganz oben mit `vonDir:true`.
    `pm2 restart pinscout pinscout-web pinscout-vision` fehlerfrei.
25. **Vorab-Automatik im Zuordnen-Dialog (Auftrag 2026-12-16): Layout/Bild
    schon beim Zuordnen festlegen, damit Analyse/Bild/Voiceover im
    Memecutter-Hintergrund laufen, ohne dass memecutter_40.html dafuer
    offen sein muss** - nutzt memetools bereits lebende API (memetool
    CLAUDE.md Feste Regel #60: `POST /api/mc/import-meme` mit optionalem
    `vorab:{layout,bild,bildOhneText,analyse,text}`), rein additiv zum
    bisherigen Dialog-Ablauf (ohne jede neue Auswahl laeuft alles exakt wie
    vorher).
    - **Schritt 1 (`zdOeffnen()` -> `zdAnalyseStarten()`):** sofort beim
      Oeffnen `POST /api/meme/:id/analyze-vorschau` (neuer Endpunkt,
      `web.js`) - liest das Pin-Bild wie beim bestehenden Import ein
      (`pinBildAlsDataUrl()`, aus dem Zuordnen-Handler herausgezogen, EINE
      gemeinsame Stelle fuer beide Routen) und reicht es als
      Server-zu-Server-Aufruf an memetools `/api/mc/analyze-vorschau`
      durch - der Browser sieht die Memecutter-Zugangsdaten dabei nie
      (gleicher Mittelsmann-Weg wie `/api/memecutter/slots`). Waehrend der
      Antwort laeuft parallel (nicht blockierend) das gewohnte Slot-Laden.
      Spinner (`#zd_analyse_spinner`) verschwindet, sobald die Antwort da
      ist; der erkannte Text (`germanText`) erscheint editierbar in
      `#zd_text` (neues `<textarea>`), das komplette `analyse`-Objekt wird
      in `ZD.analyse` gemerkt. `ZD.meme !== meme`-Vergleich in der
      Antwort/Fehler-Behandlung schuetzt gegen eine spaet eintreffende
      Antwort, falls der Dialog inzwischen fuer ein ANDERES Meme erneut
      geoeffnet wurde.
    - **Schritt 3+4 (Layout/Bild):** `ZD.layout`
      (`null|'textOben'|'textDrauf'|'standard'`) und `ZD.bildModus`
      (`null|'generieren'|'ausschneiden'|'eigenes'|'keins'`), gesetzt ueber
      `zdLayoutSetzen()`/`zdBildModusSetzen()` - per Tastenkuerzel
      (T/D/S bzw. G/A/E/K, siehe Tastatur-Abschnitt unten) ODER per Klick
      auf die neuen Knopfreihen im Dialog (`[data-layout]`/`[data-bild]`,
      aktiver Zustand per `.aktiv`-Klasse). `zdLayoutSetzen()` setzt
      `bildModus` automatisch auf `'generieren'`, falls noch keiner gewaehlt
      war (Punkt 4 im Auftrag: "G ist Standard, sobald ein Layout gewaehlt
      ist") - ueberschreibt dabei NIE einen bereits getroffenen expliziten
      Bild-Entschluss.
    - **Ausschneiden (`ZD.crop={x,y,w,h}` in Prozent der angezeigten
      Bildflaeche):** `zdCropSicherstellen()` zentriert ein Standard-
      Rechteck (`zdCropStandardRechteck()`) fuer das aktuelle Verhaeltnis
      (`zdAktuellesVerhaeltnis()`: 1:1 bei "Text oben", sonst 3:4 - EXAKT
      dieselben Werte wie memetools eigene Gemini-Generierung, siehe
      memetool CLAUDE.md Feste Regel #35/#60) - NUR wenn noch kein Rahmen
      existiert ODER sich (ohne "freies Format") das Verhaeltnis seit der
      letzten Berechnung geaendert hat (`ZD.cropRatioFuer`); ein bereits von
      Hand verschobener/skalierter Rahmen bleibt beim blossen Anzeigen des
      Panels erhalten. Verschieben/Groesse-Aendern laeuft rein ueber Maus-
      Events (`mousedown` auf `#zd_crop_rahmen` bzw. den Eck-Griff
      `#zd_crop_griff`, `mousemove`/`mouseup` global) - EIN gemeinsamer
      Drag-Zustand (`ZD_CROP_DRAG`) fuer beide Modi, Prozent-Umrechnung
      ueber `getBoundingClientRect()` der Box zu Drag-Beginn. Ohne "freies
      Format" wird beim Skalieren das Verhaeltnis erzwungen (Breite zuerst,
      Hoehe daraus abgeleitet, bei Rand-Kollision umgekehrt). Zugeschnitten
      wird das Original-Pinbild DIREKT aus `#zd_crop_img`
      (`src="/bild/:id"`, selber Ursprung wie die Seite selbst - Canvas
      bleibt dadurch "unbefleckt", `toDataURL()` funktioniert) per
      `zdCropDatenUrlErzeugen()`, NUR beim tatsaechlichen Speichern
      aufgerufen (nicht waehrend des Ziehens) - wirft einen Fehler, wenn das
      Bild noch nicht geladen ist, `zdBestaetigen()` bricht dann VOR dem
      Import ab statt kaputte Daten zu schicken.
      **Testumgebungs-Hinweis:** die Bildflaeche (`.zd-crop-box`) MUSS sich
      exakt auf die Groesse des angezeigten Bildes beschraenken
      (`display:inline-block` + `img{max-width:100%;max-height:55vh;
      width/height:auto}`) - mit der frueheren Version
      (`img{width:100%;height:auto}`, keine Hoehenbegrenzung) ragte der
      Rahmen bei hohen/schmalen Pins (z.B. 700×2035px) weit ueber den
      sichtbaren, scrollbaren Dialogbereich hinaus; ein Mausklick auf die
      (nicht gescrollte) Rahmen-Position traf dann tatsaechlich den
      Dialog-HINTERGRUND dahinter und schloss den Dialog mitten im
      Playwright-Test - live reproduziert (`elementFromPoint()` lieferte an
      der berechneten Klick-Position `zuordnendlg` statt des Rahmens), vor
      dem CSS-Fix behoben durch Vergleich der `boundingBox()`-Werte mit dem
      sichtbaren Dialogbereich. Echte Nutzer waeren vom selben Problem
      betroffen gewesen (nicht nur ein Testartefakt) - der CSS-Fix behebt
      also ein echtes UX-Problem, nicht nur den Test.
    - **Eigenes Bild:** `zdEigenesBildAusDatei(datei)` liest ein `File`
      per `FileReader.readAsDataURL()` in `ZD.eigenesBildDataUrl` und zeigt
      eine Vorschau (`#zd_eigenes_preview`). Erreichbar per Drag&Drop auf
      `#zd_eigenes_wrap` ODER per Strg+V - der `paste`-Listener haengt
      GLOBAL am `document` (kein bestimmtes Element muss fokussiert sein),
      gated auf `ZD.offen && ZD.bildModus==='eigenes'`.
    - **`zdVorabBauen()`** baut das `vorab`-Objekt aus dem aktuellen
      Dialog-Stand: `bild:'ausschneiden'`/`'eigenes'` werden beide zu
      `vorab.bild='eigenes'` + `bildOhneText` (Ausschneiden: frisch aus dem
      Canvas; eigenes Bild: die per Strg+V/Drag&Drop gemerkte data:-URL) -
      memetool unterscheidet server-seitig nicht, WIE das Bild ohne Text
      entstanden ist. `zdTextWurdeGeaendert()` vergleicht das Textfeld
      gegen `ZD.germanTextAuto` - nur bei einer echten Aenderung wird
      `vorab.text` ueberhaupt mitgeschickt (memetool nimmt sonst den Text
      aus `vorab.analyse`). **Ohne jede Auswahl (kein Layout, kein
      Bild-Tastendruck) UND ohne fertige Analyse -> `undefined`** (komplett
      wie vor diesem Auftrag, kein `vorab`-Feld im Request). Ohne jede
      Auswahl, aber Analyse fertig -> trotzdem
      `{bild:'keins', analyse, [text]}` (spart memetools eigene zweite
      Analyse, siehe Auftrag).
    - **Tastatur (`#zuordnendlg`-Zweig im globalen `keydown`-Handler):**
      T/D/S/G/A/E/K wirken NUR, wenn `document.activeElement` KEIN
      `INPUT`/`SELECT`/`TEXTAREA` ist - dieselbe Buchstaben koennen
      schliesslich jederzeit im Suchfeld (Thema), im Stufe-Feld oder im
      neuen Textfeld getippt werden. Enter speichert wie bisher ueberall,
      AUSSER im Textfeld MIT gehaltener Shift-Taste (dort Standard-
      Browser-Verhalten: Zeilenumbruch). Pfeil hoch/runter navigieren
      weiterhin die Slot-Kandidaten, AUSSER der Fokus liegt im Textfeld
      (dort muss der Cursor normal zeilenweise wandern koennen).
    - **Erfolgs-Toast:** `zdHintergrundHinweis()` haengt einen kurzen
      Klartext-Hinweis an ("Analyse + Bild + Voiceover werden im
      Hintergrund erzeugt.") - Voiceover steht darin IMMER (laeuft seit
      memetool Feste Regel #60 nach JEDER Analyse automatisch, unabhaengig
      von dieser Auswahl hier), "Bild" nur bei `bild==='generieren'`,
      "Analyse" nur wenn `vorab.analyse` NICHT mitgeschickt wurde (memetool
      analysiert dann selbst nach).
    - Getestet (Playwright, `page.evaluate()`-Aufrufe der Dialog-Funktionen
      statt echter Tastendruecke - siehe naechster Punkt, wieso): Analyse-
      Spinner/Text-Uebernahme, Layout/Bild-Knopf-Zustaende, Crop-Verhaeltnis
      bei Layout-Wechsel (1:1 <-> 3:4, inkl. Maus-Verschieben/Vergroessern
      per Eck-Griff mit und ohne "freies Format"), eigenes Bild per
      simuliertem `File`-Objekt, Shift+Enter=Zeilenumbruch vs. Enter=
      Speichern, Buchstaben im Suchfeld/Textfeld loesen NICHTS aus. EIN
      echter Import in einen `ZZZTEST`-Slot (Layout "Text oben", Bild
      "keins" - bewusst ohne `bild:'generieren'`, um keine unnoetigen
      Gemini-Kosten fuer einen reinen Verkabelungstest auszuloesen):
      `meme.json` zeigte `layout:"textOben"`, `vorab:{layout:"textOben",
      bild:"keins",...}`, die volle (wiederverwendete) Analyse OHNE
      zweiten Claude-Aufruf, korrekt KEIN generiertes Bild, UND die seit
      Feste Regel #60 automatische Voiceover-Spur (echte ElevenLabs-Kosten,
      unvermeidbar/unabhaengig von dieser Auswahl) - Slot danach per
      `POST /api/mc/delete-slot` wieder geloescht, `find ... -iname
      "*zzztest*"` leer bestaetigt.
    - **Wichtiger Test-Vorfall (2026-12-17), fuer kuenftige Sessions:** ein
      fruehes Testskript klickte versehentlich auf den Dialog-HINTERGRUND
      (`#zuordnendlg`, deckt den ganzen Bildschirm ab) statt auf ein
      Element INNERHALB des Dialogs - das schloss den Dialog unbemerkt,
      woraufhin nachfolgende simulierte Tastendruecke (eigentlich fuer
      T/A/S gedacht) ins Hintergrund-RASTER durchschlugen: `a` loeste dort
      `aktionAussortiert()` auf dem zuletzt per Klick "ausgewaehlten" Pin
      aus, `s` loeste `aktionStern()` aus - das ist ein ECHTER Pinterest-
      Seitenaufruf (`src/board.js`), der als Sperrverdacht gewertet wurde
      und automatisch die bestehende 24h-Notbremse (Feste Regel #5)
      ausgeloest hat. **Lehre:** beim Testen des Zuordnen-Dialogs PER
      DESIGN nie `page.keyboard.press()` fuer Buchstaben-Kuerzel verwenden,
      wenn nicht nach JEDEM einzelnen Druck per
      `page.locator('#zuordnendlg.offen').isVisible()` bestaetigt wird,
      dass der Dialog noch offen ist (der globale Handler faengt Buchstaben
      nur ab, SOLANGE `ZD.offen` true ist - schliesst sich der Dialog
      unbemerkt, landen weitere Tasten OHNE jede Fehlermeldung im Raster,
      moeglicherweise mit echten Pinterest-Folgen). Noch sicherer (seit
      diesem Vorfall der bevorzugte Weg, Nutzer-Vorgabe 2026-12-17): Layout/
      Bild-Auswahl beim Testen IMMER per `page.evaluate(() =>
      zdLayoutSetzen(...)/zdBildModusSetzen(...))` direkt aufrufen statt
      echte Tasten zu simulieren - testet dieselbe Funktion, die der
      Tastatur-Handler auch aufruft, ohne JEDES Leck-Risiko ins Raster.
      Zwei betroffene echte Pins (ein `aussortiert`-Flag, der Stern-Pin)
      sowie ein spaeterer Kollisions-Fall (ZZZTEST-Testpin bekam durch
      einen echten, zeitgleichen Durchgang des Nutzers zusaetzlich
      `aussortiert=1`, waehrend mein Test ihn als `verwendet=1` importierte)
      wurden jeweils einzeln mit dem Nutzer geklaert und manuell korrigiert
      (`dbMod.memeAussortiertSetzen`/`memeVerwendetSetzen`) - siehe
      `pinterestSperrStatus` fuer den aktuellen Stand der 24h-Sperre
      (`db.pinterestEntsperren()` NUR nach expliziter Nutzer-Entscheidung,
      nie automatisch vor Ablauf, siehe Feste Regel #5).
    `pm2 restart pinscout-web` fehlerfrei (nur `web.js` geaendert -
    `public/index.html` wird wie immer direkt von der Platte ausgeliefert,
    kein Neustart noetig).

26. **Zuordnen-Dialog: HTTP 413 beim Speichern + Ausschneide-Rahmen
    (2026-12-22, umgesetzt aus einer claude.ai-Sitzung ueber GitHub).**
    - `web.js`: `express.json({limit:'60mb'})` - "Ausschneiden"/"Eigenes
      Bild" schicken das Bild als data:-URL, der Express-Standard (100kb)
      lehnte jeden Zuordnen-Aufruf damit ab (Fehler "HTTP 413").
    - Rahmen: Anfasser an allen vier Ecken (`.zd-crop-ecke`, Modus `'ecke'`,
      gegenueberliegende Ecke bleibt stehen), Klick ins Bild ausserhalb des
      Rahmens setzt ihn dorthin und zieht direkt weiter. Wird ein Zug
      ausserhalb des Dialogs losgelassen, schliesst der folgende Klick auf
      den Hintergrund den Dialog nicht mehr (`ZD_CROP_GERADE_GEZOGEN`).
    - Festes Verhaeltnis (1:1/3:4) wird jetzt ueber die Bildgroesse in
      Prozent der Bildflaeche umgerechnet (`zdVerhaeltnisInProzent()`) -
      vorher galt w%=h%, also bei nicht quadratischen Bildern ein falsches
      Format. Rahmen wird nach dem Laden des Bildes neu zentriert.
    - Standard + Generieren: Haken "+ Bild ohne Text dazu" (Taste O,
      `#zd_ohnetext`) -> `vorab.ohneTextDazu:true`. Ohne Haken erzeugt
      memetool nur noch das Bild mit Text (memetool Feste Regel #61).
    Getestet per Playwright gegen eine statische Kopie der Seite (1:1-Rahmen
    in Pixeln, Ecke nw, Bildklick+Zug mit Loslassen ausserhalb -> Dialog
    bleibt offen, Haken/Taste O im vorab-Objekt). Nicht live mit echtem
    Zuordnen getestet.

27. **Karteileichen in `laeufe` + "Von dir" bei Mindest-Stufe (2026-12-22,
    umgesetzt aus einer claude.ai-Sitzung ueber GitHub).**
    - Ursache der dauerhaft "laufenden" Kette-Eintraege: eine Kette lebt
      ueber mehrere Einheiten des Tageslaufs (`ketteState`) und wurde nur
      bei ihrem regulaeren Ende abgeschlossen - endete der Tageslauf vorher
      (Ziel/Zeitlimit/Abbruch/Fehler) oder warf `kettenSchrittAusfuehren()`,
      blieb die Zeile auf `'laeuft'`. Jetzt: Fehler im Schritt -> `'fehler'`
      (`kettenschritt_fehler`); `taeglichenLaufDurchfuehren()` ist ein
      Wrapper mit `finally`, der eine noch offene Kette
      (`offeneKettenLaufId`) als `'fertig'`/`tageslauf_beendet` schliesst.
      Altlasten: `db.verwaisteLaeufeAbschliessen(db, 6)` beim Start von
      `haupt()` setzt alles, was seit >6 h auf `'laeuft'` steht, auf
      `'fehler'`/`verwaist`.
    - "📌 Von dir (N)" zaehlte alle offenen Board-Pins, die Liste blendete
      sie aber bei gesetzter Mindest-Stufe aus (Board-Pins haben keine
      Herzen -> Stufe 1). `memesBedingungenBauen()`: `punkteVon` gilt nicht
      fuer `quelle='board'` (wie der Herz-Filter, Feste Regel #24).
      Vermutete, nicht live bestaetigte Ursache fuer "24 von dir, aber
      keine angezeigt".
    SQL per sqlite3 mit Testtabellen geprueft; nicht live gegen pins.db.

28. **"Zuruecksetzen" beim Schleifenwaechter war innerhalb der Stunde
    wirkungslos (2026-12-22).** `waechterZuruecksetzen()` loeschte nur das
    Stopp-Flag, nicht die Zaehl-Eimer - der naechste Browser-Start zaehlte
    in derselben Stunde weiter (11 -> 12) und loeste sofort wieder aus. Jetzt
    werden `browser_starts_stunde`/`laeufe_stunde`/`fehler_minute` mit
    zurueckgesetzt. Ausloeser am 22.12. vermutlich die abgelaufenen Cookies
    (jeder Lauf scheiterte an der Anmeldung), nicht live geprueft.

29. **Board-Import nur noch per Knopf (2026-12-22, Nutzer-Vorgabe).** Knopf
    "📌 Board jetzt abholen" neben "Jetzt suchen" -> `POST
    /api/board-import/jetzt` legt `laufsteuerung.board_import_angefordert=1`
    an; `boardImportSchleife()` prueft jetzt alle 5 s (statt 60 s) und holt
    die Anforderung atomar ab (`boardImportAnforderungAbholen()`), laeuft
    sofort - unabhaengig vom Intervall und vom Schleifenwaechter (kein
    Browser, nur RSS + Bild-CDN), eine aktive Pinterest-Sperre gilt weiter.
    Klartext-Status in `board_import_status` ('angefordert'/'laeuft'/
    'fertig: ...'/'fehler: ...'), abgefragt ueber `GET
    /api/board-import/status`, die Oberflaeche zeigt ihn neben dem Knopf und
    als Toast. Haengendes 'laeuft' nach einem Neustart wird beim Start der
    Schleife auf 'fehler: unterbrochen' gesetzt. Automatik nur noch mit neuer
    Einstellung `boardImportAutomatisch: true` (Standard false);
    `boardImportAktiv`/`boardImportIntervallMinuten` gelten nur noch fuer die
    Automatik. Getestet: SQL der Abhol-Funktion, Oberflaeche per Playwright
    gegen eine statische Kopie mit gemockten Antworten. Nicht live.

30. **Bilderkennung auf Claude Haiku 5.5 umgestellt (2026-12-22, Nutzer-
    Vorgabe).** Haiku 4.5 hat Bildtext oft uebersehen (Pins faelschlich unter
    "Ohne Text"). `src/klassifizierung.js`: `VISION_MODELL='claude-haiku-5-5'`
    (laut Preisliste $0.10/$0.50 pro Mio. Tokens statt $1/$5), `max_tokens`
    4000 (Denken zaehlt mit). Rueckfall: wird Haiku 5.5 mit HTTP 400/404
    abgelehnt, wird derselbe Aufruf einmal mit `VISION_MODELL_ALT`
    (Haiku 4.5, max_tokens 500) wiederholt und ins Fehlerlog geschrieben.
    `jsonAusAntwortZiehen()` nimmt zusaetzlich das erste `{...}`, falls das
    Modell Text drumherum schreibt. Neuer Knopf unter "Ohne Text": "🔁 Alle
    mit neuem Modell nochmal pruefen" -> `POST /api/ohne-text/neu-pruefen`
    -> `db.ohneTextNeuPruefen()` (status='vorgemerkt', tags_json=NULL,
    vision_versuche=0, punkte=NULL fuer alle `ohne_text`-Pins mit Datei) -
    `pinsFuerVision()` holt sie im naechsten Zyklus normal ab. Nicht live
    gegen die API getestet (SQL + JSON-Extraktion isoliert geprueft).

31. **Aktivitaetsanzeige im Kopf (2026-12-22, Nutzer-Wunsch).** Neue Zeile
    `#aktivzeile` unter der Kopfzeile (`aktivzeileRendern()`): pro gerade
    aktivem Teil ein Eintrag mit drehendem Kreis - Sammler-Lauf (Suchbegriff
    + Fundzahl aus `lauf`), "startet gleich" (manueller Start angefordert),
    Board-Abholen (`boardImport` aus `/api/kopf`), Downloads
    (`wirdGeladen` = Pins mit status 'wird_geladen'), Bilderkennung
    (`statistiken.wartetAufVision`). Sonst "💤 Gerade laeuft nichts". Solange
    etwas aktiv ist, pollt die Seite zusaetzlich alle 5 s (`KOPF_AKTIV`).
    Getestet per Playwright gegen eine statische Kopie (Render-Funktion).

32. **Kopf aufgeraeumt (2026-12-22, Nutzer-Wunsch).** Per CSS ausgeblendet
    (Code bleibt, zum Zurueckholen die Regeln entfernen): Zaehler in der
    Kopfzeile (`.kopfzeile .statgrp` - gesammelt/vorgemerkt/geprueft/...,
    "wartet auf Bilderkennung"), die Laufzeile (`#laufzeile`, "noch kein
    Lauf"/"als Naechstes", steckt jetzt in der Aktivitaetszeile) und in der
    Heute-Zeile `.kopf-detail` ("Pinterest-Zugriff frei", "Sprache pruefen"
    - steht schon als Chip in der Filterleiste -, "unter Mindest-Herzen
    ausgeblendet", "ohne bekannte Herzzahl"). Sichtbar bleiben: Status-
    Punkte, Aktivitaetszeile, "Heute: X neue Funde · Y zugeordnet",
    Tageslimit (nur wenn erreicht oder <= 15 uebrig), Pinterest-Sperre und
    "Suchbegriff-Liste leer" (nur wenn zutreffend), Themen-Zeile.

33. **Board angemeldet lesen + neue Duplikat-Regel (2026-12-22, Nutzer-
    Vorgabe).** Ursache fehlender Board-Memes: der RSS-Feed liefert nur die
    ~25 neuesten Pins. `boardImportDurchfuehren()` liest jetzt zuerst das
    Board mit den Cookies (`boardMitBrowserLesen()`, rein lesend, Scroll +
    Mitschnitt; Pin zaehlt nur, wenn `board.url` zum Board-Pfad passt oder er
    ohne board-Feld aus einer BoardFeedResource-Antwort kommt; die ersten
    Pins aus den `__PWS*`-JSON-Skripten im HTML). Komplett alle
    `boardVollLesenTage` (7) Tage bzw. beim ersten Mal, sonst nur bis
    `boardScrollsOhneNeues` (2) Scrolls ohne unbekannten Pin, hoechstens
    `boardMaxScrolls` (40). Jeder Scroll zaehlt gegen das Tageslimit. RSS
    bleibt Ergaenzung/Rueckfall (Cookies abgelaufen, Tageslimit, Fehler ->
    Hinweis im Status). `boardMitLoginLesen:false` = nur RSS wie vorher. Der
    Knopf oeffnet dafuer einen eigenen Browser (zaehlt nicht beim Waechter).
    **Bekannte Board-Pins** (`db.boardPinBekanntBehandeln()`): frueher
    verworfene (doppelt, kein Meme, ohne Text, Sprache, Herzen, aussortiert)
    werden zurueckgesetzt und laufen neu durch; offene werden als "von dir"
    markiert; schon zugeordnete/"schon verwendet" kommen NICHT wieder.
    **Duplikat-Regel fuer alle Quellen** (`db.sperrendePhashes()`, ersetzt am
    Aufrufort `allePhashes()`, das bleibt stehen): ein aehnliches Bild sperrt
    nur noch, wenn es in den letzten `duplikatSperreTage` (21) Tagen
    zugeordnet wurde, gerade in der Durchsicht/Verarbeitung liegt, oder
    (nur fuer Suche/Kette/Aehnliche) aussortiert wurde. Board-Pin trifft
    offenen Pin anderer Quelle -> der wird "von dir". Bekannte pin_ids aus
    der Suche werden weiterhin nicht neu aufgenommen. memetool laesst die
    gleiche Pin-URL ebenfalls nach 21 Tagen wieder zu (memetool #64).
    Getestet: DB-Funktionen mit Testzeilen, Board-Filter mit Test-JSON. NICHT
    gegen echtes Pinterest getestet (Projektregel).

34. **Bereich "Duplikate" unter Erweitert (2026-12-22, Nutzer-Wunsch).**
    Als Duplikat aussortierte Pins (`status='doppelt'`, neueste 150) mit
    Fund-Bild, dem Meme, dem er gleicht, und dem Grund (schon zugeordnet am
    .../liegt in der Durchsicht/aussortiert/wird verarbeitet). Neue Spalte
    `doppelt_von` (gesetzt in `pinHerunterladenUndFinalisieren()`); fuer
    aeltere Duplikate sucht `GET /api/doppelt` das Vorbild nachtraeglich per
    phash. Haken "nur von deinem Board". Knopf "↩ Trotzdem in die
    Durchsicht" (`POST /api/meme/:id/doppelt-zurueckholen` ->
    `db.pinDoppeltZurueckholen()`: `status='wird_geladen'`,
    `duplikat_ignorieren=1`); `boardImportSchleife()` holt solche Pins alle
    5 s ab und laedt sie OHNE Duplikat-Pruefung (nur Bild-CDN, kein
    Seitenaufruf), danach normale Bilderkennung. Getestet: DB-Funktionen
    mit Testzeilen, Inline-JS-Syntax. Nicht live.

35. **Bereiche unter Erweitert einzeln aufklappbar + "Von dir" zeigte zu
    wenig (2026-12-22, Nutzer-Meldung).**
    - Ohne Text/Duplikate/Abgeschlossene Laeufe/Statistik sind
      `<details class="st-falt" id="falt_...">`, Standard zu, Zustand in
      localStorage (`pinscout_falt_...`), Anzahl in der Ueberschrift
      (`faltAnzahl()`; "100+"/"150+" = Listen-Limit erreicht).
    - "Von dir (32)", aber nur 8 Kacheln: `memesBedingungenBauen()` wandte
      die Mindest-Herzen-Grenze auch auf Board-Pins an, sobald sie eine
      Herzzahl hatten (seit #33 moeglich). Jetzt `quelle = 'board' OR ...`.
    - Nachtrag (selber Abend, "Von dir (27)" bei leerer Liste): der Zaehler
      nutzt jetzt dieselbe Bedingung wie die Liste (`memesAnzahl()`), und
      `kopfLaden()` laedt das Raster von selbst neu, wenn es bei "Von dir"
      leer ist, der Zaehler aber > 0 (`VONDIR_NACHGELADEN`).

36. **Nutzer-Aenderungen liegen in `config/lokal/` (2026-12-23, Nutzer-
    Vorgabe).** Vorher schrieb die Oberflaeche in die versionierten Dateien
    `config/begriffe.json`/`config/einstellungen.json` - das blockierte das
    automatische GitHub-Pull (echter Vorfall 22.12.: Suchbegriff
    "Geschichte" entfernt, zwei Commits standen fest). Jetzt laedt und
    speichert alles ueber `src/konfig.js`: `config/lokal/einstellungen.json`
    (gitignored) enthaelt nur die geaenderten Schluessel und gewinnt gegen
    `config/einstellungen.json`; `config/lokal/begriffe.json` ist die
    komplette Liste und ersetzt `config/begriffe.json`, sobald sie existiert.
    **Folge:** einen Wert, den der Nutzer in der Oberflaeche geaendert hat,
    aendert ein Commit an `config/einstellungen.json` NICHT mehr, ebenso
    wirken Commits an `config/begriffe.json` nicht mehr, sobald die lokale
    Liste existiert. Nie `require('./config/einstellungen.json')` verwenden.
    Die Neustart-Liste in `/root/pinscout-autodeploy.sh` muss
    `src/konfig.js` fuer alle drei Prozesse kennen.

37. **Board-Reserve im Tageslimit (2026-12-23, Nutzer-Vorgabe).** Die Suche
    stoppt bei `sammlerMaxSeitenaufrufeProTag` minus
    `db.boardReserveOffen()`: 41 (`boardMaxScrolls` + 1), solange komplettes
    Lesen des Boards ansteht, sonst `boardReserveKurz` (10), abzueglich der
    heutigen Board-Aufrufe (`board_aufrufe_heute`), hoechstens das halbe
    Tageslimit. Board-Import (`zugriffFuer:'board'`) und Stern-Knopf
    (`'nutzer'`) nutzen das volle Limit; das harte Limit gilt weiter fuer
    alle (`browser.js: tageslimitFuer()`). Erreicht der Board-Import mitten
    im Lesen das Limit, bleiben die gelesenen Pins erhalten und komplettes
    Lesen bleibt faellig. Ein schon beendeter Tageslauf startet nicht neu,
    wenn die Reserve danach frei wird. Getestet mit Test-DB, nicht live.

38. **Fehlalarm-Sperre durch Board-Kurz-IDs (2026-12-23, echter Vorfall).**
    "Aehnliche Pins" oeffnete die Detailseite eines zugeordneten Board-Pins
    mit RSS-Kurz-ID (`e1_...`, siehe #24) - Pinterest liefert dafuer eine
    leere Seite, das loeste die 24h-Sperre aus. Jetzt nehmen
    `naechsterZugeordneterFuerAehnliche()`/`naechsterKettenStart()` nur rein
    numerische IDs, und `geheZuUndPruefen()` lehnt `/pin/e1_` vor dem Aufruf
    ab (normaler Fehler, keine Sperre; betrifft auch den Stern-Knopf).
    Neuer Knopf im Sperr-Banner (`POST /api/pinterest/entsperren`, mit
    Rueckfrage, nie automatisch): hebt die Sperre auf und gibt den
    abgebrochenen Tageslauf wieder frei; das Tageslimit gilt weiter.

## Weboberflaeche (`public/index.html`)

Standard-Einstieg ist der **Durchgeh-Modus** (`durchgehenStarten()`, ein Pin
nach dem anderen), NICHT das Raster - `?raster=1` in der URL oeffnet direkt
das Raster zum gezielten Filtern. Der Steuerungsbereich zeigt
**"Prozesse" + "Betriebsmodus" + Warteschlange + Suchbegriff-Liste direkt
sichtbar** (seit Schritt 4, 2026-10-13: Sammeln laeuft wieder ueber die
Suche, beide Bloecke sind damit der Haupt-Workflow, nicht mehr Beiwerk).
Nur noch "Abgeschlossene Laeufe" (= der Verlauf fuer Warteschlange/Liste)
liegt eingeklappt unter "Erweitert" (`#st_erw_kopf`/`#st_erw_inhalt`).
Suchbegriff-Liste zeigt pro Begriff "zuletzt gesucht am" + "Memes beim
letzten Mal" (`db.js: begriffeLetzteLaeufe()`, aus der `laeufe`-Tabelle
abgeleitet) zusaetzlich zur seit jeher kumulierten Gesamtzahl
(`begriffeStatistiken()`) - beide Werte haben unterschiedliche Bedeutung,
nicht verwechseln. `#st_kein_suchstoff`-Hinweis erscheint, wenn
Warteschlange UND Liste beide leer sind (`/api/kopf`:
`suchstoffVorhanden`) - jede Aenderung an Warteschlange/Liste ruft
zusaetzlich `kopfLaden()` auf, damit der Hinweis sofort (nicht erst nach
bis zu 15s durch den Poll-Intervall) verschwindet/erscheint. Oben in der
Kopfzeile zeigt der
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
  findMemeByHerkunftUrl`). Die Meme-Analyse (deutscher Text) laeuft seit
  Punkt 6 (2026-10-13, siehe memetool CLAUDE.md) serverseitig im
  Hintergrund, sofort nach dem Import - NICHT mehr erst, wenn jemand
  memecutter_40.html oeffnet. Die eigene `wortanzahl_im_bild` wird dabei
  als `wortanzahlSchaetzung` mitgeschickt (fuer memetools VOLL-Pruefung,
  solange die Analyse dort noch laeuft). Der Zuordnen-Dialog zeigt
  Slots mit laufender Analyse als "⏳ wird analysiert" (`s.wirdAnalysiert`
  aus `/api/memecutter/slots`).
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

## Schritt 6 (2026-10-26): Stufen-Bewertung + Tagesplan-Zeitzone

- **"unklar" bekam bis zu diesem Fix hart Stufe 1, unabhaengig von der
  Herzzahl** (`src/endbewertung.js: endbewertungDurchfuehren()`, echter
  Fehlerbericht: Hamster-Pin mit 2310 Herzen/"unklar" zeigte Stufe 1
  statt 6). `stufeFuerHerzen()` legt "unklar" jetzt auf dieselbe
  (strengere) englische Tabelle wie `mindestHerzenFuerSprache()` - vorher
  wurde fuer "unklar" ueberhaupt nicht ueber die Tabelle gerechnet.
- **Punkt-Abzug fuer weiche Markierungen (echte_personen/
  nicht_uebersetzbar/videobild) ist deaktiviert** (Nutzer-Vorgabe
  2026-10-26) - `weicheMarkierungen()` (`klassifizierung.js`) bleibt
  unveraendert bestehen, wird aber von `endbewertung.js` nicht mehr fuer
  die Punktzahl aufgerufen. Stattdessen liefert `web.js:
  memeFuersFrontendFormen()` ein `weicheMarkierungen[]`-Feld pro Meme,
  `public/index.html` zeigt es als neutrale Hinweis-Badges
  (🧑/🌐/🎞, Klasse `.badge.hinweis`) im Raster - rein informativ,
  aendert nichts an der Punktzahl/Sortierung.
- **Tagesplan-Start lief faktisch nach UTC, nicht nach deutscher Zeit**
  (Server-Systemzeitzone ist `Etc/UTC`, siehe `timedatectl` - keine
  eigene Sommerzeit). `index.js: zeitplanErreicht()` verglich gegen
  `jetzt.getHours()` (= UTC-Stunden) - "06:00" bedeutete dadurch vor der
  Zeitumstellung am 25.10. tatsaechlich 08:00 deutscher Zeit (MESZ,
  UTC+2), seitdem 07:00 (MEZ, UTC+1). Jetzt explizit gegen
  `Intl.DateTimeFormat(..., {timeZone:'Europe/Berlin'})` verglichen -
  startet ganzjaehrig, auch ueber kuenftige Zeitumstellungen hinweg, zur
  selben deutschen Uhrzeit.

## Offene Punkte

- **2026-12-22: Karteileichen behoben (siehe Feste Regel #27).** Cookies
  weiterhin abgelaufen (Nutzer muss neu exportieren).
- **2026-12-22: Pinterest-Login-Cookies abgelaufen + 28 Karteileichen in
  `laeufe` mit `status='laeuft'` seit 2026-11-24.** Beim Einrichten der
  GitHub-Anbindung (siehe dort) entdeckt, nicht behoben. Cookies muessen
  neu exportiert/hochgeladen werden (siehe "Login"); die Karteileichen
  entstehen offenbar reproduzierbar, sobald der allererste `quelle='kette'`-
  Versuch des Tages fehlschlaegt - die Zeile wird dann nie auf `'fehler'`
  umgesetzt. `laufAktuell()` (fuer die Kopf-Anzeige) ist davon unkritisch
  betroffen (zeigt im Zweifel einen lange "laufenden" Eintrag). Ursache im
  Fehlerpfad von `index.js`/`quelle='kette'` noch nicht gesucht.
- **2026-10-13 (spaeter am Tag): Punkt 4+5 (Filterleiste/Themen-Casing +
  allgemeine Schleifenwaechter) - ABGESCHLOSSEN, siehe "Feste Regeln"
  #11/#12.**
- **2026-10-13 (noch spaeter am Tag): Punkte 1-3 (Startansicht, Zuordnen-
  Dialog, Mindest-Herzen) + Punkte 6-7 fuer memetool - ABGESCHLOSSEN,
  siehe "Feste Regeln" #13/#14/#15 und memetool CLAUDE.md.** Die Punkte
  1-3 waren die zuvor fehlenden Punkte aus der obigen Liste, sind damit
  nachtraeglich eingetroffen und erledigt.
- **2026-10-13: 429-Ursachen-Untersuchung + Umbau auf Suche statt
  Startseite (Schritt 0-5) - ABGESCHLOSSEN, Sammler wieder aktiv:**
  - Schritt 0 (ohne jede Anfrage): erneuter Vollaudit - kein Prozess/Cron
    konnte Pinterest erreichen, bestaetigt.
  - Schritt 1 (gezielte Minimal-Tests, siehe "Feste Regeln" #9): Startseite
    ist das Problem, nicht Bot-Erkennung generell, nicht die Suche.
  - Schritt 2: Startseite komplett entfernt (`browserStarten()` navigiert
    selbst nirgendwo mehr hin, siehe "Feste Regeln" #9) - dabei eine echte
    Luecke gefunden+geschlossen: der manuelle Knopf konnte die Startseite
    IMMER ausloesen, unabhaengig vom (jetzt entfernten) Schalter.
  - Schritt 3: Warteschlange + Suchbegriff-Liste aus "Erweitert" in den
    sichtbaren Hauptbereich verschoben, "zuletzt gesucht am"/"Memes beim
    letzten Mal" ergaenzt.
  - Schritt 4: neue Lauf-Logik (siehe "Feste Regeln" #10) - Warteschlange
    zuerst, dann Liste, "Aehnliche Pins" jetzt von Zuordnungen statt
    Such-Rang. **Dabei ein echter Vorfall:** `istHeutigerSammlerLaufSchon
    Gestartet()` pruefte noch auf das nicht mehr existierende
    `quelle='startseite'`, fand nie einen Treffer -> der "grosse Lauf"-
    Trigger loeste sich nach dem Leerlaufen von Warteschlange+Liste
    SOFORT wieder aus (Hochfrequenz-Browser-Start/Stop-Loop, kein
    Pinterest-Zugriff dabei, aber echter unkontrollierter
    Ressourcenverbrauch) - gefunden+behoben (Commit `4016089`): eigener
    Marker `laufsteuerung.letzter_grosser_lauf_tag` statt Ableitung aus
    `quelle`.
  - **Schritt 5 (2026-10-13, erledigt):** Nutzer hat selbst "Dumme Memes"
    (de) + "Relatable memes" (en) in die Warteschlange eingetragen, Sperre
    aufgehoben, Lauf unter Aufsicht durchgefuehrt. Ergebnis: 881 Pins
    gesehen, 59 Seitenaufrufe, 0 Werbung (Stichprobe), kein 429. Herzen
    kommen MIT Login auf der Suche zuverlaessig mit (ohne Login: komplett
    leer, siehe "Feste Regeln" #9). Stufen (`punkte`) + Sprache bei allen
    bisher angenommenen Pins korrekt gesetzt (Verteilung 1-6, "unklar"
    korrekt mit `sprache_pruefen=1`). **`sammlerZielMemesProTag` auf 60
    gesetzt, `pinscout` laeuft (online, nicht gestoppt) - der 6-Uhr-Lauf
    ist ab morgen aktiv.**
  - **2026-10-08-Sperre (365 Tage, siehe Eintrag unten) wurde vom Nutzer
    am 2026-10-13 ausdruecklich aufgehoben** (`dbMod.pinterestEntsperren()`)
    - Sammeln vom Server laeuft wieder, wie oben beschrieben. Die
      automatische 24h-Notbremse bei einem echten 429 (`sperrstundenBeiVerdacht`)
      bleibt unveraendert aktiv.
- **2026-10-08, Nutzer-Entscheidung: vorerst KEINE Pinterest-Anfragen mehr
  vom Server** (Sammeln soll auf den eigenen PC des Nutzers verlegt werden,
  Details folgen) - **am 2026-10-13 vom Nutzer ausdruecklich aufgehoben,
  siehe Eintrag oben.** Umgesetzt ueber `db.pinterestSperren()` mit 365 Tagen
  statt der sonst ueblichen 24h (kein eigener neuer Schalter - die
  bestehende Notbremse deckt bereits JEDEN echten Pinterest-Zugriff ab,
  siehe Audit unten). **Aufgehoben am 2026-10-13** (siehe Eintrag oben) -
  `pinscout` laeuft seitdem wieder normal (online, taeglicher 6-Uhr-Lauf
  aktiv). `pinscout-web`,
  `pinscout-vision` laufen normal weiter (Bilderkennung, Durchsicht,
  Zuordnen) - diese beiden stellen nachweislich NIE eine echte
  Pinterest-Anfrage (Audit 2026-10-08: einziger `page.goto()` im ganzen
  Projekt ist `browser.js: geheZuUndPruefen()`, einziger Bild-Download
  `src/bild.js: bildHerunterladenUndHashen()` - NUR von `index.js`
  aufgerufen; `web.js`s `/api/meme/:id/stern`-Button [Board-Merken] ruft
  ebenfalls `browserStarten()` auf und war die einzige Luecke, die nach
  Ablauf der vorherigen 24h-Sperre wieder einen echten Request ausgeloest
  haette - durch die lange Sperre jetzt ebenfalls abgedeckt). Kein
  System-Cron/systemd-Timer im Projekt verdrahtet (geprueft:
  `crontab -l`, `/etc/cron.*`, `systemctl list-timers` - nur
  Standard-Ubuntu-Wartungsjobs, nichts projektbezogenes).
- `webPasswort` steht im Klartext in `config/einstellungen.json`, nicht in
  `.env` (inkonsistent zur sonstigen `.env`-Konvention in diesem/im
  memetool-Projekt).
- **2026-10-06, HTTP-429-Vorfall (Original):** ein Bug im frisch gebauten
  Tagesplan-Loop (Schritt 1.2) loeste bei 0 gefundenen Pins SOFORT den
  naechsten Durchlauf aus - 26 Seitenaufrufe in 16 Minuten, Pinterest
  antwortete danach mit HTTP 429. 24h-Pause gesetzt, Fix fuer den Loop selbst
  (Backoff/Abbruch-nach-3-leer) war schon vorher eingebaut gewesen und
  wirkte seitdem korrekt.
- **2026-10-08: zweiter echter HTTP-429-Vorfall + zwei zusaetzliche Bugs
  dabei gefunden, alle behoben:**
  1. Ein **verwaister, nicht-pm2-verwalteter `index.js`-Prozess** (seit dem
     Original-Vorfall vom 6.10. durchgehend gelaufen) fuhr unbemerkt
     06:00-09:00 UTC einen kompletten 180-Minuten-Tagesplan-Lauf
     (449 Durchlaeufe, 0 echte Seitenaufrufe/Pins - vermutlich kaputte
     Browser-Sessions nach 2 Tagen Dauerbetrieb, kein Schaden). Prozess
     beendet, siehe "Feste Regeln" #8 fuer die neue Pruef-Routine nach
     jedem `pm2 stop`.
  2. Der danach folgende, diesmal wirklich beaufsichtigte Testlauf bekam
     SOFORT wieder einen echten HTTP 429 - aber **die automatische 24h-
     Sperre griff nicht** (Bug in `browserStarten()`/`haupt()`, siehe
     "Feste Regeln" #5, behoben in Commit `4c746d7`). Sperre wurde manuell
     gesetzt (bis 2026-10-09 ca. 17:47 UTC).
  3. Zwei weitere verwaiste `warteschlange`-Eintraege (Sept. 14/28, Status
     noch `'laeuft'`) haetten bei einem Neustart sofort einen echten
     Such-Lauf ausgeloest (`warteschlangeNaechsterWartenderEintrag`
     bevorzugt `'laeuft'`-Eintraege) - geschlossen.
  **Status:** `pinscout` gestoppt, `quelleStartseiteAktiv` bewusst auf
  `false` (verhindert den automatischen 6-Uhr-Trigger) bis zum naechsten,
  vom Nutzer freigegebenen Testversuch NACH Ablauf dieser zweiten Sperre.
  `sammlerZielMemesProTag` bleibt bei 10 (Testwert, noch nicht auf 60
  zurueckgesetzt - der Testlauf war ja nicht sauber). Automatischer
  6-Uhr-Tageslauf bleibt deaktiviert, bis ein Testlauf wirklich ohne 429
  durchlief. Schritt 3.1 (geheimes Board) wartet weiterhin separat auf
  Nutzer-OK.
- **HEIF/AVIF-Fix (B2, Commit `f797c58`): die 11 feststeckenden Pins sind
  erledigt** - automatisch am 2026-10-07 beim ersten `pm2 restart pinscout`
  nachverarbeitet (`unterbrocheneDownloadsFortsetzen()` laeuft bei jedem
  Start). Alle 11 erfolgreich (0 weiterhin fehlgeschlagen), 3 davon kamen
  bis `status='angenommen'` durch die volle Vision-Pipeline.
- **B1-Nachbewertung bestehender Pins steht noch aus:** die neue
  deterministische Spracherkennung (siehe "Feste Regeln" #6) kann nur auf
  Pins angewendet werden, die bereits ein `original_text`-Feld haben - das
  gab es vor diesem Umbau nicht, daher hat KEIN bestehender Pin es.
  **Nutzer-Entscheidung:** nur Pins neu bewerten, die der Nutzer noch NICHT
  durchgesehen hat (`status='angenommen' AND verwendet=0 AND
  aussortiert=0`) - am 2026-10-07 waren das 10 Pins. Vorher Anzahl +
  geschaetzte Kosten nennen und auf explizites OK warten, bevor der
  erneute Vision-Durchlauf (= echte API-Kosten) angestossen wird.

