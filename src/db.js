// db.js - SQLite-Zugriff fuer PinScout.
//
// Alle Spalten aus dem Schritt-1-Plan werden gleich angelegt, auch die, die
// dieser Schritt noch nicht befuellt (wortanzahl_im_bild, sprache_im_bild,
// witz_uebersetzbar, ist_meme, meme_sicherheit) - damit die naechsten Schritte
// (Bilderkennung, Oberflaeche) keine Migration brauchen.

const path = require('path');
const Database = require('better-sqlite3');
const lernen = require('./lernen');

const DB_PFAD = path.join(__dirname, '..', 'pins.db');

function oeffneDatenbank() {
  const db = new Database(DB_PFAD);
  db.pragma('journal_mode = WAL'); // mehrere Schreibvorgaenge (Sammler + Bilderkennung als getrennter Prozess) vertragen sich besser
  // Sammler (index.js) und Bilderkennung (vision.js) laufen als zwei
  // getrennte Prozesse gegen dieselbe Datei. WAL erlaubt gleichzeitiges
  // Lesen+Schreiben, aber EIN Schreibvorgang kann trotzdem kurz kollidieren -
  // ohne busy_timeout wirft better-sqlite3 dann sofort SQLITE_BUSY. Mit
  // busy_timeout wartet SQLite bis zu 5s und versucht es selbst erneut.
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS pins (
      pin_id              TEXT PRIMARY KEY,
      quelle              TEXT,
      suchbegriff         TEXT,
      sprache_begriff     TEXT,
      bild_url            TEXT,
      breite              INTEGER,
      hoehe               INTEGER,
      saves               INTEGER,
      repins              INTEGER,
      herzen              INTEGER,
      punkte              INTEGER,
      beschreibung        TEXT,
      phash               TEXT,
      doppelt_gesehen     INTEGER DEFAULT 0,
      punkte_vorlaeufig   INTEGER DEFAULT 0,
      status              TEXT,
      dateipfad           TEXT,
      gefunden_am         TEXT,
      verwendet           INTEGER DEFAULT 0,
      stern               INTEGER DEFAULT 0,
      aussortiert         INTEGER DEFAULT 0,
      entschieden_am      TEXT,
      tags_json           TEXT DEFAULT NULL,
      wortanzahl_im_bild  INTEGER DEFAULT NULL,
      sprache_im_bild     TEXT DEFAULT NULL,
      witz_uebersetzbar   INTEGER DEFAULT NULL,
      ist_meme            INTEGER DEFAULT NULL,
      meme_sicherheit     REAL DEFAULT NULL,
      lauf_id             TEXT,
      rang_im_lauf        INTEGER,
      laufgroesse         INTEGER,
      vision_versuche     INTEGER DEFAULT 0,
      ist_video           INTEGER DEFAULT 0,
      hat_wasserzeichen   INTEGER DEFAULT NULL,
      wirkt_wie_videobild INTEGER DEFAULT NULL,
      schon_verwendet     INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_pins_status ON pins(status);
    CREATE INDEX IF NOT EXISTS idx_pins_phash ON pins(phash);
    CREATE INDEX IF NOT EXISTS idx_pins_quelle_begriff ON pins(quelle, suchbegriff);

    -- TEIL 4: vom Nutzer selbst angestossene Suchlaeufe, werden VOR der
    -- naechsten begriffe.json-Runde bearbeitet (siehe index.js). lauf_id
    -- wird erst beim Start gesetzt (fuer die Live-Fundzahl in der
    -- Oberflaeche, siehe web.js), gefunden_anzahl erst beim Abschluss.
    CREATE TABLE IF NOT EXISTS warteschlange (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      suchbegriff     TEXT NOT NULL,
      sprache         TEXT NOT NULL,
      status          TEXT DEFAULT 'wartend',
      angelegt_am     TEXT,
      gestartet_am    TEXT,
      beendet_am      TEXT,
      gefunden_anzahl INTEGER,
      lauf_id         TEXT,
      warteschlange_reihenfolge INTEGER
    );

    -- Punkt 2/3/4: EIN Protokoll-Eintrag pro tatsaechlichem Durchlauf, egal
    -- ob aus der begriffe.json-Rotation, der Startseite, "Aehnliche Pins"
    -- oder der Warteschlange (warteschlange_id verlinkt in dem Fall dorthin).
    -- gefunden_anzahl/angenommen_anzahl werden bewusst NICHT hier gespeichert
    -- (Doppelbuchführung, koennte veralten) - beide werden live aus pins per
    -- lauf_id gezaehlt (siehe laufAktuell/laeufeAbgeschlossen).
    CREATE TABLE IF NOT EXISTS laeufe (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      lauf_id               TEXT UNIQUE,
      quelle                TEXT,
      suchbegriff           TEXT,
      sprache               TEXT,
      thema                 TEXT,
      ursprung_beschreibung TEXT,
      ziel_anzahl           INTEGER,
      status                TEXT DEFAULT 'laeuft',
      gestartet_am          TEXT,
      beendet_am            TEXT,
      warteschlange_id      INTEGER
    );

    -- Punkt 3: genau eine Zeile (id=1), signalisiert dem laufenden Sammler-
    -- Prozess prozessuebergreifend (ueber die gemeinsame DB, kein geteilter
    -- Speicher zwischen web.js und index.js) den Wunsch nach sofortigem Abbruch.
    CREATE TABLE IF NOT EXISTS laufsteuerung (
      id                  INTEGER PRIMARY KEY CHECK (id = 1),
      abbruch_angefordert INTEGER DEFAULT 0
    );

    -- Auftrag 2026-11-16: Suchbegriff-Liste soll wie die Warteschlange
    -- robust gegen einzelne Fehlschlaege werden. Haelt pro Begriff NUR den
    -- aktuellen Fehler-Zustand (kein Verlauf) - wird bei jedem erfolgreichen
    -- Lauf dieses Begriffs komplett geloescht (siehe begriffErfolgVermerken),
    -- bei jedem (nach Wiederholung endgueltigen) Fehlschlag neu angelegt
    -- bzw. hochgezaehlt (siehe begriffFehlerVermerken).
    CREATE TABLE IF NOT EXISTS begriffe_fehler (
      begriff             TEXT PRIMARY KEY,
      letzter_fehlschlag_am TEXT,
      grund               TEXT,
      tage_hintereinander INTEGER DEFAULT 0
    );
  `);
  db.prepare(`INSERT OR IGNORE INTO laufsteuerung (id, abbruch_angefordert) VALUES (1, 0)`).run();
  // ERST migrieren (ALTER TABLE fuer lauf_id etc. auf einer bestehenden,
  // aelteren pins.db), DANN erst den Index auf der neuen Spalte anlegen -
  // sonst schlaegt CREATE INDEX auf einer bestehenden Datei fehl, weil die
  // Spalte zu dem Zeitpunkt noch gar nicht existiert.
  migrationenAnwenden(db);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pins_lauf_id ON pins(lauf_id);`);
  return db;
}

// pins.db existierte schon vor lauf_id/rang_im_lauf/laufgroesse/
// vision_versuche - CREATE TABLE IF NOT EXISTS legt bei einer bestehenden
// Datei keine neuen Spalten an, deshalb hier per ALTER TABLE nachziehen.
// Bestehende Zeilen bekommen dabei automatisch NULL/DEFAULT in den neuen
// Spalten.
function migrationenAnwenden(db) {
  const vorhandeneSpalten = db.prepare('PRAGMA table_info(pins)').all().map((s) => s.name);
  const neueSpalten = [
    ['lauf_id', 'TEXT'],
    ['rang_im_lauf', 'INTEGER'],
    ['laufgroesse', 'INTEGER'],
    ['vision_versuche', 'INTEGER DEFAULT 0'],
    ['ist_video', 'INTEGER DEFAULT 0'],
    ['hat_wasserzeichen', 'INTEGER DEFAULT NULL'],
    ['wirkt_wie_videobild', 'INTEGER DEFAULT NULL'],
    ['schon_verwendet', 'INTEGER DEFAULT 0'],
    // Schritt 1.3: Werbung/Promoted hart raus (siehe mitschnitt.js).
    ['ist_promoted', 'INTEGER DEFAULT 0'],
    // Schritt 1.3: "echte Personen" ist jetzt eine weiche Markierung (siehe
    // klassifizierung.js: weicheMarkierungen) statt hartem Ausschluss -
    // deshalb (wie witz_uebersetzbar/hat_wasserzeichen/wirkt_wie_videobild
    // schon vorher) eine eigene, filterbare Spalte statt nur im tags_json.
    ['echte_personen', 'INTEGER DEFAULT NULL'],
    // Schritt B1: deterministische Spracherkennung (siehe src/sprache.js)
    // kann "unklar" liefern (zu wenig Text/franc unsicher) - dieser Pin
    // bekommt dann noch KEINE automatische Stufe nach der deutschen/
    // englischen Tabelle (siehe endbewertung.js), sondern diese Markierung,
    // bis der Nutzer die Sprache ueber den Sprach-Button bestaetigt/korrigiert
    // (siehe web.js: POST /api/meme/:id/sprache setzt sie dabei zurueck).
    ['sprache_pruefen', 'INTEGER DEFAULT 0'],
    // Schritt 4 (2026-10-13): "Aehnliche Pins" wird jetzt von zugeordneten
    // Memes ausgeloest (siehe index.js: naechsteZugeordnetenFuerAehnliche),
    // nicht mehr nur vom Rang innerhalb einer Suche. Markiert, welche
    // zugeordneten Pins dafuer schon einmal verwendet wurden, damit der
    // taegliche Lauf nicht denselben zugeordneten Pin jeden Tag erneut nimmt.
    ['aehnliche_ausgeloest', 'INTEGER DEFAULT 0'],
    // Auftrag 2026-11-17 (Schritt 4): Pinterest liefert fuer manche Pins
    // trotz Einzelabfrage (wie bei "aehnliche Pins") keine Herzzahl (z.B.
    // ausgeblendet). Solche Pins werden NICHT mehr hart ausgeschlossen,
    // sondern durchgelassen und hier markiert - BEIDE Herzpruefungen
    // (pipeline.js: vorfilterAnwenden / endbewertung.js:
    // endbewertungDurchfuehren) ueberspringen ihre Schwelle, wenn dieses
    // Flag gesetzt ist. herzen bleibt NULL (ehrlich "unbekannt", nicht 0).
    ['keine_herzen', 'INTEGER DEFAULT 0'],
    // Auftrag 2026-11-22 (Kettensuche): wie aehnliche_ausgeloest oben, aber
    // fuer die NEUE Kettensuche (quelle='kette') - eigenes, separates Flag
    // statt aehnliche_ausgeloest mitzubenutzen, damit sich beide Mechanismen
    // (bestehende Einzel-"Aehnliche Pins" vs. neue Mehrfach-Hop-Kette) nicht
    // gegenseitig Kandidaten wegnehmen.
    ['ketten_start_benutzt', 'INTEGER DEFAULT 0'],
    // 2026-12-22: bei status='doppelt' der Pin, dem er gleicht (Anzeige
    // "Duplikate" unter Erweitert), und "trotzdem in die Durchsicht".
    ['doppelt_von', 'TEXT'],
    ['duplikat_ignorieren', 'INTEGER DEFAULT 0'],
  ];
  for (const [name, typ] of neueSpalten) {
    if (!vorhandeneSpalten.includes(name)) {
      db.exec(`ALTER TABLE pins ADD COLUMN ${name} ${typ}`);
    }
  }
  // Auftrag 2026-11-17 (Tagesziel = angenommene Pins statt heruntergeladene,
  // siehe index.js: taeglichenLaufDurchfuehren): neue Spalten fuer den
  // Lauf-Verlauf - seitenaufrufe_start wird beim Anlegen des Laufs
  // momentaufgenommen (laufAnlegen), seitenaufrufe_verbraucht + beendet_grund
  // erst beim Abschliessen (laufAbschliessen) berechnet/gesetzt (der globale
  // Tageszaehler resettet um Mitternacht - die Differenz muss deshalb VOR
  // dem naechsten Tag berechnet und fest gespeichert werden, nicht erst bei
  // der Anzeige).
  const vorhandeneLaufSpalten = db.prepare('PRAGMA table_info(laeufe)').all().map((s) => s.name);
  for (const [name, typ] of [['seitenaufrufe_start', 'INTEGER'], ['seitenaufrufe_verbraucht', 'INTEGER'], ['beendet_grund', 'TEXT']]) {
    if (!vorhandeneLaufSpalten.includes(name)) db.exec(`ALTER TABLE laeufe ADD COLUMN ${name} ${typ}`);
  }
  const vorhandeneWarteschlangeSpalten = db.prepare('PRAGMA table_info(warteschlange)').all().map((s) => s.name);
  if (!vorhandeneWarteschlangeSpalten.includes('warteschlange_reihenfolge')) {
    db.exec(`ALTER TABLE warteschlange ADD COLUMN warteschlange_reihenfolge INTEGER`);
    // Bestehende wartende Eintraege bekommen ihre bisherige Reihenfolge
    // (nach angelegt_am) als Startwert, statt alle auf NULL/0 zu setzen.
    const alte = db.prepare(`SELECT id FROM warteschlange WHERE status = 'wartend' ORDER BY angelegt_am ASC`).all();
    alte.forEach((row, i) => db.prepare(`UPDATE warteschlange SET warteschlange_reihenfolge = ? WHERE id = ?`).run(i, row.id));
  }
  // Schritt 1.2: manueller "Jetzt sammeln"-Knopf in der Web-UI, signalisiert
  // dem Sammler-Prozess prozessuebergreifend (gleiches Muster wie
  // abbruch_angefordert) den Wunsch nach einem sofortigen Tageslauf,
  // unabhaengig von sammlerStartUhrzeit.
  const vorhandeneSteuerungSpalten = db.prepare('PRAGMA table_info(laufsteuerung)').all().map((s) => s.name);
  if (!vorhandeneSteuerungSpalten.includes('manueller_start_angefordert')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN manueller_start_angefordert INTEGER DEFAULT 0`);
  }
  // Notbremse (nach dem echten HTTP-429-Vorfall vom 2026-10-06 eingefuehrt,
  // siehe CLAUDE.md): gesperrt_bis/sperr_grund sind die 24h-Pause nach einem
  // Drosselungs-/Sperrverdacht (siehe browser.js: PinterestGesperrtError),
  // seitenaufrufe_heute/seitenaufrufe_tag der harte Tageszaehler fuer
  // Seitenaufrufe+Scrolls (siehe browser.js: seitenaufrufZaehlen).
  if (!vorhandeneSteuerungSpalten.includes('gesperrt_bis')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN gesperrt_bis TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN sperr_grund TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN seitenaufrufe_heute INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN seitenaufrufe_tag TEXT`);
  }
  // Echter Vorfall 2026-10-13: istHeutigerSammlerLaufSchonGestartet() prüfte
  // bis hierhin `quelle = 'startseite'` in der laeufe-Tabelle - die gibt es
  // seit Schritt 4 nicht mehr (alles laeuft ueber quelle='suche'). Die
  // Pruefung fand dadurch NIE einen Treffer, heuteSchonGelaufen blieb immer
  // false, haupt()s while(true)-Schleife loeste den "grossen Lauf"-Trigger
  // dadurch nach dem Leerlaufen von Warteschlange+Liste SOFORT wieder aus
  // (keine 30s-Wartepause, da der Trigger-Zweig genommen wurde) - ein
  // echter Hochfrequenz-Browser-Start/Stop-Loop (kein Pinterest-Zugriff,
  // aber massiver, unkontrollierter Ressourcenverbrauch). Jetzt: eigener,
  // expliziter Marker statt Ableitung aus `quelle` - robust gegen
  // zukuenftige Architekturaenderungen.
  if (!vorhandeneSteuerungSpalten.includes('letzter_grosser_lauf_tag')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN letzter_grosser_lauf_tag TEXT`);
  }
  // Board-Import (Auftrag 2026-12-15): eigener, unabhaengiger Hintergrund-
  // Job (siehe index.js: boardImportSchleife) - merkt sich hier, wann er
  // zuletzt gelaufen ist, um sein eigenes ~30-Minuten-Intervall einzuhalten
  // (gleiches Prinzip wie letzter_grosser_lauf_tag oben, nur mit echtem
  // Zeitstempel statt nur Kalendertag, da das Intervall unterhalb eines
  // Tages liegt).
  if (!vorhandeneSteuerungSpalten.includes('letzter_board_import_am')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN letzter_board_import_am TEXT`);
  }
  // Board-Import per Knopf (2026-12-22): Anforderung aus der Oberflaeche +
  // Klartext-Status fuer die Rueckmeldung ("laeuft", "fertig: 3 neue").
  if (!vorhandeneSteuerungSpalten.includes('board_import_angefordert')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN board_import_angefordert INTEGER DEFAULT 0`);
  }
  if (!vorhandeneSteuerungSpalten.includes('board_import_status')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN board_import_status TEXT`);
  }
  // Board komplett (angemeldet) gelesen, 2026-12-22 - danach reicht bis zum
  // naechsten Komplett-Lesen das Lesen der neuesten Pins.
  // Board-Reserve (2026-12-23): heutige Seitenaufrufe des Board-Imports.
  if (!vorhandeneSteuerungSpalten.includes('board_aufrufe_heute')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN board_aufrufe_heute INTEGER NOT NULL DEFAULT 0`);
  }
  if (!vorhandeneSteuerungSpalten.includes('board_aufrufe_tag')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN board_aufrufe_tag TEXT`);
  }
  if (!vorhandeneSteuerungSpalten.includes('board_voll_gelesen_am')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN board_voll_gelesen_am TEXT`);
  }
  // Punkt 5 (2026-10-13, Nutzer-Vorgabe nach dem DRITTEN unkontrollierten
  // Loop-Vorfall): allgemeine Waechter, UNABHAENGIG von der jeweiligen
  // Ursache - siehe waechter.js. Feste Stunden-/Minuten-Eimer (wie
  // seitenaufrufe_heute/_tag oben), kein echtes Sliding Window, aber fuer
  // einen Sicherheitsnetz-Zweck (nicht exakte Ratenbegrenzung) ausreichend.
  if (!vorhandeneSteuerungSpalten.includes('waechter_ausgeloest')) {
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN browser_starts_stunde INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN browser_starts_bucket TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN laeufe_stunde INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN laeufe_bucket TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN fehler_minute INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN fehler_bucket TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN waechter_ausgeloest INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN waechter_grund TEXT`);
    db.exec(`ALTER TABLE laufsteuerung ADD COLUMN waechter_zeitpunkt TEXT`);
  }
  altbestandMarkieren(db);
  zombiesAufOhneBildSetzen(db);
}

// Einmalige Aufraeumaktion fuer den Fehler vor diesem Umbau: Pins, die auf
// 'vorgemerkt' standen, obwohl nie ein dateipfad gesetzt wurde (Sammler
// wurde zwischen Vorfilter und Download neu gestartet - der alte Code setzte
// 'vorgemerkt' schon VOR dem Download, siehe pipeline.js), UND Pins, die
// deshalb in vision.js an der alten "kein dateipfad gesetzt"-Pruefung
// gescheitert und auf 'vision_fehler' gelandet waren (gleiche Ursache,
// nur mit angelaufenem vision_versuche-Zaehler). Ab diesem Umbau kann das
// nicht mehr neu entstehen, die Bedingung bleibt aber idempotent stehen.
function zombiesAufOhneBildSetzen(db) {
  db.prepare(`
    UPDATE pins SET status = 'ohne_bild', entschieden_am = ?
    WHERE status IN ('vorgemerkt', 'vision_fehler') AND dateipfad IS NULL
  `).run(new Date().toISOString());
}

// Schritt 2 (Bilderkennung/Endbewertung): Pins ohne lauf_id stammen aus dem
// alten Lauf vor der Zwei-Schritt-Bewertung (siehe vorherige Anweisung) -
// werden NICHT geloescht, aber ueberall uebersprungen. Idempotent (WHERE
// status != 'altbestand'), laeuft bei jedem Start von Sammler UND
// Bilderkennung automatisch mit, egal welcher Prozess zuerst startet.
function altbestandMarkieren(db) {
  db.prepare(`UPDATE pins SET status = 'altbestand' WHERE lauf_id IS NULL AND status != 'altbestand'`).run();
}

// Legt einen frisch gefundenen Pin an (Stufe 1). Existiert die pin_id schon
// (z.B. weil derselbe Pin ueber eine zweite Quelle erneut auftaucht), wird
// NICHTS ueberschrieben - der erste Fund gewinnt, wir zaehlen nur mit, dass
// er nochmal aufgetaucht ist (gleiche Zaehlweise wie bei Bild-Duplikaten).
function pinEinfuegenFallsNeu(db, pin) {
  const vorhanden = db.prepare('SELECT pin_id FROM pins WHERE pin_id = ?').get(pin.pin_id);
  if (vorhanden) {
    db.prepare('UPDATE pins SET doppelt_gesehen = doppelt_gesehen + 1 WHERE pin_id = ?').run(pin.pin_id);
    return false;
  }
  // punkte_vorlaeufig=1 gilt jetzt fuer JEDEN neuen Pin: die eigentliche
  // Bewertung (Punkte 5-10) passiert erst in Schritt B, nach der
  // Bilderkennung, sprachrein je lauf_id - hier in Schritt A wird nur noch
  // sprachunabhaengig nach Herzen vorgefiltert (status=vorgemerkt), siehe
  // pipeline.js. punkte bleibt bis Schritt B NULL.
  //
  // TEIL 1: Video-Pins (pin.ist_video, siehe mitschnitt.js) werden SOFORT
  // mit status='ist_video' abgelegt statt 'gesammelt' - sie laufen dadurch
  // nie durch Herzen/Vorfilter/Download/Vision (alle diese Abfragen filtern
  // auf status='gesammelt'). Kein Download, keine Bilderkennung, kein
  // rueckwirkendes Erkennen von Altbestand (siehe Auftrag).
  //
  // Schritt 1.3: Werbung/Promoted (pin.ist_promoted, siehe mitschnitt.js)
  // genauso SOFORT mit status='werbung' abgelegt statt 'gesammelt' - exakt
  // dasselbe Muster wie ist_video (kein Download, keine Bilderkennung noetig,
  // das Feld sagt es schon eindeutig). Reihenfolge: ist_video zuerst (ein
  // promoteter Pin kann theoretisch auch ein Video sein - dann ist "Video"
  // die aussagekraeftigere Einordnung fuer die Statistik).
  const status = pin.ist_video ? 'ist_video' : pin.ist_promoted ? 'werbung' : 'gesammelt';
  db.prepare(`
    INSERT INTO pins (
      pin_id, quelle, suchbegriff, sprache_begriff, bild_url, breite, hoehe,
      saves, repins, herzen, beschreibung, status, gefunden_am, punkte_vorlaeufig, lauf_id, ist_video, ist_promoted
    ) VALUES (
      @pin_id, @quelle, @suchbegriff, @sprache_begriff, @bild_url, @breite, @hoehe,
      @saves, @repins, @herzen, @beschreibung, @status, @gefunden_am, 1, @lauf_id, @ist_video, @ist_promoted
    )
  `).run({
    pin_id: pin.pin_id,
    quelle: pin.quelle,
    suchbegriff: pin.suchbegriff ?? null,
    sprache_begriff: pin.sprache_begriff ?? null,
    bild_url: pin.bild_url ?? null,
    breite: pin.breite ?? null,
    hoehe: pin.hoehe ?? null,
    // saves/repins bleiben leer (null), wenn die Quelle sie nicht liefert -
    // 0 waere ein falscher Messwert. herzen: direkt aus der Quelle, wenn
    // schon vorhanden (siehe mitschnitt.js) - spart in pipeline.js die
    // gedrosselte Einzelabfrage fuer diesen Pin komplett.
    saves: pin.saves ?? null,
    repins: pin.repins ?? null,
    herzen: pin.herzen ?? null,
    beschreibung: pin.beschreibung ?? null,
    status,
    gefunden_am: new Date().toISOString(),
    lauf_id: pin.lauf_id ?? null,
    ist_video: pin.ist_video ? 1 : 0,
    ist_promoted: pin.ist_promoted ? 1 : 0,
  });
  return true;
}

// Alle frisch gesammelten Pins EINES Laufs (siehe index.js: lauf_id wird pro
// Sammel-Durchlauf einer Quelle+Suchbegriff-Kombination neu vergeben),
// bereit fuer Stufe 3 (Herzen) + Schritt A (Vorfilter). Kein Grobfilter nach
// saves mehr - siehe Kommentar in pipeline.js.
function pinsEinesLaufs(db, laufId) {
  return db.prepare(`SELECT * FROM pins WHERE lauf_id = ? AND status = 'gesammelt'`).all(laufId);
}

// Pins, deren Download beim letzten Programmlauf unterbrochen wurde (status
// 'wird_geladen', siehe pipeline.js) - werden beim Sammler-Start erneut
// versucht, statt liegen zu bleiben (siehe index.js: unterbrocheneDownloads
// Fortsetzen).
function pinsInBearbeitung(db) {
  return db.prepare(`SELECT * FROM pins WHERE status = 'wird_geladen'`).all();
}

// Schritt A (Vorfilter): Rang + Laufgroesse fuer JEDEN Pin mit Herzzahl
// speichern (auch die, die spaeter zu_wenig_herzen werden - fuer eine
// spaetere Auswertung/Schritt B interessant), zusammen mit dem
// Vorfilter-Ergebnis als status.
function vorfilterErgebnisSetzen(db, pinId, { rang, laufgroesse, status }) {
  db.prepare(`
    UPDATE pins SET rang_im_lauf = ?, laufgroesse = ?, status = ?, entschieden_am = ?
    WHERE pin_id = ?
  `).run(rang, laufgroesse, status, new Date().toISOString(), pinId);
}

function statusSetzen(db, pinId, status, zusatzFelder = {}) {
  const felder = { status, entschieden_am: new Date().toISOString(), ...zusatzFelder };
  const spalten = Object.keys(felder);
  const zuweisungen = spalten.map((s) => `${s} = @${s}`).join(', ');
  db.prepare(`UPDATE pins SET ${zuweisungen} WHERE pin_id = @pin_id`).run({ ...felder, pin_id: pinId });
}

function herzenUndPunkteSetzen(db, pinId, herzen, punkte) {
  db.prepare('UPDATE pins SET herzen = ?, punkte = ? WHERE pin_id = ?').run(herzen, punkte, pinId);
}

// Auftrag 2026-11-17 (Schritt 4): markiert einen Pin als "Herzzahl auch
// nach Einzelabfrage (inkl. Wiederholungsversuch) nicht ermittelbar" -
// herzen bleibt bewusst NULL (siehe Migration oben), nicht 0.
function keineHerzenSetzen(db, pinId) {
  db.prepare('UPDATE pins SET keine_herzen = 1 WHERE pin_id = ?').run(pinId);
}

function phashSetzen(db, pinId, phash) {
  db.prepare('UPDATE pins SET phash = ? WHERE pin_id = ?').run(phash, pinId);
}

// Alle bisher bekannten pHashes fuer den Duplikat-Abgleich (Stufe 5). Nur
// Pins, die es tatsaechlich bis zum Bild-Download geschafft haben, haben
// einen phash - alle anderen sind hier automatisch aussen vor.
function allePhashes(db) {
  return db.prepare(`SELECT pin_id, phash FROM pins WHERE phash IS NOT NULL`).all();
}

function doppeltGesehenErhoehen(db, pinId) {
  db.prepare('UPDATE pins SET doppelt_gesehen = doppelt_gesehen + 1 WHERE pin_id = ?').run(pinId);
}

function pinHolen(db, pinId) {
  return db.prepare('SELECT * FROM pins WHERE pin_id = ?').get(pinId);
}

// Fuer die Ordner-Rotation in Stufe 6: wie viele Pins liegen schon im
// zuletzt benutzten Ordner? Wird ueber dateipfad ausgelesen statt eines
// eigenen Zaehlers, damit nach einem Neustart nichts verloren geht.
function anzahlDateienImOrdner(db, ordnerName) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM pins WHERE dateipfad LIKE ?`).get(`%/${ordnerName}/%`);
  return row.n;
}

function hoechsteOrdnerNummer(db) {
  const rows = db.prepare(`SELECT dateipfad FROM pins WHERE dateipfad IS NOT NULL`).all();
  let max = 0;
  for (const r of rows) {
    const treffer = r.dateipfad.match(/ausgabe[\\/](\d+)[\\/]/);
    if (treffer) max = Math.max(max, parseInt(treffer[1], 10));
  }
  return max;
}

// ============================================================
// TEIL 4 - Warteschlange (vom Nutzer angestossene Suchlaeufe)
// ============================================================

function warteschlangeEintragen(db, { suchbegriff, sprache }) {
  const maxReihenfolge = db.prepare(`SELECT MAX(warteschlange_reihenfolge) as m FROM warteschlange WHERE status = 'wartend'`).get().m;
  const info = db.prepare(`
    INSERT INTO warteschlange (suchbegriff, sprache, status, angelegt_am, warteschlange_reihenfolge)
    VALUES (?, ?, 'wartend', ?, ?)
  `).run(suchbegriff, sprache, new Date().toISOString(), (maxReihenfolge ?? -1) + 1);
  return info.lastInsertRowid;
}

// Vorderster wartender Eintrag nach der (von Hand per Pfeiltasten
// aenderbaren, siehe warteschlangeVerschieben) Reihenfolge - null, wenn die
// Warteschlange leer ist.
function warteschlangeNaechsterWartenderEintrag(db) {
  return db.prepare(`SELECT * FROM warteschlange WHERE status = 'wartend' ORDER BY warteschlange_reihenfolge ASC LIMIT 1`).get();
}

// Fuer die Oberflaeche: wartende + der eine aktuell laufende Eintrag
// (abgeschlossene/abgebrochene interessieren dort nicht mehr).
function warteschlangeAnzeigen(db) {
  return db.prepare(`
    SELECT * FROM warteschlange WHERE status IN ('wartend', 'laeuft')
    ORDER BY (status = 'laeuft') DESC, warteschlange_reihenfolge ASC
  `).all();
}

function warteschlangeStatusSetzen(db, id, status, zusatzFelder = {}) {
  const felder = { status, ...zusatzFelder };
  const spalten = Object.keys(felder);
  const zuweisungen = spalten.map((s) => `${s} = @${s}`).join(', ');
  db.prepare(`UPDATE warteschlange SET ${zuweisungen} WHERE id = @id`).run({ ...felder, id });
}

// Nur ein NOCH wartender Eintrag darf entfernt werden - ein bereits
// laufender Suchlauf wird laut Auftrag nie unterbrochen.
function warteschlangeEntfernen(db, id) {
  const info = db.prepare(`DELETE FROM warteschlange WHERE id = ? AND status = 'wartend'`).run(id);
  return info.changes > 0;
}

// Punkt 4b: Reihenfolge per Pfeil hoch/runter aendern - tauscht den
// warteschlange_reihenfolge-Wert mit dem direkten Nachbarn in dieser
// Richtung (nur unter den WARTENDEN Eintraegen, der laufende zaehlt nicht mit).
function warteschlangeVerschieben(db, id, richtung) {
  const wartende = db.prepare(`SELECT id, warteschlange_reihenfolge FROM warteschlange WHERE status = 'wartend' ORDER BY warteschlange_reihenfolge ASC`).all();
  const idx = wartende.findIndex((w) => w.id === id);
  const nachbarIdx = idx + richtung;
  if (idx === -1 || nachbarIdx < 0 || nachbarIdx >= wartende.length) return false;
  const a = wartende[idx], b = wartende[nachbarIdx];
  db.prepare(`UPDATE warteschlange SET warteschlange_reihenfolge = ? WHERE id = ?`).run(b.warteschlange_reihenfolge, a.id);
  db.prepare(`UPDATE warteschlange SET warteschlange_reihenfolge = ? WHERE id = ?`).run(a.warteschlange_reihenfolge, b.id);
  return true;
}

// ============================================================
// Punkt 2/3/4 - Laufprotokoll + Abbruch-Steuerung
// ============================================================

// Neuer Protokoll-Eintrag beim Start EINES Durchlaufs, egal welcher Quelle
// (siehe index.js: fuer JEDEN Durchlauf aufgerufen, nicht nur Warteschlangen-
// Eintraege). Gibt die eigene id zurueck (fuer laufAbschliessen).
function laufAnlegen(db, { lauf_id, quelle, suchbegriff, sprache, thema, ursprung_beschreibung, ziel_anzahl, warteschlange_id }) {
  const info = db.prepare(`
    INSERT INTO laeufe (lauf_id, quelle, suchbegriff, sprache, thema, ursprung_beschreibung, ziel_anzahl, status, gestartet_am, warteschlange_id, seitenaufrufe_start)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'laeuft', ?, ?, ?)
  `).run(lauf_id, quelle, suchbegriff ?? null, sprache ?? null, thema ?? null, ursprung_beschreibung ?? null, ziel_anzahl ?? null, new Date().toISOString(), warteschlange_id ?? null, seitenaufrufeHeute(db));
  return info.lastInsertRowid;
}

// grund (optional, Auftrag 2026-11-17): warum DIESER Durchlauf bzw. - bei
// den Stopp-Faellen des gesamten Tageslaufs - der TAGESLAUF endete. Siehe
// index.js: letztenLaufGrundSetzen() fuer die tageslauf-weiten Faelle
// (ziel_erreicht/seitenaufruf_grenze/3_stunden_limit/liste_leer/blockade),
// die auf den zuletzt angelegten Lauf nachtraeglich draufgeschrieben
// werden, weil der Tageslauf selbst keine eigene Zeile hat.
function laufAbschliessen(db, laufId, status, grund) {
  const start = db.prepare(`SELECT seitenaufrufe_start FROM laeufe WHERE lauf_id = ?`).get(laufId)?.seitenaufrufe_start;
  const verbraucht = start != null ? Math.max(0, seitenaufrufeHeute(db) - start) : null;
  db.prepare(`UPDATE laeufe SET status = ?, beendet_am = ?, seitenaufrufe_verbraucht = ?, beendet_grund = COALESCE(?, beendet_grund) WHERE lauf_id = ?`)
    .run(status, new Date().toISOString(), verbraucht, grund ?? null, laufId);
}

// Auftrag 2026-11-17: der Tageslauf selbst (taeglichenLaufDurchfuehren) hat
// keine eigene laeufe-Zeile - der Grund, warum er insgesamt endete (Ziel
// erreicht/Seitenaufruf-Grenze/3-Stunden-Limit/Liste leer/Blockade), wird
// deshalb nachtraeglich auf den zuletzt angelegten Lauf geschrieben (der zu
// dem Zeitpunkt entweder gerade abgeschlossen wurde oder noch "laeuft").
function letztenLaufGrundSetzen(db, grund) {
  db.prepare(`UPDATE laeufe SET beendet_grund = ? WHERE id = (SELECT id FROM laeufe ORDER BY id DESC LIMIT 1)`).run(grund);
}

// Status 'vorgemerkt' = das EINZIGE "noch nicht fertig"-Zwischenstadium
// (wartet auf Bilderkennung ODER ist klassifiziert, aber noch nicht
// endbewertet/abgelegt) - jeder andere Status (kein_meme/ohne_text/
// falsche_sprache/zu_wenig_herzen/doppelt/ist_video/angenommen/...) ist
// fuer diesen Pin endgueltig entschieden.
function pinsInBearbeitungFuerLauf(db, laufId) {
  return db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ? AND status = 'vorgemerkt'`).get(laufId).n;
}

function angenommenAnzahlFuerLauf(db, laufId) {
  return db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ? AND status = 'angenommen'`).get(laufId).n;
}

// Fuer den Kopfbereich (Punkt 4a): der gerade laufende Eintrag samt live
// gezaehlter Fundzahl (NICHT gespeichert, siehe Tabellenkommentar) - null,
// wenn gerade nichts laeuft (Leerlauf).
// Karteileichen-Fix (2026-12-22): beim Start des Sammlers alle Laeufe,
// die seit mehr als `stunden` Stunden auf 'laeuft' stehen, als 'fehler'
// (Grund 'verwaist') abschliessen - kein echter Durchlauf dauert so lange
// (Zeitlimit des Tageslaufs: sammlerMaxLaufzeitMinuten, Standard 180).
function verwaisteLaeufeAbschliessen(db, stunden = 6) {
  const grenze = new Date(Date.now() - stunden * 3600 * 1000).toISOString();
  return db.prepare(`UPDATE laeufe SET status = 'fehler', beendet_am = ?, beendet_grund = COALESCE(beendet_grund, 'verwaist') WHERE status = 'laeuft' AND gestartet_am < ?`)
    .run(new Date().toISOString(), grenze).changes;
}

function laufAktuell(db) {
  const lauf = db.prepare(`SELECT * FROM laeufe WHERE status = 'laeuft' ORDER BY id DESC LIMIT 1`).get();
  if (!lauf) return null;
  const gefunden = db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ?`).get(lauf.lauf_id).n;
  return { ...lauf, gefunden_anzahl: gefunden };
}

// Punkt 4c: die letzten `limit` ABGESCHLOSSENEN (nicht mehr laufenden)
// Durchlaeufe, mit live gezaehlter Fund-/Annahmezahl.
// Nutzer-Vorgabe (2026-10-13): die beim Waisen-Prozess-Vorfall vom 2026-
// 10-08 umbenannten Zeilen (quelle='startseite_verwaist_rogueprozess',
// siehe CLAUDE.md "Offene Punkte") sollen aus dem Verlauf verschwinden,
// OHNE geloescht zu werden - reiner Anzeige-Filter, die Zeilen bleiben in
// der DB fuer die Nachvollziehbarkeit des Vorfalls stehen.
function laeufeAbgeschlossen(db, limit = 20) {
  const rows = db.prepare(`
    SELECT * FROM laeufe
    WHERE status != 'laeuft' AND quelle != 'startseite_verwaist_rogueprozess'
    ORDER BY id DESC LIMIT ?
  `).all(limit);
  return rows.map((lauf) => {
    const gefunden = db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ?`).get(lauf.lauf_id).n;
    const angenommen = db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ? AND status = 'angenommen'`).get(lauf.lauf_id).n;
    return { ...lauf, gefunden_anzahl: gefunden, angenommen_anzahl: angenommen };
  });
}

function abbruchAnfordern(db) {
  db.prepare(`UPDATE laufsteuerung SET abbruch_angefordert = 1 WHERE id = 1`).run();
}

function abbruchZuruecksetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET abbruch_angefordert = 0 WHERE id = 1`).run();
}

function istAbbruchAngefordert(db) {
  return db.prepare(`SELECT abbruch_angefordert FROM laufsteuerung WHERE id = 1`).get().abbruch_angefordert === 1;
}

// Schritt 1.2: manueller "Jetzt sammeln"-Knopf in der Web-UI. Gleiches
// Muster wie der Abbruch-Wunsch oben - web.js setzt das Flag, der Sammler
// (index.js, Leerlauf-Pruefschleife) liest es und setzt es nach dem
// Anstossen sofort zurueck (nicht erst nach dem ganzen Lauf, sonst wuerde
// ein zweiter Klick waehrend des Laufs ignoriert, aber auch nicht
// nachtraeglich einen zweiten Lauf ausloesen).
function manuellenStartAnfordern(db) {
  db.prepare(`UPDATE laufsteuerung SET manueller_start_angefordert = 1 WHERE id = 1`).run();
}
function manuellenStartZuruecksetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET manueller_start_angefordert = 0 WHERE id = 1`).run();
}
function istManuellerStartAngefordert(db) {
  return db.prepare(`SELECT manueller_start_angefordert FROM laufsteuerung WHERE id = 1`).get().manueller_start_angefordert === 1;
}

// Schritt 1.2 (Feld-Umstellung in Schritt 4, 2026-10-13 - siehe Migration
// oben fuer den Vorfall): wurde heute (lokale Zeit) schon ein "grosser"
// Lauf (Tagesplan ODER manueller Knopf, NICHT ein einzelner Warteschlangen-
// Eintrag) GESTARTET? Verhindert, dass die taegliche Zeitplan-Pruefung
// denselben Tag mehrfach ausloest (sie prueft alle 30s, siehe index.js).
// Ein einzelner wartender Warteschlangen-Eintrag ignoriert das bewusst
// NICHT - er soll jederzeit einen zusaetzlichen (auf die Warteschlange
// beschraenkten) Lauf anstossen koennen (siehe index.js:
// nurWarteschlange). Expliziter Marker (grosserLaufHeuteSetzen() unten)
// statt Ableitung aus `laeufe.quelle` - letzteres war der Vorfall vom
// 2026-10-13 (quelle='startseite' gibt es seit Schritt 4 nicht mehr).
function istHeutigerSammlerLaufSchonGestartet(db) {
  const row = db.prepare(`SELECT letzter_grosser_lauf_tag FROM laufsteuerung WHERE id = 1`).get();
  return row?.letzter_grosser_lauf_tag === heutigerKalendertag();
}

// Notbremse (eingefuehrt nach dem echten HTTP-429-Vorfall vom 2026-10-06,
// siehe CLAUDE.md "Feste Regeln"): sperrt JEDEN Pinterest-Zugriff (Sammler-
// Browser UND Bild-Downloads, siehe index.js: haupt()) fuer die angegebene
// Dauer. Prozessuebergreifend + ueberlebt einen Neustart, weil sie in der DB
// steht statt im Prozessspeicher - ein pm2-Neustart darf eine aktive Sperre
// NIE umgehen.
function pinterestSperren(db, minuten, grund) {
  const bis = new Date(Date.now() + minuten * 60000).toISOString();
  db.prepare(`UPDATE laufsteuerung SET gesperrt_bis = ?, sperr_grund = ? WHERE id = 1`).run(bis, grund ?? null);
}

// Knopf im Sperr-Banner (2026-12-23): Sperre von Hand aufheben. Gibt auch den
// Tageslauf wieder frei, den die Sperre abgebrochen hat - das Tageslimit
// zaehlt unveraendert weiter.
function pinterestEntsperrenPerKnopf(db) {
  pinterestEntsperren(db);
  db.prepare(`UPDATE laufsteuerung SET letzter_grosser_lauf_tag = NULL WHERE id = 1`).run();
}

function pinterestEntsperren(db) {
  db.prepare(`UPDATE laufsteuerung SET gesperrt_bis = NULL, sperr_grund = NULL WHERE id = 1`).run();
}

// Board-Import (2026-12-15): letzter Zeitpunkt, zu dem der Hintergrund-Job
// (index.js: boardImportSchleife) das eigene Board geprueft hat - wird auch
// bei einem Fehlschlag gesetzt (siehe dort), damit ein dauerhaft
// nicht erreichbares Board nicht im Minutentakt erneut versucht wird.
function letzterBoardImportAm(db) {
  return db.prepare(`SELECT letzter_board_import_am FROM laufsteuerung WHERE id = 1`).get()?.letzter_board_import_am ?? null;
}

// Board-Import per Knopf (2026-12-22)
function boardImportAnfordern(db) {
  db.prepare(`UPDATE laufsteuerung SET board_import_angefordert = 1, board_import_status = ? WHERE id = 1`).run('angefordert');
}
// Liest UND loescht die Anforderung in einem Schritt (kein Doppel-Lauf).
function boardImportAnforderungAbholen(db) {
  const r = db.prepare(`UPDATE laufsteuerung SET board_import_angefordert = 0 WHERE id = 1 AND board_import_angefordert = 1`).run();
  return r.changes > 0;
}
function boardImportStatusSetzen(db, text) {
  db.prepare(`UPDATE laufsteuerung SET board_import_status = ? WHERE id = 1`).run(text);
}
function boardImportStatus(db) {
  const row = db.prepare(`SELECT board_import_angefordert, board_import_status, letzter_board_import_am FROM laufsteuerung WHERE id = 1`).get() || {};
  return { angefordert: row.board_import_angefordert === 1, status: row.board_import_status ?? null, zuletzt: row.letzter_board_import_am ?? null };
}

function boardVollGelesenAm(db) {
  return db.prepare(`SELECT board_voll_gelesen_am FROM laufsteuerung WHERE id = 1`).get()?.board_voll_gelesen_am ?? null;
}
function boardVollGelesenSetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET board_voll_gelesen_am = ? WHERE id = 1`).run(new Date().toISOString());
}

// Neue Duplikat-Regel (2026-12-22, Nutzer-Vorgabe): ein Bild-Duplikat
// (aehnlicher phash) fliegt nur noch raus, wenn das bekannte Bild
//  - in den letzten `tage` Tagen zugeordnet/als "schon verwendet" markiert
//    wurde ('benutzt'), oder
//  - gerade selbst in der Durchsicht liegt bzw. noch verarbeitet wird
//    ('offen' - sonst laege dasselbe Meme zweimal in der Durchsicht), oder
//  - aussortiert wurde ('aussortiert' - gilt nur fuer Funde aus Suche/Kette/
//    Aehnliche, NICHT fuer Board-Pins, die der Nutzer selbst gepinnt hat).
// Alles andere (laenger her benutzt, frueher als Duplikat/kein Meme/ohne Text
// verworfen ...) sperrt nicht mehr. allePhashes() bleibt unveraendert stehen.
function sperrendePhashes(db, tage) {
  const grenze = new Date(Date.now() - tage * 86400000).toISOString();
  return db.prepare(`
    SELECT pin_id, phash,
      CASE
        WHEN status = 'angenommen' AND (verwendet = 1 OR schon_verwendet = 1) AND entschieden_am >= @grenze THEN 'benutzt'
        WHEN status IN ('vorgemerkt', 'wird_geladen') THEN 'offen'
        WHEN status = 'angenommen' AND verwendet = 0 AND schon_verwendet = 0 AND aussortiert = 0 THEN 'offen'
        WHEN status = 'angenommen' AND aussortiert = 1 AND verwendet = 0 AND schon_verwendet = 0 THEN 'aussortiert'
        ELSE NULL
      END AS grund,
      quelle
    FROM pins WHERE phash IS NOT NULL
  `).all({ grenze }).filter((r) => r.grund);
}

// Board-Pin, dessen pin_id schon bekannt ist (2026-12-22). Ergebnis:
//  'neu'      - Zeile zurueckgesetzt, laeuft wie ein frischer Fund durch
//               (vorher als Duplikat/kein Meme/ohne Text/Sprache/zu wenig
//               Herzen verworfen oder aussortiert - der Nutzer hat ihn aber
//               selbst gepinnt; die Duplikat-Pruefung danach entscheidet neu)
//  'offen'    - liegt schon in der Durchsicht/Verarbeitung (wird als
//               "von dir" markiert, falls er aus einer anderen Quelle kam)
//  'benutzt'  - schon zugeordnet/als verwendet markiert: kommt NICHT wieder
//  'ignoriert'- Video/Werbung/Altbestand
function boardPinBekanntBehandeln(db, pin) {
  const row = db.prepare(`SELECT status, quelle, verwendet, schon_verwendet, aussortiert FROM pins WHERE pin_id = ?`).get(pin.pin_id);
  if (!row) return null;
  if (['gesammelt', 'wird_geladen', 'vorgemerkt'].includes(row.status)) return 'offen';
  if (row.status === 'angenommen' && (row.verwendet === 1 || row.schon_verwendet === 1)) return 'benutzt';
  if (row.status === 'angenommen' && row.aussortiert !== 1) {
    if (row.quelle !== 'board') db.prepare(`UPDATE pins SET quelle = 'board' WHERE pin_id = ?`).run(pin.pin_id);
    return 'offen';
  }
  if (['ist_video', 'werbung', 'altbestand'].includes(row.status)) return 'ignoriert';
  db.prepare(`
    UPDATE pins SET quelle = 'board', suchbegriff = NULL, sprache_begriff = NULL,
      bild_url = @bild_url, herzen = @herzen, beschreibung = COALESCE(@beschreibung, beschreibung),
      lauf_id = @lauf_id, status = 'gesammelt', gefunden_am = @jetzt,
      dateipfad = NULL, phash = NULL, punkte = NULL, punkte_vorlaeufig = 1,
      tags_json = NULL, vision_versuche = 0, aussortiert = 0, entschieden_am = NULL,
      sprache_pruefen = 0, keine_herzen = 0, rang_im_lauf = NULL, laufgroesse = NULL
    WHERE pin_id = @pin_id
  `).run({
    pin_id: pin.pin_id, bild_url: pin.bild_url, herzen: pin.herzen ?? null,
    beschreibung: pin.beschreibung ?? null, lauf_id: pin.lauf_id, jetzt: new Date().toISOString(),
  });
  return 'neu';
}

// Nur lesend: wuerde boardPinBekanntBehandeln den Pin wieder aufnehmen?
function boardPinWuerdeWiederaufgenommen(db, pinId) {
  const row = db.prepare(`SELECT status, verwendet, schon_verwendet, aussortiert FROM pins WHERE pin_id = ?`).get(pinId);
  if (!row) return false;
  if (['gesammelt', 'wird_geladen', 'vorgemerkt', 'ist_video', 'werbung', 'altbestand'].includes(row.status)) return false;
  if (row.status === 'angenommen' && (row.verwendet === 1 || row.schon_verwendet === 1 || row.aussortiert !== 1)) return false;
  return true;
}

// Bereich "Duplikate" unter Erweitert (2026-12-22): neueste zuerst, mit dem
// Pin, dem das Duplikat gleicht (doppelt_von, erst ab heute gespeichert).
function pinsDoppelt(db, limit = 150) {
  return db.prepare(`
    SELECT p.pin_id, p.quelle, p.suchbegriff, p.bild_url, p.herzen, p.entschieden_am, p.doppelt_von, p.phash,
      d.pin_id AS d_id, d.quelle AS d_quelle, d.bild_url AS d_bild_url, d.dateipfad AS d_dateipfad,
      d.status AS d_status, d.verwendet AS d_verwendet, d.schon_verwendet AS d_schon_verwendet,
      d.aussortiert AS d_aussortiert, d.entschieden_am AS d_entschieden_am
    FROM pins p LEFT JOIN pins d ON d.pin_id = p.doppelt_von
    WHERE p.status = 'doppelt'
    ORDER BY p.entschieden_am DESC LIMIT ?
  `).all(limit);
}
// "Trotzdem in die Durchsicht": neu herunterladen OHNE Duplikat-Pruefung
// (index.js: boardImportSchleife holt solche Pins alle 5 s ab).
function pinDoppeltZurueckholen(db, pinId) {
  return db.prepare(`UPDATE pins SET status = 'wird_geladen', duplikat_ignorieren = 1 WHERE pin_id = ? AND status = 'doppelt'`).run(pinId).changes;
}
function pinsDuplikatIgnorierenOffen(db) {
  return db.prepare(`SELECT * FROM pins WHERE status = 'wird_geladen' AND duplikat_ignorieren = 1`).all();
}

// Doppelt-Treffer gegen einen offenen Pin aus anderer Quelle: der liegt dann
// als "von dir" in der Durchsicht (2026-12-22).
function alsBoardMarkieren(db, pinId) {
  db.prepare(`UPDATE pins SET quelle = 'board' WHERE pin_id = ?`).run(pinId);
}

function boardImportZeitpunktSetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET letzter_board_import_am = ? WHERE id = 1`).run(new Date().toISOString());
}

// Board-Import (2026-12-15): billige Existenzpruefung VOR einem anonymen
// Pin-Detailseiten-Aufruf (RSS-Feed-Pins, die wir - egal aus welcher
// Quelle - schon kennen, sollen keinen zusaetzlichen Seitenaufruf
// verbrauchen).
function pinExistiert(db, pinId) {
  return !!db.prepare(`SELECT 1 FROM pins WHERE pin_id = ?`).get(pinId);
}

function pinterestSperrStatus(db) {
  const row = db.prepare(`SELECT gesperrt_bis, sperr_grund FROM laufsteuerung WHERE id = 1`).get();
  if (!row || !row.gesperrt_bis) return { gesperrt: false, bis: null, grund: null, verbleibendMinuten: 0 };
  const verbleibendMs = new Date(row.gesperrt_bis).getTime() - Date.now();
  if (verbleibendMs <= 0) return { gesperrt: false, bis: row.gesperrt_bis, grund: row.sperr_grund, verbleibendMinuten: 0 };
  return { gesperrt: true, bis: row.gesperrt_bis, grund: row.sperr_grund, verbleibendMinuten: Math.ceil(verbleibendMs / 60000) };
}

// Hartes Tageslimit (Schritt "Notbremse" 2d): zaehlt jeden Seitenaufruf UND
// jeden Scroll-Schritt zusammen (siehe browser.js: seitenaufrufZaehlen) -
// bewusst EIN gemeinsamer Zaehler statt zwei getrennter, weil beides
// gleichermassen Anfragen an Pinterest ausloest. Der Tag wird am lokalen
// Kalendertag festgemacht (seitenaufrufe_tag = 'YYYY-MM-DD'), nicht an einer
// laufenden 24h-Frist - ein neuer Kalendertag setzt automatisch auf 0 zurueck.
function heutigerKalendertag() {
  const jetzt = new Date();
  return `${jetzt.getFullYear()}-${String(jetzt.getMonth() + 1).padStart(2, '0')}-${String(jetzt.getDate()).padStart(2, '0')}`;
}

// Siehe istHeutigerSammlerLaufSchonGestartet() - wird in index.js genau in
// dem Moment aufgerufen, in dem ein "grosser" Lauf (Tagesplan/manueller
// Knopf) beschlossen wird, NOCH VOR dem Oeffnen des Browsers. So bleibt der
// Trigger auch dann fuer den Rest des Tages gesperrt, wenn der Lauf selbst
// sofort fehlschlaegt (gleiches Verhalten wie vorher: "gestartet", nicht
// "erfolgreich beendet", war schon immer das Kriterium).
function grosserLaufHeuteSetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET letzter_grosser_lauf_tag = ? WHERE id = 1`).run(heutigerKalendertag());
}

function seitenaufrufZaehlen(db) {
  const heute = heutigerKalendertag();
  const row = db.prepare(`SELECT seitenaufrufe_heute, seitenaufrufe_tag FROM laufsteuerung WHERE id = 1`).get();
  const aktuellerStand = row && row.seitenaufrufe_tag === heute ? row.seitenaufrufe_heute : 0;
  const neuerStand = aktuellerStand + 1;
  db.prepare(`UPDATE laufsteuerung SET seitenaufrufe_heute = ?, seitenaufrufe_tag = ? WHERE id = 1`).run(neuerStand, heute);
  return neuerStand;
}

function seitenaufrufeHeute(db) {
  const heute = heutigerKalendertag();
  const row = db.prepare(`SELECT seitenaufrufe_heute, seitenaufrufe_tag FROM laufsteuerung WHERE id = 1`).get();
  return row && row.seitenaufrufe_tag === heute ? row.seitenaufrufe_heute : 0;
}

// Board-Reserve (2026-12-23, Nutzer-Vorgabe): ein Teil des Tageslimits bleibt
// fuer "Board jetzt abholen" frei - nur so viel, wie das Board gerade braucht:
// steht komplettes Lesen an, boardMaxScrolls + 1, sonst boardReserveKurz. Was
// das Board heute schon verbraucht hat, wird abgezogen. Hoechstens die Haelfte
// des Tageslimits, damit die Suche nie ganz blockiert ist.
function boardAufrufeHeute(db) {
  const row = db.prepare(`SELECT board_aufrufe_heute, board_aufrufe_tag FROM laufsteuerung WHERE id = 1`).get();
  return row && row.board_aufrufe_tag === heutigerKalendertag() ? row.board_aufrufe_heute : 0;
}
function boardAufrufZaehlen(db) {
  const neu = boardAufrufeHeute(db) + 1;
  db.prepare(`UPDATE laufsteuerung SET board_aufrufe_heute = ?, board_aufrufe_tag = ? WHERE id = 1`).run(neu, heutigerKalendertag());
}
function boardVollLesenFaellig(db, einst) {
  const zuletzt = boardVollGelesenAm(db);
  return !zuletzt || (Date.now() - new Date(zuletzt).getTime()) > (einst?.boardVollLesenTage ?? 7) * 86400000;
}
function boardReserveOffen(db, einst) {
  if (!einst || !einst.boardUrl || einst.boardMitLoginLesen === false || einst.boardReserveAktiv === false) return 0;
  const bedarf = boardVollLesenFaellig(db, einst) ? (einst.boardMaxScrolls ?? 40) + 1 : (einst.boardReserveKurz ?? 10);
  const deckel = Math.floor((einst.sammlerMaxSeitenaufrufeProTag ?? 300) / 2);
  return Math.max(0, Math.min(bedarf, deckel) - boardAufrufeHeute(db));
}

// Punkt 5 (allgemeine Schleifenwaechter, siehe waechter.js): fester
// Stunden-/Minuten-Eimer, gleiches Muster wie heutigerKalendertag() oben -
// kein echtes Sliding Window (ein Vorfall GENAU an der Bucket-Grenze
// koennte kurz doppelt zaehlen), aber fuer ein Sicherheitsnetz ausreichend.
function aktuelleStunde() {
  const j = new Date();
  return `${j.getFullYear()}-${String(j.getMonth() + 1).padStart(2, '0')}-${String(j.getDate()).padStart(2, '0')}-${String(j.getHours()).padStart(2, '0')}`;
}
function aktuelleMinute() {
  const j = new Date();
  return `${aktuelleStunde()}-${String(j.getMinutes()).padStart(2, '0')}`;
}
function _eimerZaehlen(db, zaehlSpalte, bucketSpalte, aktuellerBucket) {
  const row = db.prepare(`SELECT ${zaehlSpalte} as n, ${bucketSpalte} as bucket FROM laufsteuerung WHERE id = 1`).get();
  const stand = row && row.bucket === aktuellerBucket ? row.n : 0;
  const neu = stand + 1;
  db.prepare(`UPDATE laufsteuerung SET ${zaehlSpalte} = ?, ${bucketSpalte} = ? WHERE id = 1`).run(neu, aktuellerBucket);
  return neu;
}
function browserStartsZaehlen(db) {
  return _eimerZaehlen(db, 'browser_starts_stunde', 'browser_starts_bucket', aktuelleStunde());
}
function laeufeZaehlen(db) {
  return _eimerZaehlen(db, 'laeufe_stunde', 'laeufe_bucket', aktuelleStunde());
}
function fehlerZaehlen(db) {
  return _eimerZaehlen(db, 'fehler_minute', 'fehler_bucket', aktuelleMinute());
}

// Waechter ausgeloest = Sammler stoppt dauerhaft (keine weiteren Trigger-
// Versuche), bis das EXPLIZIT in der Oberflaeche zurueckgesetzt wird - wie
// bei pinterestSperren() KEIN automatisches Wieder-Anlaufen.
function waechterAusloesen(db, grund) {
  db.prepare(`UPDATE laufsteuerung SET waechter_ausgeloest = 1, waechter_grund = ?, waechter_zeitpunkt = ? WHERE id = 1`)
    .run(grund, new Date().toISOString());
}
function waechterZuruecksetzen(db) {
  db.prepare(`UPDATE laufsteuerung SET waechter_ausgeloest = 0, waechter_grund = NULL, waechter_zeitpunkt = NULL WHERE id = 1`).run();
  // 2026-12-22: auch die Zaehl-Eimer leeren - sonst zaehlt der naechste Start
  // in derselben Stunde einfach weiter (11 -> 12) und der Waechter loest sofort
  // wieder aus, "Zuruecksetzen" war damit innerhalb der Stunde wirkungslos.
  db.prepare(`UPDATE laufsteuerung SET browser_starts_stunde = 0, laeufe_stunde = 0, fehler_minute = 0 WHERE id = 1`).run();
}
function waechterStatus(db) {
  const row = db.prepare(`SELECT waechter_ausgeloest, waechter_grund, waechter_zeitpunkt FROM laufsteuerung WHERE id = 1`).get();
  return { ausgeloest: !!row?.waechter_ausgeloest, grund: row?.waechter_grund ?? null, zeitpunkt: row?.waechter_zeitpunkt ?? null };
}

// Live-Fundzahl fuer den gerade laufenden Warteschlangen-Eintrag (TEIL 5b) -
// zaehlt einfach alle Pins mit dieser lauf_id, unabhaengig vom Status.
function pinsAnzahlFuerLauf(db, laufId) {
  return db.prepare(`SELECT COUNT(*) as n FROM pins WHERE lauf_id = ?`).get(laufId).n;
}

// TEIL 5c: pro Suchbegriff, wie viele Pins insgesamt gefunden und wie viele
// davon angenommen wurden - fuer die Statistik neben jedem gespeicherten
// Begriff. SQLite wertet "status = 'angenommen'" in SUM() als 0/1 aus.
function begriffeStatistiken(db) {
  const rows = db.prepare(`
    SELECT suchbegriff, COUNT(*) as gefunden, SUM(status = 'angenommen') as angenommen
    FROM pins WHERE suchbegriff IS NOT NULL
    GROUP BY suchbegriff
  `).all();
  const nachBegriff = {};
  for (const r of rows) nachBegriff[r.suchbegriff] = { gefunden: r.gefunden, angenommen: r.angenommen || 0 };
  return nachBegriff;
}

// Schritt 3 (2026-10-13): "zuletzt gesucht am" + "Memes beim letzten Mal"
// pro Suchbegriff - ANDERS als begriffeStatistiken() oben (das ist die
// kumulierte Gesamtzahl ueber alle Laeufe). Kein neues Feld in begriffe.json
// noetig: beides laesst sich aus der schon vorhandenen laeufe-Tabelle
// ableiten (letzter abgeschlossener Lauf mit quelle='suche' zu diesem
// Begriff, dessen Pins ueber lauf_id gezaehlt). Wird fuer die
// "laengste nicht gesucht zuerst"-Reihenfolge beim naechsten Lauf gebraucht
// (siehe index.js: naechsterSuchbegriffAusListe()).
// Fix (Auftrag 2026-11-16): ein fehlgeschlagener Lauf (status='fehler', z.B.
// durch den gelegentlichen page.goto-Timeout, siehe CLAUDE.md) zaehlte hier
// bisher als "gesucht" - der Begriff wanderte dadurch faelschlich ans Ende
// der "laengste nicht gesucht zuerst"-Reihenfolge, obwohl de facto NICHTS
// gefunden wurde. Jetzt zusaetzlich 'fehler' ausgeschlossen (neben dem schon
// vorher ausgeschlossenen 'laeuft') - ein Begriff bleibt nach einem
// Fehlschlag vorne in der Reihenfolge und wird beim naechsten Lauf erneut
// versucht, bis er einmal wirklich durchlief.
function begriffeLetzteLaeufe(db) {
  const rows = db.prepare(`
    SELECT l.suchbegriff as begriff, MAX(l.gestartet_am) as letzter_lauf
    FROM laeufe l
    WHERE l.quelle = 'suche' AND l.status NOT IN ('laeuft', 'fehler') AND l.suchbegriff IS NOT NULL
    GROUP BY l.suchbegriff
  `).all();
  const nachBegriff = {};
  for (const r of rows) {
    const lauf = db.prepare(`
      SELECT lauf_id FROM laeufe WHERE suchbegriff = ? AND gestartet_am = ? AND quelle = 'suche' LIMIT 1
    `).get(r.begriff, r.letzter_lauf);
    const memes = lauf ? db.prepare('SELECT COUNT(*) as n FROM pins WHERE lauf_id = ?').get(lauf.lauf_id).n : null;
    nachBegriff[r.begriff] = { zuletztGesuchtAm: r.letzter_lauf, memesLetztesMal: memes };
  }
  return nachBegriff;
}

// Auftrag 2026-11-16 (Suchbegriff-Liste robust gegen Einzelfehler, wie die
// Warteschlange schon ist): wird aufgerufen, wenn ein Begriff auch nach
// einem Wiederholungsversuch endgueltig scheitert - "tage_hintereinander"
// zaehlt dabei bewusst "wie oft hintereinander beim TATSAECHLICHEN Versuch
// gescheitert", nicht Kalendertage (ein Begriff kommt ja nicht jeden Tag an
// die Reihe) - 3 in Folge sollen in der Oberflaeche deutlich auffallen.
function begriffFehlerVermerken(db, begriff, grund) {
  const jetzt = new Date().toISOString();
  db.prepare(`
    INSERT INTO begriffe_fehler (begriff, letzter_fehlschlag_am, grund, tage_hintereinander)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(begriff) DO UPDATE SET
      letzter_fehlschlag_am = excluded.letzter_fehlschlag_am,
      grund = excluded.grund,
      tage_hintereinander = tage_hintereinander + 1
  `).run(begriff, jetzt, String(grund || '').slice(0, 300));
}

// Loescht den Fehler-Zustand komplett (nicht nur zuruecksetzen) - ein
// Begriff, der wieder erfolgreich lief, soll in der Oberflaeche sofort
// wieder unauffaellig sein, kein "alter" Fehlertext soll stehen bleiben.
function begriffErfolgVermerken(db, begriff) {
  db.prepare(`DELETE FROM begriffe_fehler WHERE begriff = ?`).run(begriff);
}

// Fuer die Oberflaeche (/api/begriffe, siehe web.js) - gleiches Muster wie
// begriffeStatistiken()/begriffeLetzteLaeufe() oben (Map statt Array, damit
// der Aufrufer einfach per Begriff nachschlagen kann).
function begriffeFehlerAlle(db) {
  const rows = db.prepare(`SELECT begriff, letzter_fehlschlag_am, grund, tage_hintereinander FROM begriffe_fehler`).all();
  const nachBegriff = {};
  for (const r of rows) nachBegriff[r.begriff] = { letzterFehlschlagAm: r.letzter_fehlschlag_am, grund: r.grund, tageHintereinander: r.tage_hintereinander };
  return nachBegriff;
  return nachBegriff;
}

// 2026-12-23: Board-Pins aus dem RSS-Feed haben nur eine "e1_..."-Kurz-ID,
// deren Detailseite Pinterest leer ausliefert - das loeste faelschlich die
// 24h-Sperre aus. Nur rein numerische IDs haben eine Detailseite.
const NUR_ECHTE_PIN_ID = `pin_id NOT GLOB '*[^0-9]*'`;

// Schritt 4 (2026-10-13): naechster Pin fuer "Aehnliche Pins", ausgeloest
// von Memes, die der Nutzer bereits zugeordnet hat - NICHT mehr vom Rang
// innerhalb einer Suche (das war die alte, per quelleAehnlichePinsAktiv
// abschaltbare Logik, bleibt als totes Feature bestehen). Neueste
// Zuordnung zuerst, jeder Pin wird dafuer nur EINMAL verwendet (siehe
// aehnliche_ausgeloest, Migration oben) - sonst wuerde der taegliche Lauf
// immer wieder denselben, laengst zugeordneten Pin nehmen.
function naechsterZugeordneterFuerAehnliche(db) {
  return db.prepare(`
    SELECT pin_id, suchbegriff FROM pins
    WHERE verwendet = 1 AND aehnliche_ausgeloest = 0 AND ${NUR_ECHTE_PIN_ID}
    ORDER BY entschieden_am DESC LIMIT 1
  `).get();
}

function aehnlicheAusgeloestSetzen(db, pinId) {
  db.prepare('UPDATE pins SET aehnliche_ausgeloest = 1 WHERE pin_id = ?').run(pinId);
}

// Auftrag 2026-11-22 (Kettensuche): Start einer neuen Kette - ein bereits
// angenommenes ("verwendet") Meme mit vielen Herzen, das noch nicht als
// Ketten-Start diente. Eigenes Flag (ketten_start_benutzt, siehe Migration
// oben), damit sich das NICHT mit der bestehenden "Aehnliche Pins"-Logik
// (aehnliche_ausgeloest) in die Quere kommt - beide koennen denselben Pin
// unabhaengig voneinander nutzen.
function naechsterKettenStart(db) {
  return db.prepare(`
    SELECT pin_id, suchbegriff, herzen FROM pins
    WHERE verwendet = 1 AND ketten_start_benutzt = 0 AND herzen IS NOT NULL AND ${NUR_ECHTE_PIN_ID}
    ORDER BY herzen DESC LIMIT 1
  `).get();
}
function kettenStartBenutztSetzen(db, pinId) {
  db.prepare('UPDATE pins SET ketten_start_benutzt = 1 WHERE pin_id = ?').run(pinId);
}

// Auftrag 2026-11-22 (Punkt 6, Statistik): pro Kalendertag + Quelle ('suche'/
// 'kette'/'aehnliche') - verbrauchte Seitenaufrufe aus laeufe, plus aus pins
// (ueber lauf_id verknuepft) wie viele insgesamt in der Durchsicht landeten
// (jemals status='angenommen' erreicht, auch wenn seitdem entschieden),
// davon zugeordnet (verwendet=1) bzw. abgelehnt (aussortiert=1).
function tagesStatistikProQuelle(db) {
  const seitenaufrufeZeilen = db.prepare(`
    SELECT substr(gestartet_am, 1, 10) as tag, quelle, SUM(COALESCE(seitenaufrufe_verbraucht, 0)) as seitenaufrufe
    FROM laeufe WHERE gestartet_am IS NOT NULL GROUP BY tag, quelle
  `).all();
  const pinsZeilen = db.prepare(`
    SELECT substr(l.gestartet_am, 1, 10) as tag, l.quelle,
      SUM(CASE WHEN p.status IN ('angenommen','verwendet','schon_verwendet','aussortiert') THEN 1 ELSE 0 END) as durchsicht,
      SUM(CASE WHEN p.verwendet = 1 THEN 1 ELSE 0 END) as zugeordnet,
      SUM(CASE WHEN p.aussortiert = 1 THEN 1 ELSE 0 END) as abgelehnt
    FROM pins p JOIN laeufe l ON p.lauf_id = l.lauf_id
    WHERE l.gestartet_am IS NOT NULL GROUP BY tag, l.quelle
  `).all();
  const key = (tag, quelle) => `${tag}|${quelle}`;
  const ergebnis = {};
  for (const r of seitenaufrufeZeilen) {
    ergebnis[key(r.tag, r.quelle)] = { tag: r.tag, quelle: r.quelle, seitenaufrufe: r.seitenaufrufe, durchsicht: 0, zugeordnet: 0, abgelehnt: 0 };
  }
  for (const r of pinsZeilen) {
    const k = key(r.tag, r.quelle);
    if (!ergebnis[k]) ergebnis[k] = { tag: r.tag, quelle: r.quelle, seitenaufrufe: 0, durchsicht: 0, zugeordnet: 0, abgelehnt: 0 };
    ergebnis[k].durchsicht = r.durchsicht; ergebnis[k].zugeordnet = r.zugeordnet; ergebnis[k].abgelehnt = r.abgelehnt;
  }
  return Object.values(ergebnis).sort((a, b) => (a.tag < b.tag ? 1 : a.tag > b.tag ? -1 : a.quelle.localeCompare(b.quelle)));
}

// ============================================================
// Schritt 2 - Bilderkennung (Teil 1) + Endbewertung (Teil 3/4)
// ============================================================

// Teil 1: Pins, die noch durch die Bilderkennung muessen. status kann
// 'vorgemerkt' (frisch, noch nie versucht) oder 'vision_fehler' (bereits
// fehlgeschlagene Versuche, aber < 3) sein. Altbestand hat weder von beiden
// Status, faellt also automatisch raus (kein extra Filter noetig).
// dateipfad IS NOT NULL ist eine reine SQL-Vorpruefung (guenstig, filtert
// die meisten Alt-Zombies ohne Dateipfad direkt raus) - OB die Datei
// tatsaechlich noch auf der Platte liegt, kann SQL nicht pruefen, das macht
// vision.js zusaetzlich per fs.existsSync BEVOR ein Bild in die gedrosselte
// Schlange kommt (siehe vision.js: pinsMitEchterDateiFiltern).
function pinsFuerVision(db, limit) {
  return db.prepare(`
    SELECT * FROM pins
    WHERE status IN ('vorgemerkt', 'vision_fehler') AND tags_json IS NULL
      AND vision_versuche < 3 AND dateipfad IS NOT NULL
    ORDER BY gefunden_am ASC
    LIMIT ?
  `).all(limit);
}

// Pin hat gar keine (mehr auffindbare) Bilddatei - wird EINMALIG und
// ENDGUELTIG aussortiert, keine drei Versuche wie bei einem echten
// Bilderkennungs-Fehler (das waere hier sinnlos, das Bild kommt nie zurueck).
function pinOhneBildSetzen(db, pinId) {
  db.prepare(`UPDATE pins SET status = 'ohne_bild', entschieden_am = ? WHERE pin_id = ?`).run(new Date().toISOString(), pinId);
}

// Auftrag 2026-11-17 (Schritt 2, Text-Filter): versteckter Bereich "Ohne
// Text" unter Erweitert - neueste zuerst, wie die anderen Verlaufslisten.
function pinsOhneText(db, limit = 100) {
  return db.prepare(`SELECT * FROM pins WHERE status = 'ohne_text' ORDER BY entschieden_am DESC LIMIT ?`).all(limit);
}

// Zurueckholen in die normale Durchsicht: status='vorgemerkt' +
// punkte_vorlaeufig=1, GENAU wie ein frisch klassifizierter Pin - wird vom
// naechsten normalen vision.js-Zyklus (endbewertungDurchfuehren/
// ablageDurchfuehren) ganz regulaer aufgegriffen, keine Spezialbehandlung
// noetig. tags_json/dateipfad bleiben unangetastet (schon vorhanden).
function pinOhneTextZurueckholen(db, pinId) {
  db.prepare(`UPDATE pins SET status = 'vorgemerkt', punkte_vorlaeufig = 1 WHERE pin_id = ? AND status = 'ohne_text'`).run(pinId);
}

// 2026-12-22: alle "Ohne Text"-Pins nochmal durch die Bilderkennung schicken
// (neues Modell). tags_json=NULL + vision_versuche=0 -> pinsFuerVision()
// greift sie im naechsten vision.js-Zyklus ganz normal wieder auf; findet das
// Modell wieder zu wenig Text, landen sie wieder unter "Ohne Text".
function ohneTextNeuPruefen(db) {
  return db.prepare(`UPDATE pins SET status = 'vorgemerkt', tags_json = NULL, vision_versuche = 0, punkte = NULL
    WHERE status = 'ohne_text' AND dateipfad IS NOT NULL`).run().changes;
}

// Erfolgreiche Klassifizierung: alle gespiegelten Spalten + volles JSON in
// tags_json. status wird von Teil 2 (Aussortieren) vorgegeben - entweder
// 'kein_meme' oder unveraendert 'vorgemerkt' (Endbewertung/Ablage folgen erst
// spaeter in Teil 3/4).
function visionErgebnisSpeichern(db, pinId, tags, status) {
  // Nutzer-Vorgabe: Themen-Grossschreibung vereinheitlichen ("familie" und
  // "Familie" sollen EIN Thema sein), damit sich keine neuen Varianten mehr
  // ansammeln. Der KI-Prompt gibt zwar schon eine feste Kleinschreib-Liste
  // vor (siehe klassifizierung.js), trotzdem als Sicherheitsnetz hier.
  if (typeof tags.thema === 'string') tags.thema = tags.thema.trim().toLowerCase();
  db.prepare(`
    UPDATE pins SET
      ist_meme = ?, meme_sicherheit = ?, sprache_im_bild = ?, wortanzahl_im_bild = ?,
      witz_uebersetzbar = ?, hat_wasserzeichen = ?, wirkt_wie_videobild = ?, echte_personen = ?,
      sprache_pruefen = ?,
      tags_json = ?, status = ?, entschieden_am = ?
    WHERE pin_id = ?
  `).run(
    tags.ist_meme ? 1 : 0,
    tags.meme_sicherheit,
    tags.sprache_im_bild,
    tags.wortanzahl_im_bild,
    tags.witz_uebersetzbar ? 1 : 0,
    tags.hat_wasserzeichen ? 1 : 0,
    tags.wirkt_wie_videobild ? 1 : 0,
    tags.echte_personen ? 1 : 0,
    // Schritt B1: tags.sprache_im_bild ist zu diesem Zeitpunkt schon die
    // DETERMINISTISCHE Erkennung (vision.js ueberschreibt das KI-Feld vor
    // diesem Aufruf, siehe dort) - 'unklar' setzt die Pruef-Markierung.
    tags.sprache_im_bild === 'unklar' ? 1 : 0,
    JSON.stringify(tags),
    status,
    new Date().toISOString(),
    pinId
  );
}

// Schritt 1.4: Sprach-Korrektur-Button in der Durchsicht - die Bilderkennung
// liegt bei der Sprache oft falsch (siehe CLAUDE.md fuer Beispiele). Setzt
// NUR die Spalte, die Stufen-Neuberechnung macht web.js direkt danach
// (braucht rang_punkte.json + weicheMarkierungen, beides nicht in db.js).
function spracheImBildKorrigieren(db, pinId, neueSprache) {
  // Schritt B1: eine manuelle Bestaetigung/Korrektur ueber den Sprach-Button
  // raeumt IMMER die "Sprache pruefen"-Markierung ab, auch wenn der Nutzer
  // zufaellig dieselbe Sprache nochmal waehlt - das Bestaetigen SELBST ist
  // die gewollte Aktion ("unklar -> Stufe nur, wenn ich es bestaetige").
  db.prepare('UPDATE pins SET sprache_im_bild = ?, sprache_pruefen = 0 WHERE pin_id = ?').run(neueSprache, pinId);
}

// Fehlgeschlagener Versuch (Netzwerk/API-Fehler oder kein gueltiges JSON
// auch nach einer Wiederholung) - zaehlt mit, max. 3 Versuche insgesamt
// (siehe pinsFuerVision: vision_versuche < 3), danach bleibt status
// dauerhaft 'vision_fehler'.
function visionVersuchFehlgeschlagen(db, pinId) {
  db.prepare(`
    UPDATE pins SET vision_versuche = vision_versuche + 1, status = 'vision_fehler', entschieden_am = ?
    WHERE pin_id = ?
  `).run(new Date().toISOString(), pinId);
}

// Teil 3 (Endbewertung): alle vision-geprueften Pins, die Teil 2 ueberlebt
// haben (status noch 'vorgemerkt', tags_json vorhanden) und noch nicht
// final bewertet wurden. punkte_vorlaeufig=1 ist dafuer das Signal (wird bei
// JEDEM neuen Pin schon in Schritt A gesetzt, siehe pinEinfuegenFallsNeu) -
// NICHT "punkte IS NULL", weil eine zu kleine Gruppe zwar schon einen
// (vorlaeufigen) Punktwert bekommt, aber trotzdem als vorlaeufig markiert
// bleibt (siehe endbewertungErgebnisSetzen).
function pinsZurEndbewertung(db) {
  return db.prepare(`
    SELECT * FROM pins
    WHERE status = 'vorgemerkt' AND tags_json IS NOT NULL AND punkte_vorlaeufig = 1
  `).all();
}

// Seit Schritt 1.4 UNBENUTZT (endbewertung.js bewertet jeden Pin direkt
// anhand seiner eigenen Herzzahl+Sprache, keine Gruppen/Rang-Neuberechnung
// mehr noetig) - bleibt stehen fuer eine evtl. spaetere Wiederverwendung,
// wird aber von keinem aktuellen Code mehr aufgerufen. Alte Beschreibung:
// Gruppierung war suchbegriff+sprache_im_bild UEBER ALLE Laeufe hinweg
// (nicht pro einzelner lauf_id) - liefert ALLE Mitglieder einer Gruppe, die
// schon einmal die Bilderkennung durchlaufen haben und noch im Meme-Pool
// sind (status='vorgemerkt') ODER schon abgelegt wurden (status=
// 'angenommen'). suchbegriff kann null sein (Startseite/Aehnliche Pins) -
// COALESCE gruppiert diese trotzdem stabil zusammen statt sie einzeln
// rauszufiltern.
function pinsGruppeFuerEndbewertung(db, suchbegriff, sprache) {
  return db.prepare(`
    SELECT * FROM pins
    WHERE status IN ('vorgemerkt', 'angenommen') AND tags_json IS NOT NULL
      AND sprache_im_bild = ? AND COALESCE(suchbegriff, '(kein suchbegriff)') = ?
  `).all(sprache, suchbegriff ?? '(kein suchbegriff)');
}

// Rang+Punkte aus Teil 3 setzen. Bei einer zu kleinen Gruppe (< endbewertung
// MindestGroesse) bekommen laut Auftrag ALLE trotzdem 5 Punkte, bleiben aber
// mit punkte_vorlaeufig=1 markiert (informativ - sie werden trotzdem sofort
// wie alle anderen bewerteten Pins von Teil 4 nach ausgabe/ verschoben,
// siehe pinsZurAblage: die prueft nur auf einen gesetzten Punktwert, nicht
// auf punkte_vorlaeufig).
function endbewertungErgebnisSetzen(db, pinId, { rang, punkte, punkteVorlaeufig }) {
  db.prepare(`
    UPDATE pins SET rang_im_lauf = ?, punkte = ?, punkte_vorlaeufig = ?
    WHERE pin_id = ?
  `).run(rang, punkte, punkteVorlaeufig ? 1 : 0, pinId);
}

// Teil 4 (Ablage): alle Pins, die gerade (oder in einem fruehren,
// evtl. abgebrochenen Lauf) Punkte bekommen haben, aber noch nicht
// verschoben wurden (status noch 'vorgemerkt'). Sortiert nach Punkten
// absteigend, wie gefordert - die besten Memes landen in den niedrigsten
// Ordnernummern.
function pinsZurAblage(db) {
  return db.prepare(`
    SELECT * FROM pins WHERE status = 'vorgemerkt' AND punkte IS NOT NULL
    ORDER BY punkte DESC, herzen DESC
  `).all();
}

// Nach dem Verschieben aus roh/ nach ausgabe/: status=angenommen, dateipfad
// zeigt jetzt auf die ENDGUELTIGE Position (vorher: Position in roh/).
function pinAngenommenSetzen(db, pinId, dateipfad) {
  db.prepare(`
    UPDATE pins SET status = 'angenommen', dateipfad = ?, entschieden_am = ?
    WHERE pin_id = ?
  `).run(dateipfad, new Date().toISOString(), pinId);
}

// ============================================================
// Schritt 3 - Weboberflaeche (rein lesend bis auf die drei
// Klick-Aktionen ganz unten). Sammler/Vision werden hierdurch nicht
// veraendert.
// ============================================================

// Kopfbereich: Gesamtzahlen. "wartetAufVision" spiegelt bewusst genau die
// Bedingung aus db.pinsFuerVision (status+tags_json+vision_versuche),
// zusaetzlich dateipfad IS NOT NULL - Pins ohne Datei (siehe vision.js-
// Fehlermeldung "kein dateipfad gesetzt") warten in Wahrheit auf nichts,
// die wuerden die Anzeige sonst unehrlich hochtreiben.
// Punkt 3: SQL-Fragment fuer "unter der sprachbasierten Mindest-Herzen-
// Grenze" - gemeinsam fuer kopfstatistiken() (Zaehler) und
// memesBedingungenBauen() (Ausblenden), damit beide nie auseinanderlaufen.
// Platzhalter-Reihenfolge: erst die englische/unklare Grenze, dann die
// deutsche (siehe CASE-Reihenfolge).
function herzenUnterGrenzeSql() {
  return `herzen < CASE WHEN sprache_im_bild IN ('en','unklar') THEN ? ELSE ? END`;
}

function kopfstatistiken(db, grenzen) {
  const zaehlen = (sql, ...params) => db.prepare(sql).get(...params).n;
  return {
    gesammelt: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE status = 'gesammelt'`),
    vorgemerkt: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE status = 'vorgemerkt'`),
    visionGeprueft: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE tags_json IS NOT NULL`),
    angenommen: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE status = 'angenommen'`),
    verwendet: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE verwendet = 1`),
    schonVerwendet: zaehlen(`SELECT COUNT(*) as n FROM pins WHERE schon_verwendet = 1`),
    wartetAufVision: zaehlen(`
      SELECT COUNT(*) as n FROM pins
      WHERE status IN ('vorgemerkt','vision_fehler') AND tags_json IS NULL
        AND vision_versuche < 3 AND dateipfad IS NOT NULL
    `),
    // Schritt B1/B3: wie viele angenommene, noch unbenutzte Pins warten auf
    // eine manuelle Sprach-Bestaetigung (fuer den "Heute"-Block/Filter).
    sprachePruefen: zaehlen(`
      SELECT COUNT(*) as n FROM pins
      WHERE status = 'angenommen' AND aussortiert = 0 AND verwendet = 0 AND sprache_pruefen = 1
    `),
    // Punkt 3 (2026-10-13): bereits angenommene, noch nicht durchgesehene
    // Pins, die unter die NEUEN festen Mindest-Herzen-Grenzen fallen - werden
    // aus dem Raster ausgeblendet (siehe memesBedingungenBauen), aber nicht
    // geloescht. Fuer die "Heute"-Zeile, damit nachvollziehbar bleibt, warum
    // die sichtbare Anzahl kleiner ist als "angenommen".
    herzenZuWenig: zaehlen(`
      SELECT COUNT(*) as n FROM pins
      WHERE status = 'angenommen' AND aussortiert = 0 AND verwendet = 0 AND schon_verwendet = 0
        AND ${herzenUnterGrenzeSql()}
    `, grenzen.en, grenzen.de),
    // Auftrag 2026-11-22: eigener, sichtbarer Zaehler fuer "herzen IS NULL"
    // (keine_herzen=1, siehe Feste Regel 18) - diese Pins sollen laut
    // Vorgabe NORMAL in der Durchsicht erscheinen (nur als "keine Herzen"
    // markiert), nicht ausgeblendet werden. Herzen-Schwellen-Vergleich mit
    // NULL liefert in SQL weder wahr noch falsch, sondern NULL - zaehlt hier
    // deshalb bewusst NICHT mit zu herzenZuWenig (das waere sachlich falsch:
    // "unbekannt" ist nicht dasselbe wie "zu wenig").
    herzenUnbekannt: zaehlen(`
      SELECT COUNT(*) as n FROM pins
      WHERE status = 'angenommen' AND aussortiert = 0 AND verwendet = 0 AND schon_verwendet = 0
        AND herzen IS NULL
    `),
  };
}

// Schritt B3: "Heute"-Block in der Kopfzeile - neue Funde (gefunden_am) und
// Zuordnungen (entschieden_am + verwendet=1) seit der letzten lokalen
// Mitternacht, gleiche Kalendertag-Logik wie index.js: heutigerKalendertag.
function heuteStatistiken(db) {
  const mitternachtHeute = new Date();
  mitternachtHeute.setHours(0, 0, 0, 0);
  const seit = mitternachtHeute.toISOString();
  return {
    neueFunde: db.prepare(`SELECT COUNT(*) as n FROM pins WHERE gefunden_am >= ?`).get(seit).n,
    zugeordnet: db.prepare(`SELECT COUNT(*) as n FROM pins WHERE verwendet = 1 AND entschieden_am >= ?`).get(seit).n,
  };
}

// Zaehler pro Thema (nur angenommene, nicht aussortierte Memes - das
// Thema steckt nur in tags_json, JSON1 ist in better-sqlite3 eingebaut).
function themenZaehler(db) {
  return db.prepare(`
    SELECT json_extract(tags_json, '$.thema') as thema, COUNT(*) as n
    FROM pins WHERE status = 'angenommen' AND aussortiert = 0 AND tags_json IS NOT NULL
    GROUP BY thema ORDER BY n DESC
  `).all();
}

// Kopfbereich: welcher Suchbegriff ist gerade dran? lauf_id traegt das
// Format "quelle:suchbegriff:zeitstempel" (siehe index.js:neueLaufId) - aus
// dem zuletzt gefundenen Pin ableiten, ohne den Sammler selbst anzufassen
// oder zu fragen.
function aktuellerLauf(db) {
  const row = db.prepare(`SELECT lauf_id FROM pins WHERE lauf_id IS NOT NULL ORDER BY gefunden_am DESC LIMIT 1`).get();
  if (!row || !row.lauf_id) return null;
  const [quelle, suchbegriff] = row.lauf_id.split(':');
  return { quelle, suchbegriff: suchbegriff === 'na' ? null : suchbegriff };
}

// "📌 Von dir"-Eintrag im Themen-Dropdown (Auftrag 2026-12-16): Anzahl noch
// offener eigener Board-Pins, gepollt ueber /api/kopf (gleicher Rhythmus wie
// themenZaehler oben) - dieselben Bedingungen wie der feste "nurUnbenutzt"-
// Normalfall in memesBedingungenBauen, nur zusaetzlich auf quelle='board'
// eingeschraenkt statt auf ein echtes Thema.
// 2026-12-22: exakt dieselbe Bedingung wie die Liste (memesAnzahl), damit
// Zaehler und Kacheln nie wieder auseinanderlaufen koennen.
function vonDirOffenAnzahl(db, grenzen) {
  return memesAnzahl(db, { filter: { nurUnbenutzt: true, quelle: 'board' }, grenzen });
}

// Distinkte Werte fuer die Filter-Dropdowns, ueber den kompletten
// angenommenen (nicht aussortierten) Bestand - unabhaengig von den anderen
// gerade aktiven Filtern (bewusst keine facettierte Zwischenfilterung, das
// wurde nicht verlangt).
function filterOptionen(db) {
  const werte = (sql) => db.prepare(sql).all().map((r) => r.wert).filter((w) => w != null && w !== '');
  return {
    themen: werte(`SELECT DISTINCT json_extract(tags_json,'$.thema') as wert FROM pins WHERE status='angenommen' AND aussortiert=0 ORDER BY wert`),
    sprachen: werte(`SELECT DISTINCT sprache_im_bild as wert FROM pins WHERE status='angenommen' AND aussortiert=0 ORDER BY wert`),
    quellen: werte(`SELECT DISTINCT quelle as wert FROM pins WHERE status='angenommen' AND aussortiert=0 ORDER BY wert`),
    suchbegriffe: werte(`SELECT DISTINCT suchbegriff as wert FROM pins WHERE status='angenommen' AND aussortiert=0 ORDER BY wert`),
  };
}

const SORT_SPALTEN = {
  punkte: 'punkte DESC, herzen DESC',
  herzen: 'herzen DESC',
  fundzeit: 'gefunden_am DESC',
};

// Gemeinsame WHERE-Bedingungen fuer memesAbfragen UND memesAnzahl (Durchgeh-
// Modus, TEIL 5) - an einer Stelle gepflegt, damit beide niemals auseinanderlaufen.
function memesBedingungenBauen(filter = {}, grenzen) {
  const bedingungen = [`status = 'angenommen'`, `aussortiert = 0`];
  const params = [];
  if (filter.nurUnbenutzt) bedingungen.push(`verwendet = 0 AND schon_verwendet = 0`);
  if (filter.thema) { bedingungen.push(`json_extract(tags_json,'$.thema') = ?`); params.push(filter.thema); }
  if (filter.sprache) { bedingungen.push(`sprache_im_bild = ?`); params.push(filter.sprache); }
  if (filter.quelle) { bedingungen.push(`quelle = ?`); params.push(filter.quelle); }
  if (filter.suchbegriff) { bedingungen.push(`suchbegriff = ?`); params.push(filter.suchbegriff); }
  // Board-Pins (2026-12-22): haben keine Herzen und landen deshalb immer in
  // Stufe 1 - die Mindest-Stufe ("ab Stufe 5") blendete sie komplett aus,
  // waehrend der "📌 Von dir (N)"-Zaehler sie mitzaehlte. Wie beim Herz-
  // Filter (Feste Regel #24) gilt die Mindest-Stufe fuer sie nicht.
  if (filter.punkteVon != null) { bedingungen.push(`(punkte >= ? OR quelle = 'board')`); params.push(filter.punkteVon); }
  if (filter.punkteBis != null) { bedingungen.push(`punkte <= ?`); params.push(filter.punkteBis); }
  // Schritt B3: gezielt NUR die Pins zeigen, die noch eine Sprach-
  // Bestaetigung brauchen (siehe B1: sprache_pruefen).
  if (filter.spracheProblem) bedingungen.push(`sprache_pruefen = 1`);
  // Punkt 3 (2026-10-13): schon gesammelte, noch nicht durchgesehene Pins
  // unter der NEUEN Mindest-Herzen-Grenze ausblenden (nicht loeschen) - siehe
  // kopfstatistiken() fuer den dazugehoerigen Zaehler.
  // Auftrag 2026-11-22 (echter Bug, live gefunden: 333 Pins mit
  // herzen IS NULL waren dadurch komplett unsichtbar, OHNE in irgendeiner
  // Statistik aufzutauchen): SQL wertet "NULL < x" als NULL (weder wahr
  // noch falsch), "NOT (NULL)" bleibt NULL - eine Pin-Zeile mit
  // herzen=NULL (keine_herzen=1, siehe Feste Regel 18) fiel durch
  // "NOT (herzen < grenze)" deshalb IMMER raus, obwohl sie laut Vorgabe
  // normal (nur als "keine Herzen" markiert) erscheinen soll. Jetzt
  // explizit durchgelassen: "herzen IS NULL OR NOT (herzen < grenze)".
  if (grenzen) { 
    // Board-Pins (2026-12-22): die Herz-Grenze gilt fuer sie NIE (Feste Regel
    // #24). Seit #33 koennen sie aber eine Herzzahl haben (aus der Suche
    // uebernommen oder beim angemeldeten Lesen) und wurden hier ausgeblendet,
    // waehrend der "Von dir (N)"-Zaehler sie mitzaehlte.
    bedingungen.push(`(quelle = 'board' OR herzen IS NULL OR NOT (${herzenUnterGrenzeSql()}))`); params.push(grenzen.en, grenzen.de); }
  return { bedingungen, params };
}

// Schritt 3.2: "gelernt" ist kein SQL-ORDER-BY wie die anderen Sortierungen
// (siehe SORT_SPALTEN) - die Bewertung kommt aus lernen.js (JS-Funktion je
// Pin), deshalb hier ein eigener Pfad: alle gefilterten Pins laden, bewerten,
// in JS sortieren, DANACH erst Limit/Offset anwenden. Bei der aktuellen
// Groessenordnung (wenige tausend Pins) unproblematisch. Trainiert bei jedem
// Aufruf frisch auf dem aktuellen Entscheidungsstand (keine Zwischenspeicherung -
// bei Pinscouts Nutzungsumfang ist das schnell genug und immer aktuell).
function memesNachGelerntSortieren(db, bedingungen, params, limit, offset) {
  const kandidaten = db.prepare(`SELECT * FROM pins WHERE ${bedingungen.join(' AND ')}`).all(...params);
  const entscheidungen = db.prepare(`
    SELECT herzen, sprache_im_bild, quelle, tags_json, verwendet, schon_verwendet, aussortiert
    FROM pins WHERE status = 'angenommen' AND (verwendet = 1 OR schon_verwendet = 1 OR aussortiert = 1)
  `).all();
  const modell = lernen.trainiere(entscheidungen);
  const bewertet = kandidaten.map((pin) => ({ pin, score: lernen.bewerte(pin, modell) }));
  // Board-Import (2026-12-15): auch bei "gelernt" sollen eigene Board-Pins
  // ganz oben bleiben (siehe memesAbfragen unten) - erst nach Board-
  // Zugehoerigkeit, dann nach Score sortieren.
  bewertet.sort((a, b) => {
    const boardUnterschied = (b.pin.quelle === 'board' ? 1 : 0) - (a.pin.quelle === 'board' ? 1 : 0);
    if (boardUnterschied !== 0) return boardUnterschied;
    return b.score - a.score;
  });
  return bewertet.slice(offset, offset + limit).map((x) => x.pin);
}

// Das Raster: angenommene, nicht aussortierte Memes, gefiltert+sortiert+
// paginiert. filter-Felder sind alle optional (undefined/'' = kein Filter).
//
// Board-Import (Auftrag 2026-12-15, Punkt 4): Pins vom eigenen Board
// (quelle='board') sollen IMMER ganz oben in der Durchsicht erscheinen,
// unabhaengig von der gewaehlten Sortierung - "(quelle = 'board') DESC" vor
// der eigentlichen Sortierung reicht dafuer (SQLite wertet den Vergleich als
// 0/1 aus), ohne memesBedingungenBauen/den Filter selbst anzufassen.
function memesAbfragen(db, { sort, filter = {}, limit, offset, grenzen }) {
  const { bedingungen, params } = memesBedingungenBauen(filter, grenzen);
  if (sort === 'gelernt') return memesNachGelerntSortieren(db, bedingungen, params, limit, offset);
  const orderBy = SORT_SPALTEN[sort] || SORT_SPALTEN.punkte;
  const sql = `
    SELECT * FROM pins
    WHERE ${bedingungen.join(' AND ')}
    ORDER BY (quelle = 'board') DESC, ${orderBy}
    LIMIT ? OFFSET ?
  `;
  return db.prepare(sql).all(...params, limit, offset);
}

// Exakte Trefferzahl fuer denselben Filter, OHNE Limit/Offset - fuer den
// Durchgeh-Modus (TEIL 5), der anzeigen soll "wieviele noch offen sind".
function memesAnzahl(db, { filter = {}, grenzen }) {
  const { bedingungen, params } = memesBedingungenBauen(filter, grenzen);
  return db.prepare(`SELECT COUNT(*) as n FROM pins WHERE ${bedingungen.join(' AND ')}`).get(...params).n;
}

function memeVerwendetSetzen(db, pinId, wert) {
  db.prepare(`UPDATE pins SET verwendet = ?, entschieden_am = ? WHERE pin_id = ?`).run(wert ? 1 : 0, new Date().toISOString(), pinId);
}

function memeAussortiertSetzen(db, pinId, wert) {
  db.prepare(`UPDATE pins SET aussortiert = ?, entschieden_am = ? WHERE pin_id = ?`).run(wert ? 1 : 0, new Date().toISOString(), pinId);
}

// "Schon verwendet" (Punkt 4/5 des Auftrags): eigenstaendig von "verwendet" -
// markiert ein Meme, das der Nutzer beim Durchsehen als bereits frueher
// genutzt wiedererkennt (z.B. ein Repost). Zaehlt fuer "nur unbenutzte" GENAUSO
// wie verwendet=1 (siehe memesAbfragen), bleibt aber ein eigenes Feld, damit
// der Grund nachvollziehbar bleibt.
function memeSchonVerwendetSetzen(db, pinId, wert) {
  db.prepare(`UPDATE pins SET schon_verwendet = ?, entschieden_am = ? WHERE pin_id = ?`).run(wert ? 1 : 0, new Date().toISOString(), pinId);
}

function memeSternSetzen(db, pinId, wert) {
  db.prepare(`UPDATE pins SET stern = ? WHERE pin_id = ?`).run(wert ? 1 : 0, pinId);
}

module.exports = {
  verwaisteLaeufeAbschliessen,
  DB_PFAD,
  oeffneDatenbank,
  pinEinfuegenFallsNeu,
  pinsEinesLaufs,
  pinsInBearbeitung,
  vorfilterErgebnisSetzen,
  warteschlangeEintragen,
  warteschlangeNaechsterWartenderEintrag,
  warteschlangeAnzeigen,
  warteschlangeStatusSetzen,
  warteschlangeEntfernen,
  warteschlangeVerschieben,
  laufAnlegen,
  laufAbschliessen,
  letztenLaufGrundSetzen,
  pinsInBearbeitungFuerLauf,
  angenommenAnzahlFuerLauf,
  laufAktuell,
  laeufeAbgeschlossen,
  abbruchAnfordern,
  abbruchZuruecksetzen,
  istAbbruchAngefordert,
  pinsAnzahlFuerLauf,
  begriffeStatistiken,
  begriffeLetzteLaeufe,
  begriffFehlerVermerken,
  begriffErfolgVermerken,
  begriffeFehlerAlle,
  naechsterZugeordneterFuerAehnliche,
  aehnlicheAusgeloestSetzen,
  naechsterKettenStart,
  kettenStartBenutztSetzen,
  tagesStatistikProQuelle,
  statusSetzen,
  herzenUndPunkteSetzen,
  keineHerzenSetzen,
  phashSetzen,
  allePhashes,
  sperrendePhashes,
  boardPinBekanntBehandeln,
  boardPinWuerdeWiederaufgenommen,
  alsBoardMarkieren,
  pinsDoppelt,
  pinDoppeltZurueckholen,
  pinsDuplikatIgnorierenOffen,
  boardVollGelesenAm,
  boardVollLesenFaellig,
  boardReserveOffen,
  boardAufrufeHeute,
  boardAufrufZaehlen,
  boardVollGelesenSetzen,
  doppeltGesehenErhoehen,
  pinHolen,
  anzahlDateienImOrdner,
  hoechsteOrdnerNummer,
  pinsFuerVision,
  pinOhneBildSetzen,
  pinsOhneText,
  ohneTextNeuPruefen,
  pinOhneTextZurueckholen,
  visionErgebnisSpeichern,
  visionVersuchFehlgeschlagen,
  pinsZurEndbewertung,
  pinsGruppeFuerEndbewertung,
  endbewertungErgebnisSetzen,
  pinsZurAblage,
  pinAngenommenSetzen,
  kopfstatistiken,
  heuteStatistiken,
  themenZaehler,
  vonDirOffenAnzahl,
  aktuellerLauf,
  filterOptionen,
  memesAbfragen,
  memesAnzahl,
  memeVerwendetSetzen,
  memeAussortiertSetzen,
  memeSchonVerwendetSetzen,
  memeSternSetzen,
  manuellenStartAnfordern,
  manuellenStartZuruecksetzen,
  istManuellerStartAngefordert,
  istHeutigerSammlerLaufSchonGestartet,
  grosserLaufHeuteSetzen,
  spracheImBildKorrigieren,
  pinterestSperren,
  pinterestEntsperren,
  pinterestEntsperrenPerKnopf,
  pinterestSperrStatus,
  letzterBoardImportAm,
  boardImportZeitpunktSetzen,
  boardImportAnfordern,
  boardImportAnforderungAbholen,
  boardImportStatusSetzen,
  boardImportStatus,
  pinExistiert,
  seitenaufrufZaehlen,
  seitenaufrufeHeute,
  browserStartsZaehlen,
  laeufeZaehlen,
  fehlerZaehlen,
  waechterAusloesen,
  waechterZuruecksetzen,
  waechterStatus,
};
