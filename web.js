// web.js - PinScout Schritt 3: Weboberflaeche. Eigener, unabhaengiger
// Prozess (pm2: pinscout-web). Greift NUR lesend auf Sammler/Vision zu
// (pm2 jlist fuer den Status, sonst reine SELECTs) - Ausnahme sind die drei
// Klick-Aktionen (verwendet/aussortiert/stern), die gezielt einzelne
// Spalten schreiben. index.js/vision.js werden dabei nicht angefasst.

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const express = require('express');
const dbMod = require('./src/db');
const { browserStarten, PinterestGesperrtError } = require('./src/browser');
const { merken, entfernen } = require('./src/board');
const { pinDetailUrl, begriffEntpacken } = require('./src/quellen');
const { log, fehler } = require('./src/logger');

const { stufeFuerHerzen } = require('./src/endbewertung');
const { weicheMarkierungen } = require('./src/klassifizierung');

const einstellungen = require('./config/einstellungen.json');
const rangPunkteConfig = require('./config/rang_punkte.json');

const EINSTELLUNGEN_PFAD = path.join(__dirname, 'config', 'einstellungen.json');
const BEGRIFFE_PFAD = path.join(__dirname, 'config', 'begriffe.json');

const conn = dbMod.oeffneDatenbank();
const app = express();
app.use(express.json());

// ============================================================
// HTTP Basic Auth - ALLERERSTE Middleware, vor jeder Route und vor der
// statischen Datei. Kein Endpunkt (auch keine Bilder) ist ohne Anmeldung
// erreichbar.
// ============================================================
app.use((req, res, next) => {
  const header = req.headers.authorization || '';
  const [schema, kodiert] = header.split(' ');
  if (schema === 'Basic' && kodiert) {
    const dekodiert = Buffer.from(kodiert, 'base64').toString('utf8');
    const trennstelle = dekodiert.indexOf(':');
    const nutzer = dekodiert.slice(0, trennstelle);
    const passwort = dekodiert.slice(trennstelle + 1);
    if (nutzer === einstellungen.webBenutzername && passwort === einstellungen.webPasswort) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="PinScout"');
  res.status(401).send('Anmeldung erforderlich');
});

// ============================================================
// Kopfbereich
// ============================================================
function pm2StatusAbfragen() {
  try {
    const ausgabe = execSync('pm2 jlist', { encoding: 'utf8', timeout: 5000 });
    const liste = JSON.parse(ausgabe);
    const statusVon = (name) => liste.find((p) => p.name === name)?.pm2_env?.status ?? null;
    const sammlerStatus = statusVon('pinscout');
    return {
      sammlerLaeuft: sammlerStatus === 'online',
      // Schritt 1.1: pm2 gibt bei max_restarts auf und bleibt auf "errored"
      // stehen (siehe ecosystem.config.js) - das muss in der Oberflaeche klar
      // auffallen, statt nur als "laeuft nicht" (= koennte auch einfach
      // gestoppt sein) durchzugehen.
      sammlerFehlerhaft: sammlerStatus === 'errored',
      visionLaeuft: statusVon('pinscout-vision') === 'online',
    };
  } catch (e) {
    // pm2 selbst nicht erreichbar (z.B. laeuft dieser Prozess mal ohne pm2
    // zum Testen) - lieber unbekannt melden als falsch "laeuft nicht".
    return { sammlerLaeuft: null, sammlerFehlerhaft: null, visionLaeuft: null };
  }
}

// Punkt 4a, seit Schritt 1.2 vereinfacht: der Sammler laeuft automatisch
// NUR noch per Startseite-Tagesplan (keine begriffe.json-Rotation mehr,
// siehe index.js) - die Vorschau muss deshalb keine Suchbegriff-Reihenfolge
// mehr nachbilden, nur noch Warteschlange vs. Tagesplan/Leerlauf
// unterscheiden.
function naechsteQuelleVorschau(einstAktuell) {
  const wartend = dbMod.warteschlangeNaechsterWartenderEintrag(conn);
  if (wartend) return `Suchbegriff „${wartend.suchbegriff}" (${wartend.sprache}) aus der Warteschlange`;
  if (einstAktuell.automatikBetrieb === false) return 'Leerlauf - Automatikbetrieb aus (nur Warteschlange/manueller Start)';
  if (einstAktuell.quelleStartseiteAktiv === false) return 'Leerlauf - Startseiten-Quelle deaktiviert';
  if (dbMod.istHeutigerSammlerLaufSchonGestartet(conn)) {
    return `Heute bereits gelaufen - naechster automatischer Lauf morgen um ${einstAktuell.sammlerStartUhrzeit} Uhr`;
  }
  return `Startseite, taeglich ab ${einstAktuell.sammlerStartUhrzeit} Uhr (oder jederzeit per "Jetzt sammeln")`;
}

app.get('/api/kopf', (req, res) => {
  const einstAktuell = einstellungenLesen();
  const laufendZeile = dbMod.laufAktuell(conn);
  res.json({
    ...pm2StatusAbfragen(),
    lauf: laufendZeile,
    leerlauf: !laufendZeile && einstAktuell.automatikBetrieb === false,
    automatikBetrieb: einstAktuell.automatikBetrieb !== false,
    naechsteQuelle: naechsteQuelleVorschau(einstAktuell),
    manuellerStartAngefordert: dbMod.istManuellerStartAngefordert(conn),
    sammlerStartUhrzeit: einstAktuell.sammlerStartUhrzeit,
    sammlerZielMemesProTag: einstAktuell.sammlerZielMemesProTag,
    heutigerLaufSchonGestartet: dbMod.istHeutigerSammlerLaufSchonGestartet(conn),
    // Notbremse (2c/2d): Sperrstatus + heutiger Seitenaufruf-Stand, damit ein
    // aktiver Sperrverdacht/ein erreichtes Tageslimit in der Oberflaeche
    // sofort sichtbar ist, nicht nur in "pm2 logs".
    pinterestSperre: dbMod.pinterestSperrStatus(conn),
    seitenaufrufeHeute: dbMod.seitenaufrufeHeute(conn),
    sammlerMaxSeitenaufrufeProTag: einstAktuell.sammlerMaxSeitenaufrufeProTag,
    statistiken: dbMod.kopfstatistiken(conn),
    themenZaehler: dbMod.themenZaehler(conn),
  });
});

app.get('/api/filter-optionen', (req, res) => {
  res.json(dbMod.filterOptionen(conn));
});

// ============================================================
// TEIL 5 - Steuerungsbereich
// ============================================================

// Erst in eine temporaere Datei schreiben, dann atomar umbenennen - ein
// abgebrochener Schreibvorgang darf begriffe.json/einstellungen.json nie
// halb ueberschreiben (beide Dateien werden von index.js/vision.js beim
// naechsten Start gelesen).
function jsonAtomarSchreiben(pfad, daten) {
  const tempPfad = `${pfad}.tmp`;
  fs.writeFileSync(tempPfad, JSON.stringify(daten, null, 2));
  fs.renameSync(tempPfad, pfad);
}

function begriffeLesen() {
  return JSON.parse(fs.readFileSync(BEGRIFFE_PFAD, 'utf8'));
}

// einstellungen.json wird bei Start von index.js/vision.js/web.js EINMALIG
// per require() geladen (Konvention im ganzen Projekt) - eine Aenderung
// wirkt fuer die meisten Werte deshalb erst nach einem pm2 restart (siehe
// _hinweis in der Datei selbst). AUSNAHME (Punkt 2): automatikBetrieb,
// quelleStartseiteAktiv und quelleAehnlichePinsAktiv liest der Sammler bei
// JEDER Entscheidung frisch von der Platte (siehe index.js: liveEinstellungen)
// - wirken also sofort. Die Oberflaeche liest hier ebenfalls immer frisch,
// nicht aus dem gecachten require().
function einstellungenLesen() {
  return JSON.parse(fs.readFileSync(EINSTELLUNGEN_PFAD, 'utf8'));
}

// 5a/5b: Warteschlange
app.post('/api/warteschlange', (req, res) => {
  const { suchbegriff, sprache } = req.body || {};
  if (!suchbegriff || !String(suchbegriff).trim()) return res.status(400).json({ ok: false, fehler: 'Suchbegriff fehlt.' });
  if (!['de', 'en'].includes(sprache)) return res.status(400).json({ ok: false, fehler: 'Sprache muss "de" oder "en" sein.' });
  const id = dbMod.warteschlangeEintragen(conn, { suchbegriff: String(suchbegriff).trim(), sprache });
  res.json({ ok: true, id });
});

app.get('/api/warteschlange', (req, res) => {
  const eintraege = dbMod.warteschlangeAnzeigen(conn).map((e) => ({
    ...e,
    gefunden_bisher: e.status === 'laeuft' && e.lauf_id ? dbMod.pinsAnzahlFuerLauf(conn, e.lauf_id) : null,
  }));
  res.json({ eintraege });
});

app.delete('/api/warteschlange/:id', (req, res) => {
  const entfernt = dbMod.warteschlangeEntfernen(conn, Number(req.params.id));
  if (!entfernt) return res.status(409).json({ ok: false, fehler: 'Eintrag laeuft bereits oder existiert nicht mehr - nur wartende Eintraege lassen sich entfernen.' });
  res.json({ ok: true });
});

// Punkt 4b: Reihenfolge per Pfeil hoch (-1) / runter (+1) aendern.
app.post('/api/warteschlange/:id/verschieben', (req, res) => {
  const richtung = req.body?.richtung === 'runter' ? 1 : -1;
  const verschoben = dbMod.warteschlangeVerschieben(conn, Number(req.params.id), richtung);
  if (!verschoben) return res.status(409).json({ ok: false, fehler: 'Konnte nicht verschoben werden (schon am Rand, laeuft bereits, oder existiert nicht).' });
  res.json({ ok: true });
});

// 5c: gespeicherte Suchbegriffe (begriffe.json) mit Statistik. Jeder
// Begriff-Eintrag kann ein reiner String (Altformat, gilt als aktiv) oder
// ein Objekt {begriff, aktiv} sein - begriffEntpacken() vereinheitlicht das
// (siehe Auftrag: deutsche Begriffe deaktivieren statt loeschen).
app.get('/api/begriffe', (req, res) => {
  const begriffeConfig = begriffeLesen();
  const statistik = dbMod.begriffeStatistiken(conn);
  const themen = [];
  for (const [thema, sprachen] of Object.entries(begriffeConfig)) {
    if (thema.startsWith('_')) continue;
    const eintraege = [];
    for (const [sprache, roheBegriffe] of Object.entries(sprachen)) {
      for (const roh of roheBegriffe) {
        const { begriff, aktiv } = begriffEntpacken(roh);
        eintraege.push({ sprache, begriff, aktiv, ...( statistik[begriff] || { gefunden: 0, angenommen: 0 } ) });
      }
    }
    themen.push({ thema, eintraege });
  }
  res.json({ themen });
});

app.post('/api/begriffe', (req, res) => {
  const { thema, sprache, begriff } = req.body || {};
  if (!thema || !sprache || !begriff) return res.status(400).json({ ok: false, fehler: 'thema, sprache und begriff sind erforderlich.' });
  const begriffeConfig = begriffeLesen();
  if (!begriffeConfig[thema]) begriffeConfig[thema] = {};
  if (!begriffeConfig[thema][sprache]) begriffeConfig[thema][sprache] = [];
  const vorhanden = begriffeConfig[thema][sprache].some((b) => begriffEntpacken(b).begriff === begriff);
  if (!vorhanden) begriffeConfig[thema][sprache].push({ begriff, aktiv: true });
  jsonAtomarSchreiben(BEGRIFFE_PFAD, begriffeConfig);
  res.json({ ok: true });
});

app.delete('/api/begriffe', (req, res) => {
  const { thema, sprache, begriff } = req.body || {};
  const begriffeConfig = begriffeLesen();
  if (begriffeConfig[thema]?.[sprache]) {
    begriffeConfig[thema][sprache] = begriffeConfig[thema][sprache].filter((b) => begriffEntpacken(b).begriff !== begriff);
    if (!begriffeConfig[thema][sprache].length) delete begriffeConfig[thema][sprache];
    if (!Object.keys(begriffeConfig[thema]).length) delete begriffeConfig[thema];
  }
  jsonAtomarSchreiben(BEGRIFFE_PFAD, begriffeConfig);
  res.json({ ok: true });
});

// Aktiv/inaktiv umschalten - deaktivierte Begriffe bleiben in der Datei
// stehen (siehe quellen.js: flacheSucheListe laesst sie nur aus der
// Rotation raus), sind hier jederzeit wieder aktivierbar.
app.post('/api/begriffe/aktiv', (req, res) => {
  const { thema, sprache, begriff, aktiv } = req.body || {};
  const begriffeConfig = begriffeLesen();
  const liste = begriffeConfig[thema]?.[sprache];
  const idx = liste ? liste.findIndex((b) => begriffEntpacken(b).begriff === begriff) : -1;
  if (idx === -1) return res.status(404).json({ ok: false, fehler: 'Begriff nicht gefunden.' });
  liste[idx] = { begriff, aktiv: !!aktiv };
  jsonAtomarSchreiben(BEGRIFFE_PFAD, begriffeConfig);
  res.json({ ok: true });
});

// "Nochmal laufen lassen": stellt einen bestehenden Begriff einfach in die
// Warteschlange - keine eigene Logik noetig.
app.post('/api/begriffe/nochmal', (req, res) => {
  const { sprache, begriff } = req.body || {};
  if (!begriff || !['de', 'en'].includes(sprache)) return res.status(400).json({ ok: false, fehler: 'begriff und gueltige sprache erforderlich.' });
  const id = dbMod.warteschlangeEintragen(conn, { suchbegriff: begriff, sprache });
  res.json({ ok: true, id });
});

// 5d: Sammler/Bilderkennung per pm2 starten/stoppen
const PROZESS_NAMEN = { sammler: 'pinscout', vision: 'pinscout-vision' };
app.post('/api/prozess/:name/:aktion', (req, res) => {
  const pm2Name = PROZESS_NAMEN[req.params.name];
  if (!pm2Name || !['start', 'stop'].includes(req.params.aktion)) return res.status(400).json({ ok: false, fehler: 'Unbekannter Prozess oder Aktion.' });
  try {
    execSync(`pm2 ${req.params.aktion} ${pm2Name}`, { timeout: 15000 });
    res.json({ ok: true, ...pm2StatusAbfragen() });
  } catch (e) {
    res.status(500).json({ ok: false, fehler: e.message });
  }
});

// 5e/Punkt 2: Automatikbetrieb + Quellen-Schalter - alle drei wirken sofort
// ohne Neustart (siehe Kommentar bei einstellungenLesen()).
app.get('/api/einstellungen', (req, res) => {
  const aktuell = einstellungenLesen();
  res.json({
    automatikBetrieb: aktuell.automatikBetrieb !== false,
    quelleStartseiteAktiv: aktuell.quelleStartseiteAktiv !== false,
    quelleAehnlichePinsAktiv: aktuell.quelleAehnlichePinsAktiv !== false,
  });
});

app.post('/api/einstellungen', (req, res) => {
  const aktuell = einstellungenLesen();
  if (typeof req.body.automatikBetrieb === 'boolean') aktuell.automatikBetrieb = req.body.automatikBetrieb;
  if (typeof req.body.quelleStartseiteAktiv === 'boolean') aktuell.quelleStartseiteAktiv = req.body.quelleStartseiteAktiv;
  if (typeof req.body.quelleAehnlichePinsAktiv === 'boolean') aktuell.quelleAehnlichePinsAktiv = req.body.quelleAehnlichePinsAktiv;
  jsonAtomarSchreiben(EINSTELLUNGEN_PFAD, aktuell);
  res.json({ ok: true });
});

// Punkt 3: signalisiert dem laufenden Sammler-Prozess (ueber die DB, kein
// gemeinsamer Speicher zwischen web.js und index.js) den Abbruch-Wunsch.
// index.js prueft das an mehreren Stellen in seinen Schleifen und wirft dort
// sofort ab, statt bis zum natuerlichen Ende weiterzulaufen.
app.post('/api/lauf/abbrechen', (req, res) => {
  dbMod.abbruchAnfordern(conn);
  res.json({ ok: true });
});

// Schritt 1.2: manueller "Jetzt sammeln"-Knopf - setzt nur das DB-Flag, das
// index.js in seiner Leerlauf-Pruefschleife (alle ~30s) abholt und daraufhin
// einen Browser oeffnet und GENAU EINEN Startseiten-Lauf faehrt (Ziel/
// Zeitlimit wie beim Tagesplan). Lehnt ab, wenn schon ein Lauf aktiv ist
// (sonst wuerde der Knopf scheinbar nichts tun, obwohl er etwas fuer SPAETER
// vormerkt - lieber eine klare Fehlermeldung).
app.post('/api/sammler/jetzt-starten', (req, res) => {
  const sperrStatus = dbMod.pinterestSperrStatus(conn);
  if (sperrStatus.gesperrt) {
    return res.status(409).json({ ok: false, fehler: `Pinterest-Zugriff gesperrt bis ${sperrStatus.bis} (${sperrStatus.grund}).` });
  }
  if (dbMod.laufAktuell(conn)) {
    return res.status(409).json({ ok: false, fehler: 'Es laeuft bereits ein Durchlauf.' });
  }
  // Notbremse 2d: "max. 1 Tageslauf pro Tag (+ manuelle Starts zaehlen mit)" -
  // der Knopf darf keinen zweiten Lauf ausloesen, wenn heute (Automatik ODER
  // manuell) schon einer gelaufen ist.
  if (dbMod.istHeutigerSammlerLaufSchonGestartet(conn)) {
    return res.status(409).json({ ok: false, fehler: 'Heute ist bereits ein Startseiten-Lauf gelaufen (Automatik oder manuell) - maximal 1 pro Tag.' });
  }
  dbMod.manuellenStartAnfordern(conn);
  res.json({ ok: true });
});

// Punkt 4c: die letzten 20 abgeschlossenen Laeufe (jeder Quelle).
app.get('/api/laeufe', (req, res) => {
  res.json({ laeufe: dbMod.laeufeAbgeschlossen(conn, 20) });
});

// ============================================================
// Raster
// ============================================================
function tagsSicherParsen(tagsJson) {
  if (!tagsJson) return null;
  try { return JSON.parse(tagsJson); } catch (e) { return null; }
}

function memeFuersFrontendFormen(row) {
  const tags = tagsSicherParsen(row.tags_json);
  return {
    pin_id: row.pin_id,
    punkte: row.punkte,
    punkte_vorlaeufig: !!row.punkte_vorlaeufig,
    herzen: row.herzen,
    thema: tags?.thema ?? null,
    sprache_im_bild: row.sprache_im_bild,
    humor_typ: tags?.humor_typ ?? null,
    wortanzahl_im_bild: row.wortanzahl_im_bild,
    kurzbeschreibung: tags?.kurzbeschreibung ?? null,
    quelle: row.quelle,
    suchbegriff: row.suchbegriff,
    verwendet: !!row.verwendet,
    schon_verwendet: !!row.schon_verwendet,
    stern: !!row.stern,
    gefunden_am: row.gefunden_am,
    bild_url: `/bild/${encodeURIComponent(row.pin_id)}`,
    pinterest_url: pinDetailUrl(row.pin_id),
  };
}

// Gemeinsam fuer /api/memes und /api/memes/anzahl (Durchgeh-Modus, TEIL 5) -
// beide muessen exakt denselben Filter aus denselben Query-Parametern bauen.
function filterAusQuery(q) {
  return {
    // Default AN, wie im Auftrag verlangt - nur bei explizit "0" aus.
    nurUnbenutzt: q.nurUnbenutzt !== '0',
    thema: q.thema || undefined,
    sprache: q.sprache || undefined,
    quelle: q.quelle || undefined,
    suchbegriff: q.suchbegriff || undefined,
    punkteVon: q.punkteVon !== undefined && q.punkteVon !== '' ? Number(q.punkteVon) : undefined,
    punkteBis: q.punkteBis !== undefined && q.punkteBis !== '' ? Number(q.punkteBis) : undefined,
  };
}

app.get('/api/memes', (req, res) => {
  const q = req.query;
  const limit = Math.max(1, Math.min(100, Number(q.limit) || einstellungen.webSeitenGroesse));
  const offset = Math.max(0, Number(q.offset) || 0);
  const filter = filterAusQuery(q);
  const zeilen = dbMod.memesAbfragen(conn, { sort: q.sort, filter, limit, offset });
  res.json({ memes: zeilen.map(memeFuersFrontendFormen), hatMehr: zeilen.length === limit });
});

// TEIL 5 (Durchgeh-Modus): exakte Restzahl fuer denselben Filter, ohne die
// Memes selbst zu laden.
app.get('/api/memes/anzahl', (req, res) => {
  res.json({ anzahl: dbMod.memesAnzahl(conn, { filter: filterAusQuery(req.query) }) });
});

app.get('/bild/:id', (req, res) => {
  const pin = dbMod.pinHolen(conn, req.params.id);
  if (!pin || !pin.dateipfad || !fs.existsSync(pin.dateipfad)) {
    return res.status(404).send('Bild nicht gefunden (Pin unbekannt oder Datei fehlt).');
  }
  res.sendFile(pin.dateipfad);
});

// ============================================================
// Aktionen
// ============================================================
app.post('/api/meme/:id/verwendet', (req, res) => {
  dbMod.memeVerwendetSetzen(conn, req.params.id, !!req.body.wert);
  res.json({ ok: true });
});

app.post('/api/meme/:id/aussortiert', (req, res) => {
  dbMod.memeAussortiertSetzen(conn, req.params.id, !!req.body.wert);
  res.json({ ok: true });
});

app.post('/api/meme/:id/schon-verwendet', (req, res) => {
  dbMod.memeSchonVerwendetSetzen(conn, req.params.id, !!req.body.wert);
  res.json({ ok: true });
});

// Stern: braucht eine echte, eingeloggte Pinterest-Seite (eigener, von
// Sammler/Vision komplett unabhaengiger Playwright-Browser). Schlaegt
// merken()/entfernen() fehl, wird stern NICHT gesetzt (siehe Auftrag).
//
// Schritt 1.2 (Nutzer-Vorgabe): "Auch der Board-Browser in pinscout-web wird
// nach Benutzung geschlossen." Fruehere Version hielt den Browser als
// langlebigen Singleton offen (ein Playwright-Chromium-Prozess dauerhaft im
// Hintergrund, auch wenn der letzte Stern-Klick Stunden zurueckliegt) - jetzt
// wird pro Klick ein frischer Browser geoeffnet und in jedem Fall (auch bei
// Fehler) sofort danach wieder komplett geschlossen. Etwas langsamer bei
// mehreren Klicks hintereinander, aber kein dauerhafter Ressourcenverbrauch.
app.post('/api/meme/:id/stern', async (req, res) => {
  const pinId = req.params.id;
  const wert = !!req.body.wert;
  const sperrStatus = dbMod.pinterestSperrStatus(conn);
  if (sperrStatus.gesperrt) {
    return res.status(409).json({ ok: false, fehler: `Pinterest-Zugriff gesperrt bis ${sperrStatus.bis} (${sperrStatus.grund}).` });
  }
  let browser;
  try {
    // Notbremse (2e): derselbe lock-/tageslimit-/drosselungs-bewusste
    // browserStarten() wie im Sammler (index.js) - der Board-Browser hier
    // ist eine zweite, unabhaengige Stelle, die Pinterest anfragt.
    const geoeffnet = await browserStarten({ conn, einstellungen: einstellungenLesen() });
    browser = geoeffnet.browser;
    if (wert) await merken(geoeffnet.page, pinId, einstellungen);
    else await entfernen(geoeffnet.page, pinId, einstellungen);
    dbMod.memeSternSetzen(conn, pinId, wert);
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof PinterestGesperrtError) {
      const stunden = einstellungenLesen().sperrstundenBeiVerdacht ?? 24;
      dbMod.pinterestSperren(conn, stunden * 60, e.message);
      fehler(`[notbremse] Sperrverdacht beim Stern-Klick (Pin ${pinId}): ${e.message} - Pinterest-Zugriff pausiert jetzt ${stunden} Stunden.`);
      return res.status(409).json({ ok: false, fehler: `Drosselung/Sperre erkannt - Pinterest-Zugriff pausiert jetzt ${stunden} Stunden: ${e.message}` });
    }
    fehler(`Stern fuer Pin ${pinId} fehlgeschlagen: ${e.message}`);
    res.status(500).json({ ok: false, fehler: e.message });
  } finally {
    if (browser) await browser.close();
  }
});

// Schritt 1.4: Sprach-Korrektur-Button in der Durchsicht - setzt
// sprache_im_bild und berechnet die Stufe SOFORT mit derselben Formel wie
// die Endbewertung (stufeFuerHerzen + Abzug fuer weiche Markierungen) neu,
// damit die Durchsicht ohne Warten auf den naechsten Vision-Zyklus die neue
// Stufe zeigt.
app.post('/api/meme/:id/sprache', (req, res) => {
  const pinId = req.params.id;
  const neueSprache = req.body?.sprache;
  if (!['de', 'en'].includes(neueSprache)) {
    return res.status(400).json({ ok: false, fehler: 'sprache muss "de" oder "en" sein.' });
  }
  const pin = dbMod.pinHolen(conn, pinId);
  if (!pin) return res.status(404).json({ ok: false, fehler: 'Pin nicht gefunden.' });
  dbMod.spracheImBildKorrigieren(conn, pinId, neueSprache);
  const rohStufe = stufeFuerHerzen(pin.herzen, neueSprache, rangPunkteConfig);
  const abzug = weicheMarkierungen(pin).length;
  const stufe = Math.max(1, rohStufe - abzug);
  dbMod.endbewertungErgebnisSetzen(conn, pinId, { rang: null, punkte: stufe, punkteVorlaeufig: false });
  res.json({ ok: true, sprache: neueSprache, punkte: stufe });
});

// ============================================================
// Oberflaeche - eine einzige, in sich geschlossene HTML-Datei
// ============================================================
app.get('/', (req, res) => {
  // Nur die Seite selbst - Bilder (Route /bild/:id) sollen weiter normal
  // gecacht werden koennen, das hier betrifft ausschliesslich das HTML.
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const port = einstellungen.webPort || 8090;
// Nur noch auf localhost lauschen - oeffentlicher Zugriff laeuft
// ausschliesslich ueber den Cloudflare-Tunnel (ausgehende Verbindung).
app.listen(port, '127.0.0.1', () => {
  log(`Weboberflaeche laeuft auf 127.0.0.1:${port}`);
});
