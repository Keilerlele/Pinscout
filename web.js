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
const { browserStarten, geheZuUndPruefen, PinterestGesperrtError } = require('./src/browser');
const { merken, entfernen } = require('./src/board');
const { pinDetailUrl, begriffEntpacken, flacheSucheListe } = require('./src/quellen');
const { log, fehler } = require('./src/logger');

const { stufeFuerHerzen } = require('./src/endbewertung');
const { weicheMarkierungen } = require('./src/klassifizierung');

const konfig = require('./src/konfig'); // config/ + config/lokal/ (2026-12-23)
const einstellungen = konfig.einstellungenLaden();
const rangPunkteConfig = require('./config/rang_punkte.json');

// Punkt 3: feste Mindest-Herzen-Grenzen je erkannter Bildsprache, siehe
// db.js: memesBedingungenBauen/kopfstatistiken + endbewertung.js fuer die
// gleiche Grenze direkt nach der Bilderkennung.
function herzenGrenzen() {
  return { de: einstellungen.mindestHerzenDeutsch, en: einstellungen.mindestHerzenEnglisch };
}


// Minimale eigene .env-Unterstuetzung, identisch zu vision.js (dort
// ausfuehrlich kommentiert) - noetig fuer die Memecutter-Zugangsdaten unten.
function envDateiLaden(pfad) {
  if (!fs.existsSync(pfad)) return;
  for (const zeile of fs.readFileSync(pfad, 'utf8').split('\n')) {
    const getrimmt = zeile.trim();
    if (!getrimmt || getrimmt.startsWith('#')) continue;
    const gleichheitsIndex = getrimmt.indexOf('=');
    if (gleichheitsIndex === -1) continue;
    const schluessel = getrimmt.slice(0, gleichheitsIndex).trim();
    const wert = getrimmt.slice(gleichheitsIndex + 1).trim();
    if (!(schluessel in process.env)) process.env[schluessel] = wert;
  }
}
envDateiLaden(path.join(__dirname, '.env'));

// Schritt 2 (Zuordnen-Dialog): Zugangsdaten fuer den Memecutter-Server
// liegen NUR hier im Backend (.env, gitignored) - die Oberflaeche (public/
// index.html) sieht sie nie, jeder Zugriff laeuft ausschliesslich ueber
// diesen Prozess als Mittelsmann (siehe /api/memecutter/slots,
// /api/meme/:id/zuordnen unten).
const MEMETOOL_URL = process.env.MEMETOOL_URL || 'http://127.0.0.1:8080';
// Schritt B3: optionaler LINK fuer den Zuordnen-Erfolgshinweis ("im
// Memecutter oeffnen"). MEMETOOL_URL (oben) ist nur server-intern
// (127.0.0.1) erreichbar und fuer einen Link im Browser nutzlos - der
// oeffentliche Memecutter-Tunnel ist ein cloudflared QUICK TUNNEL ohne
// feste Adresse (wechselt bei jedem Neustart, siehe memetool CLAUDE.md).
// Deshalb NICHT fest in .env eingetragen, sondern bei jedem Zuordnen frisch
// aus dem mc-tunnel-pm2-Log gelesen (siehe src/memecutterTunnel.js, gleiche
// Methode wie /root/tunnel-urls.sh) - eine Aenderung wirkt sich sofort aus.
// Liefert das keine Adresse (Tunnel down/Log fehlt), zeigt der Hinweis nur
// den Slot-Namen als Text, wie bisher.
const { memecutterTunnelUrlErmitteln } = require('./src/memecutterTunnel');
function memetoolAuthHeader() {
  return 'Basic ' + Buffer.from(`${process.env.MEMETOOL_WEB_USER}:${process.env.MEMETOOL_WEB_PASS}`).toString('base64');
}

const conn = dbMod.oeffneDatenbank();
const app = express();
// Limit 60mb (2026-12-22): "Ausschneiden"/"Eigenes Bild" im Zuordnen-Dialog
// schicken das Bild als data:-URL mit - der Express-Standard (100kb) lehnte
// das mit HTTP 413 ab. Gleiches Limit wie memetool selbst.
app.use(express.json({ limit: '60mb' }));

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
  if (!suchstoffVorhanden(einstAktuell)) return 'Leerlauf - Warteschlange und Suchbegriff-Liste sind beide leer';
  if (dbMod.istHeutigerSammlerLaufSchonGestartet(conn)) {
    return `Heute bereits gelaufen - naechster automatischer Lauf morgen um ${einstAktuell.sammlerStartUhrzeit} Uhr`;
  }
  return `Suchbegriff-Liste, taeglich ab ${einstAktuell.sammlerStartUhrzeit} Uhr (oder jederzeit per "Jetzt suchen")`;
}

// Schritt 3: Warteschlange UND Suchbegriff-Liste beide leer? Dann hat der
// Sammler schlicht keinen Suchstoff - die Oberflaeche zeigt dafuer einen
// Hinweis statt stillschweigend nichts zu tun (Nutzer-Vorgabe).
function suchstoffVorhanden(einstAktuell) {
  if (dbMod.warteschlangeNaechsterWartenderEintrag(conn)) return true;
  const begriffeConfig = begriffeLesen();
  return flacheSucheListe(begriffeConfig).length > 0;
}

app.get('/api/kopf', (req, res) => {
  const einstAktuell = einstellungenLesen();
  const laufendZeile = dbMod.laufAktuell(conn);
  res.json({
    ...pm2StatusAbfragen(),
    lauf: laufendZeile,
    suchstoffVorhanden: suchstoffVorhanden(einstAktuell),
    // Auftrag 2026-11-22 (Punkt 4): eigenes Feld NUR fuer "Suchbegriff-Liste
    // selbst leer" - suchstoffVorhanden oben buendelt das bereits MIT der
    // Warteschlange zusammen (ODER-verknuepft), hier soll aber genau DIESER
    // Einzelfall in der Oberflaeche sichtbar sein, auch wenn die
    // Warteschlange gerade etwas enthaelt.
    suchbegriffListeLeer: flacheSucheListe(begriffeLesen()).length === 0,
    leerlauf: !laufendZeile && einstAktuell.automatikBetrieb === false,
    automatikBetrieb: einstAktuell.automatikBetrieb !== false,
    naechsteQuelle: naechsteQuelleVorschau(einstAktuell),
    manuellerStartAngefordert: dbMod.istManuellerStartAngefordert(conn),
    sammlerStartUhrzeit: einstAktuell.sammlerStartUhrzeit,
    sammlerZielMemesProTag: einstAktuell.sammlerZielMemesProTag,
    zielAngenommenProTag: einstAktuell.zielAngenommenProTag ?? 100,
    heutigerLaufSchonGestartet: dbMod.istHeutigerSammlerLaufSchonGestartet(conn),
    // Notbremse (2c/2d): Sperrstatus + heutiger Seitenaufruf-Stand, damit ein
    // aktiver Sperrverdacht/ein erreichtes Tageslimit in der Oberflaeche
    // sofort sichtbar ist, nicht nur in "pm2 logs".
    pinterestSperre: dbMod.pinterestSperrStatus(conn),
    // Punkt 5 (allgemeine Schleifenwaechter): dauerhafter, DB-gestuetzter
    // Stopp - MUSS in der Oberflaeche sichtbar sein, sonst merkt niemand,
    // dass der Sammler angehalten hat (kein automatischer Neustart-Versuch).
    waechter: dbMod.waechterStatus(conn),
    seitenaufrufeHeute: dbMod.seitenaufrufeHeute(conn),
    boardReserveOffen: dbMod.boardReserveOffen(conn, einstAktuell),
    sammlerMaxSeitenaufrufeProTag: einstAktuell.sammlerMaxSeitenaufrufeProTag,
    statistiken: dbMod.kopfstatistiken(conn, herzenGrenzen()),
    heute: dbMod.heuteStatistiken(conn),
    themenZaehler: dbMod.themenZaehler(conn),
    // Filter "📌 Von dir" im Themen-Dropdown (Auftrag 2026-12-16): Zaehler
    // wird wie themenZaehler oben per Polling aktuell gehalten.
    vonDirOffen: dbMod.vonDirOffenAnzahl(conn, herzenGrenzen()),
    // Aktivitaetsanzeige (2026-12-22): laeuft gerade etwas im Hintergrund?
    boardImport: dbMod.boardImportStatus(conn),
    wirdGeladen: conn.prepare(`SELECT COUNT(*) as n FROM pins WHERE status = 'wird_geladen'`).get().n,
  });
});

// Auftrag 2026-11-22 (Punkt 6): pro Tag + Quelle (Suche/Kette/Aehnliche) -
// fuer den Vergleich "was bringt mehr pro Seitenaufruf" nach ein paar Tagen.
app.get('/api/kettenstatistik', (req, res) => {
  res.json({ tage: dbMod.tagesStatistikProQuelle(conn) });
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
  return konfig.begriffeLaden();
}

// einstellungen.json wird bei Start von index.js/vision.js/web.js EINMALIG
// per require() geladen (Konvention im ganzen Projekt) - eine Aenderung
// wirkt fuer die meisten Werte deshalb erst nach einem pm2 restart (siehe
// _hinweis in der Datei selbst). AUSNAHME (Punkt 2): automatikBetrieb und
// quelleAehnlichePinsAktiv liest der Sammler bei JEDER Entscheidung frisch
// von der Platte (siehe index.js: liveEinstellungen) - wirken also sofort.
// Die Oberflaeche liest hier ebenfalls immer frisch, nicht aus dem
// gecachten require().
function einstellungenLesen() {
  return konfig.einstellungenLaden();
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
  // Schritt 3: zusaetzlich "zuletzt gesucht am"/"Memes beim letzten Mal" -
  // ANDERS als statistik oben (das ist kumuliert ueber alle Laeufe jemals).
  const letzteLaeufe = dbMod.begriffeLetzteLaeufe(conn);
  // Auftrag 2026-11-16: persistenter Fehler-Zustand pro Begriff (siehe
  // db.js: begriffFehlerVermerken/begriffErfolgVermerken) - additiv neben
  // statistik/letzteLaeufe oben, gleiches Spread-Muster.
  const fehlerStatus = dbMod.begriffeFehlerAlle(conn);
  const themen = [];
  for (const [thema, sprachen] of Object.entries(begriffeConfig)) {
    if (thema.startsWith('_')) continue;
    const eintraege = [];
    for (const [sprache, roheBegriffe] of Object.entries(sprachen)) {
      for (const roh of roheBegriffe) {
        const { begriff, aktiv } = begriffEntpacken(roh);
        eintraege.push({
          sprache, begriff, aktiv,
          ...( statistik[begriff] || { gefunden: 0, angenommen: 0 } ),
          ...( letzteLaeufe[begriff] || { zuletztGesuchtAm: null, memesLetztesMal: null } ),
          ...( fehlerStatus[begriff] || { letzterFehlschlagAm: null, grund: null, tageHintereinander: 0 } ),
        });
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
  konfig.begriffeSpeichern(begriffeConfig);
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
  konfig.begriffeSpeichern(begriffeConfig);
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
  konfig.begriffeSpeichern(begriffeConfig);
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

// 5e/Punkt 2: Automatikbetrieb + Quellen-Schalter - beide wirken sofort
// ohne Neustart (siehe Kommentar bei einstellungenLesen()).
app.get('/api/einstellungen', (req, res) => {
  const aktuell = einstellungenLesen();
  res.json({
    automatikBetrieb: aktuell.automatikBetrieb !== false,
    quelleAehnlichePinsAktiv: aktuell.quelleAehnlichePinsAktiv !== false,
    // Auftrag 2026-11-17: Tagesziel (angenommene Pins) + Seitenaufruf-
    // Obergrenze jetzt in der Oberflaeche editierbar, nicht mehr nur per
    // Hand in config/einstellungen.json.
    zielAngenommenProTag: aktuell.zielAngenommenProTag ?? 100,
    sammlerMaxSeitenaufrufeProTag: aktuell.sammlerMaxSeitenaufrufeProTag ?? 300,
    // Auftrag 2026-11-22 (Punkt 5): wieder AN (siehe config/einstellungen.json)
    herzenEinzelabfrageAktiv: aktuell.herzenEinzelabfrageAktiv !== false,
    // Auftrag 2026-11-22 (Kettensuche, Punkte 1/2/4)
    kettensucheAktiv: aktuell.kettensucheAktiv !== false,
    kettenMaxScrollsProSchritt: aktuell.kettenMaxScrollsProSchritt ?? 1,
    kettenMaxSchritteOhneErfolg: aktuell.kettenMaxSchritteOhneErfolg ?? 3,
    kettenMaxSchritte: aktuell.kettenMaxSchritte ?? 15,
    kettenTopNProSchritt: aktuell.kettenTopNProSchritt ?? 25,
    budgetAnteilKette: aktuell.budgetAnteilKette ?? 0.5,
    suchbegriffWiederholungsTageAktiv: aktuell.suchbegriffWiederholungsTageAktiv !== false,
    suchbegriffWiederholungsTage: aktuell.suchbegriffWiederholungsTage ?? 3,
  });
});

app.post('/api/einstellungen', (req, res) => {
  const aktuell = einstellungenLesen();
  if (typeof req.body.automatikBetrieb === 'boolean') aktuell.automatikBetrieb = req.body.automatikBetrieb;
  if (typeof req.body.quelleAehnlichePinsAktiv === 'boolean') aktuell.quelleAehnlichePinsAktiv = req.body.quelleAehnlichePinsAktiv;
  if (typeof req.body.herzenEinzelabfrageAktiv === 'boolean') aktuell.herzenEinzelabfrageAktiv = req.body.herzenEinzelabfrageAktiv;
  if (typeof req.body.kettensucheAktiv === 'boolean') aktuell.kettensucheAktiv = req.body.kettensucheAktiv;
  if (typeof req.body.suchbegriffWiederholungsTageAktiv === 'boolean') aktuell.suchbegriffWiederholungsTageAktiv = req.body.suchbegriffWiederholungsTageAktiv;
  if (Number.isFinite(req.body.zielAngenommenProTag) && req.body.zielAngenommenProTag > 0) aktuell.zielAngenommenProTag = Math.round(req.body.zielAngenommenProTag);
  if (Number.isFinite(req.body.sammlerMaxSeitenaufrufeProTag) && req.body.sammlerMaxSeitenaufrufeProTag > 0) aktuell.sammlerMaxSeitenaufrufeProTag = Math.round(req.body.sammlerMaxSeitenaufrufeProTag);
  if (Number.isFinite(req.body.kettenMaxScrollsProSchritt) && req.body.kettenMaxScrollsProSchritt > 0) aktuell.kettenMaxScrollsProSchritt = Math.round(req.body.kettenMaxScrollsProSchritt);
  if (Number.isFinite(req.body.kettenMaxSchritteOhneErfolg) && req.body.kettenMaxSchritteOhneErfolg > 0) aktuell.kettenMaxSchritteOhneErfolg = Math.round(req.body.kettenMaxSchritteOhneErfolg);
  if (Number.isFinite(req.body.kettenMaxSchritte) && req.body.kettenMaxSchritte > 0) aktuell.kettenMaxSchritte = Math.round(req.body.kettenMaxSchritte);
  if (Number.isFinite(req.body.kettenTopNProSchritt) && req.body.kettenTopNProSchritt > 0) aktuell.kettenTopNProSchritt = Math.round(req.body.kettenTopNProSchritt);
  if (Number.isFinite(req.body.budgetAnteilKette) && req.body.budgetAnteilKette >= 0 && req.body.budgetAnteilKette <= 1) aktuell.budgetAnteilKette = req.body.budgetAnteilKette;
  if (Number.isFinite(req.body.suchbegriffWiederholungsTage) && req.body.suchbegriffWiederholungsTage > 0) aktuell.suchbegriffWiederholungsTage = Math.round(req.body.suchbegriffWiederholungsTage);
  konfig.einstellungenSpeichern(aktuell);
  res.json({ ok: true });
});

// Punkt 5 (allgemeine Schleifenwaechter): explizites Zuruecksetzen - der
// Sammler haelt sonst DAUERHAFT an (kein automatischer Neustart-Versuch,
// Nutzer-Vorgabe). Nur der Zustand wird zurueckgesetzt, nicht die Zaehler
// selbst (die verfallen ohnehin mit dem naechsten Stunden-/Minuten-Eimer).
// Sperre von Hand aufheben (2026-12-23) - nur per Knopf, nie automatisch.
app.post('/api/pinterest/entsperren', (req, res) => {
  const vorher = dbMod.pinterestSperrStatus(conn);
  if (vorher.gesperrt) {
    dbMod.pinterestEntsperrenPerKnopf(conn);
    log(`[notbremse] Pinterest-Sperre per Knopf aufgehoben (Grund war: ${vorher.grund}).`);
  }
  res.json({ ok: true });
});

app.post('/api/waechter/zuruecksetzen', (req, res) => {
  dbMod.waechterZuruecksetzen(conn);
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
// Board-Import per Knopf (2026-12-22): nur eine Anforderung in die DB legen,
// der Sammler-Prozess (index.js: boardImportSchleife) holt sie binnen ~5s ab.
app.post('/api/board-import/jetzt', (req, res) => {
  const st = dbMod.boardImportStatus(conn);
  if (st.angefordert || st.status === 'laeuft') {
    return res.status(409).json({ ok: false, fehler: 'Board-Abholen laeuft bereits.' });
  }
  dbMod.boardImportAnfordern(conn);
  res.json({ ok: true });
});
app.get('/api/board-import/status', (req, res) => {
  res.json(dbMod.boardImportStatus(conn));
});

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
    keine_herzen: !!row.keine_herzen,
    thema: tags?.thema ?? null,
    sprache_im_bild: row.sprache_im_bild,
    sprache_pruefen: !!row.sprache_pruefen,
    // Aufgabe 2 Punkt 2 (2026-10-26): frueher ein stiller Punkte-Abzug
    // (siehe endbewertung.js), jetzt nur noch als Hinweis-Liste fuers
    // Raster - weicheMarkierungen() bleibt dieselbe Funktion/Logik,
    // bestimmt nur nicht mehr die Punktzahl.
    weicheMarkierungen: weicheMarkierungen(row),
    humor_typ: tags?.humor_typ ?? null,
    wortanzahl_im_bild: row.wortanzahl_im_bild,
    kurzbeschreibung: tags?.kurzbeschreibung ?? null,
    quelle: row.quelle,
    // Board-Import (2026-12-15): eigenes Feld statt im Frontend ueberall
    // "quelle === 'board'" zu vergleichen - siehe memeKachelHtml/
    // durchgehenRendern/lightboxRendern in public/index.html.
    vonDir: row.quelle === 'board',
    suchbegriff: row.suchbegriff,
    verwendet: !!row.verwendet,
    schon_verwendet: !!row.schon_verwendet,
    stern: !!row.stern,
    gefunden_am: row.gefunden_am,
    bild_url: `/bild/${encodeURIComponent(row.pin_id)}`,
    pinterest_url: pinDetailUrl(row.pin_id),
  };
}

// Auftrag 2026-11-17 (Schritt 2, Text-Filter): versteckter Bereich "Ohne
// Text" unter Erweitert - gleiches Formungs-Schema wie das normale Raster,
// Bild ueber /bild/:id weiterhin erreichbar (dateipfad ist schon gesetzt).
app.get('/api/ohne-text', (req, res) => {
  res.json({ memes: dbMod.pinsOhneText(conn).map(memeFuersFrontendFormen) });
});

app.post('/api/ohne-text/neu-pruefen', (req, res) => {
  res.json({ ok: true, anzahl: dbMod.ohneTextNeuPruefen(conn) });
});

// Bereich "Duplikate" unter Erweitert (2026-12-22): was als Duplikat
// rausflog und warum (welchem Pin es gleicht), mit "trotzdem zurueckholen".
app.get('/api/doppelt', (req, res) => {
  const roh = dbMod.pinsDoppelt(conn);
  // Aeltere Duplikate haben kein doppelt_von: das Vorbild ueber den
  // Bild-Fingerabdruck (phash) nachtraeglich suchen.
  if (roh.some((r) => !r.doppelt_von && r.phash)) {
    const alle = conn.prepare(`SELECT pin_id, phash FROM pins WHERE phash IS NOT NULL AND status != 'doppelt'`).all();
    const schwelle = einstellungen.phashHammingSchwelle ?? 2;
    const abstand = (a, b) => { let n = 0; for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) n++; return n + Math.abs(a.length - b.length); };
    const holen = conn.prepare(`SELECT pin_id, quelle, bild_url, dateipfad, status, verwendet, schon_verwendet, aussortiert, entschieden_am FROM pins WHERE pin_id = ?`);
    for (const r of roh) {
      if (r.doppelt_von || !r.phash) continue;
      let best = null; let bestD = schwelle + 1;
      for (const k of alle) { const d = abstand(r.phash, k.phash); if (d < bestD) { bestD = d; best = k.pin_id; } }
      const d = best && holen.get(best);
      if (d) Object.assign(r, { d_id: d.pin_id, d_quelle: d.quelle, d_bild_url: d.bild_url, d_dateipfad: d.dateipfad, d_status: d.status,
        d_verwendet: d.verwendet, d_schon_verwendet: d.schon_verwendet, d_aussortiert: d.aussortiert, d_entschieden_am: d.entschieden_am });
    }
  }
  const liste = roh.map((r) => {
    let grund = 'unbekannt (vor dem 22.12. erkannt)';
    if (r.d_id) {
      if (r.d_verwendet === 1 || r.d_schon_verwendet === 1) grund = `schon zugeordnet${r.d_entschieden_am ? ' am ' + r.d_entschieden_am.slice(0, 10) : ''}`;
      else if (r.d_status === 'angenommen' && r.d_aussortiert === 1) grund = 'gleicht einem aussortierten Meme';
      else if (!r.doppelt_von && r.d_status !== 'angenommen') grund = `gleicht einem Pin mit Status "${r.d_status}" (vor dem 22.12. erkannt)`;
      else if (r.d_status === 'angenommen') grund = 'liegt schon in der Durchsicht';
      else if (['vorgemerkt', 'wird_geladen', 'gesammelt'].includes(r.d_status)) grund = 'wird gerade schon verarbeitet';
      else grund = `gleicht einem Pin mit Status "${r.d_status}"`;
    }
    return {
      pin_id: r.pin_id, quelle: r.quelle, suchbegriff: r.suchbegriff, herzen: r.herzen,
      bild_url: r.bild_url, erkannt_am: r.entschieden_am, grund,
      vonDir: r.quelle === 'board',
      vorbild: r.d_id ? { pin_id: r.d_id, bild: r.d_dateipfad ? `/bild/${encodeURIComponent(r.d_id)}` : r.d_bild_url, quelle: r.d_quelle } : null,
    };
  });
  res.json({ memes: liste });
});

app.post('/api/meme/:id/doppelt-zurueckholen', (req, res) => {
  res.json({ ok: dbMod.pinDoppeltZurueckholen(conn, req.params.id) > 0 });
});

app.post('/api/meme/:id/ohne-text-zurueckholen', (req, res) => {
  dbMod.pinOhneTextZurueckholen(conn, req.params.id);
  res.json({ ok: true });
});

// Gemeinsam fuer /api/memes und /api/memes/anzahl (Durchgeh-Modus, TEIL 5) -
// beide muessen exakt denselben Filter aus denselben Query-Parametern bauen.
function filterAusQuery(q) {
  // "📌 Von dir" im Themen-Dropdown (Auftrag 2026-12-16) ist kein echtes
  // Thema, sondern ein Alias fuer quelle='board' - nutzt dafuer den bereits
  // bestehenden, additiven quelle-Filter in memesBedingungenBauen, keine
  // neue SQL-Bedingung noetig. Ueberschreibt eine evtl. zusaetzlich ueber
  // "Mehr Filter" gewaehlte Quelle bewusst (die beiden Dropdowns stehen
  // sonst unabhaengig nebeneinander).
  const vonDir = q.thema === '__vondir__';
  return {
    // Default AN, wie im Auftrag verlangt - nur bei explizit "0" aus.
    nurUnbenutzt: q.nurUnbenutzt !== '0',
    thema: vonDir ? undefined : (q.thema || undefined),
    sprache: q.sprache || undefined,
    quelle: vonDir ? 'board' : (q.quelle || undefined),
    suchbegriff: q.suchbegriff || undefined,
    punkteVon: q.punkteVon !== undefined && q.punkteVon !== '' ? Number(q.punkteVon) : undefined,
    punkteBis: q.punkteBis !== undefined && q.punkteBis !== '' ? Number(q.punkteBis) : undefined,
    spracheProblem: q.spracheProblem === '1',
  };
}

app.get('/api/memes', (req, res) => {
  const q = req.query;
  const limit = Math.max(1, Math.min(100, Number(q.limit) || einstellungen.webSeitenGroesse));
  const offset = Math.max(0, Number(q.offset) || 0);
  const filter = filterAusQuery(q);
  const zeilen = dbMod.memesAbfragen(conn, { sort: q.sort, filter, limit, offset, grenzen: herzenGrenzen() });
  res.json({ memes: zeilen.map(memeFuersFrontendFormen), hatMehr: zeilen.length === limit });
});

// TEIL 5 (Durchgeh-Modus): exakte Restzahl fuer denselben Filter, ohne die
// Memes selbst zu laden.
app.get('/api/memes/anzahl', (req, res) => {
  res.json({ anzahl: dbMod.memesAnzahl(conn, { filter: filterAusQuery(req.query), grenzen: herzenGrenzen() }) });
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
    // Schritt 2 (2026-10-13): browserStarten() navigiert selbst nirgendwo
    // mehr hin (siehe browser.js) - der erste echte Seitenaufruf ist jetzt
    // bewusst die Pin-eigene Detailseite (NICHT die Startseite), gleich
    // doppelt genutzt als Login-Check/App-Version-Quelle UND als die Seite,
    // auf der merken()/entfernen() per page.evaluate(fetch(...)) arbeiten.
    const geoeffnet = await browserStarten();
    browser = geoeffnet.browser;
    await geheZuUndPruefen(geoeffnet.page, pinDetailUrl(pinId), { conn, einstellungen: { ...einstellungenLesen(), zugriffFuer: 'nutzer' } });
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
  // Aufgabe 2 Punkt 2 (2026-10-26): kein Abzug mehr fuer weiche
  // Markierungen (Nutzer-Vorgabe, siehe endbewertung.js) - der Sprach-
  // Button berechnet die Stufe jetzt genauso wie die Endbewertung selbst,
  // nur direkt aus Herzen+Sprache.
  const stufe = stufeFuerHerzen(pin.herzen, neueSprache, rangPunkteConfig);
  dbMod.endbewertungErgebnisSetzen(conn, pinId, { rang: null, punkte: stufe, punkteVorlaeufig: false });
  res.json({ ok: true, sprache: neueSprache, punkte: stufe });
});

// ============================================================
// Schritt 2: "Zuordnen" - Import eines Pins als Meme in den Memecutter
// ============================================================

// Read-only Proxy auf memetool /api/mc/slots - die Oberflaeche braucht die
// Slot-Liste (Thema/base, voll/nicht voll) fuer die Zuordnen-Vorschlaege,
// bekommt aber nie die Memecutter-Zugangsdaten zu Gesicht.
app.get('/api/memecutter/slots', async (req, res) => {
  try {
    const r = await fetch(`${MEMETOOL_URL}/api/mc/slots`, { headers: { authorization: memetoolAuthHeader() } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    res.json(d);
  } catch (e) {
    res.status(502).json({ ok: false, fehler: `Memecutter nicht erreichbar: ${e.message}` });
  }
});

// Importiert den Pin als neues Meme in den gewaehlten (bestehenden ODER
// neuen) Memecutter-Slot - EIN Server-zu-Server-Aufruf an memetools
// atomaren Import-Endpunkt (siehe dort: import-meme, nichts wird halb
// angelegt). Body: { slotId ODER newSlot:{name,base,part}, stufe }.
// Schritt 2.5: markiert den Pin erst NACH einer bestaetigten Server-Antwort
// als verwendet (dbMod.memeVerwendetSetzen) - bei jedem Fehler bleibt der
// Pin unangetastet "unbenutzt" und kann erneut versucht werden. Doppelter
// Import desselben Pins ist zusaetzlich durch memetools eigene
// herkunftUrl-Pruefung abgesichert (doppelter Boden).
// Liest die Bilddatei eines Pins einmal von der Platte und baut daraus eine
// data:-URL - von /api/meme/:id/zuordnen UND der neuen Vorschau-Analyse
// unten gleichermassen genutzt, damit es nur EINE Stelle gibt, die das Bild
// einliest/den Mime-Typ aus der Endung ableitet.
function pinBildAlsDataUrl(pin) {
  const buffer = fs.readFileSync(pin.dateipfad);
  const endung = path.extname(pin.dateipfad).toLowerCase();
  const mime = endung === '.png' ? 'image/png' : endung === '.webp' ? 'image/webp' : 'image/jpeg';
  return { imgDataUrl: `data:${mime};base64,${buffer.toString('base64')}`, mime };
}

// Auftrag 2026-12-16 ("Vorab-Automatik im Zuordnen-Dialog"): Vorschau-Analyse
// OHNE ein Meme anzulegen - der erweiterte Zuordnen-Dialog ruft das sofort
// beim Oeffnen auf, zeigt den erkannten Text zum Bearbeiten an und schickt
// das Ergebnis beim eigentlichen Zuordnen als vorab.analyse mit (spart
// memetools eigene zweite Analyse, siehe memetool CLAUDE.md Feste Regel #60).
// Gleicher Zugangsweg wie der bestehende Import: Server-zu-Server, die
// Memecutter-Zugangsdaten bleiben in .env, der Browser sieht sie nie.
app.post('/api/meme/:id/analyze-vorschau', async (req, res) => {
  const pinId = req.params.id;
  const pin = dbMod.pinHolen(conn, pinId);
  if (!pin) return res.status(404).json({ ok: false, fehler: 'Pin nicht gefunden.' });
  if (!pin.dateipfad || !fs.existsSync(pin.dateipfad)) {
    return res.status(409).json({ ok: false, fehler: 'Keine Bilddatei fuer diesen Pin vorhanden.' });
  }
  let imgDataUrl;
  try {
    ({ imgDataUrl } = pinBildAlsDataUrl(pin));
  } catch (e) {
    return res.status(500).json({ ok: false, fehler: `Bilddatei konnte nicht gelesen werden: ${e.message}` });
  }
  const tags = tagsSicherParsen(pin.tags_json);
  try {
    const r = await fetch(`${MEMETOOL_URL}/api/mc/analyze-vorschau`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: memetoolAuthHeader() },
      body: JSON.stringify({ img: imgDataUrl, theme: tags?.thema || null }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || d.fehler || `HTTP ${r.status}`);
    res.json({ ok: true, analyse: d.analyse, germanText: d.germanText, words: d.words });
  } catch (e) {
    res.status(502).json({ ok: false, fehler: `Vorschau-Analyse fehlgeschlagen: ${e.message}` });
  }
});

// Body zusaetzlich (seit 2026-12-16, additiv): optional vorab:{layout, bild,
// bildOhneText, analyse, text} - wird unveraendert an memetools
// /api/mc/import-meme durchgereicht (dort geprueft/verarbeitet, siehe
// memetool CLAUDE.md Feste Regel #60). Ohne vorab laeuft alles exakt wie
// bisher.
app.post('/api/meme/:id/zuordnen', async (req, res) => {
  const pinId = req.params.id;
  const { slotId, newSlot, stufe, vorab } = req.body || {};
  if (!slotId && !newSlot) return res.status(400).json({ ok: false, fehler: 'slotId oder newSlot fehlt.' });
  const stufeZahl = Math.max(1, Math.min(10, Math.round(Number(stufe) || 5)));

  const pin = dbMod.pinHolen(conn, pinId);
  if (!pin) return res.status(404).json({ ok: false, fehler: 'Pin nicht gefunden.' });
  if (pin.verwendet) return res.status(409).json({ ok: false, fehler: 'Pin ist bereits zugeordnet/verwendet.' });
  if (!pin.dateipfad || !fs.existsSync(pin.dateipfad)) {
    return res.status(409).json({ ok: false, fehler: 'Keine Bilddatei fuer diesen Pin vorhanden.' });
  }

  let imgDataUrl, mime;
  try {
    ({ imgDataUrl, mime } = pinBildAlsDataUrl(pin));
  } catch (e) {
    return res.status(500).json({ ok: false, fehler: `Bilddatei konnte nicht gelesen werden: ${e.message}` });
  }

  const tags = tagsSicherParsen(pin.tags_json);
  try {
    const r = await fetch(`${MEMETOOL_URL}/api/mc/import-meme`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: memetoolAuthHeader() },
      body: JSON.stringify({
        slotId, newSlot, img: imgDataUrl, mime, rating: stufeZahl,
        theme: tags?.thema || null, herkunftUrl: pinDetailUrl(pinId),
        // Punkt 6 (memetool): bis die Hintergrund-Analyse dort fertig ist,
        // nutzt die VOLL-Pruefung diese bereits vorhandene eigene Wortzahl-
        // Schaetzung aus der Bilderkennung, statt faelschlich mit 0 zu rechnen.
        wortanzahlSchaetzung: pin.wortanzahl_im_bild ?? null,
        ...(vorab ? { vorab } : {}),
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || d.fehler || `HTTP ${r.status}`);
    dbMod.memeVerwendetSetzen(conn, pinId, true);
    const tunnelUrl = memecutterTunnelUrlErmitteln();
    const memecutterLink = tunnelUrl ? `${tunnelUrl}/memecutter_40.html?slot=${encodeURIComponent(d.slotId)}` : null;
    res.json({ ok: true, memeId: d.memeId, slotId: d.slotId, slot: d.slot, memecutterLink });
  } catch (e) {
    fehler(`Zuordnen fuer Pin ${pinId} fehlgeschlagen: ${e.message}`);
    res.status(502).json({ ok: false, fehler: `Import in Memecutter fehlgeschlagen: ${e.message}` });
  }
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
