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
