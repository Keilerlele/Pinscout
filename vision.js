// vision.js - PinScout Schritt 2: Bilderkennung + Endbewertung.
//
// EIGENER, unabhaengiger Prozess - blockiert den Sammler (index.js) nicht.
// Beide greifen auf dieselbe pins.db zu (WAL-Modus + busy_timeout, siehe
// db.js).
//
// Ablauf pro Zyklus:
//   Teil 1: bis zu einstellungen.visionBatchGroesse Pins klassifizieren
//           (status vorgemerkt/vision_fehler, tags_json noch leer),
//           gedrosselt auf einstellungen.visionBilderProStunde.
//   Teil 2: direkt im Anschluss pro Bild - Aussortier-Regeln anwenden.
//   Teil 3+4: JEDEN Zyklus ueber ALLE bereitstehenden lauf_id+sprache_im_
//             bild-Gruppen (nicht nur die gerade bearbeiteten) - so holt
//             eine anfangs zu kleine Gruppe die Bewertung automatisch nach.
//
// Beenden nur ueber "pm2 stop pinscout-vision".

const fs = require('fs');
const path = require('path');
const dbMod = require('./src/db');
const { bildKlassifizieren, sollVerworfenWerden, spracheAkzeptiert, hatGenugText } = require('./src/klassifizierung');
const { spracheAusTextErmitteln } = require('./src/sprache');
const { endbewertungDurchfuehren, ablageDurchfuehren } = require('./src/endbewertung');
const { log, fehler } = require('./src/logger');

const EINSTELLUNGEN_PFAD = path.join(__dirname, 'config', 'einstellungen.json');
// Schritt 5 (2026-11-17, PLAN_MORGEN.md): war vorher "const" - wird jetzt zu
// Beginn jedes Zyklus (siehe einZyklus()) frisch von der Platte neu gelesen,
// damit eine Aenderung ueber die Oberflaeche (Herz-Schwellen, Vorfilter,
// Text-Filter-Schwelle usw.) ohne "pm2 restart pinscout-vision" wirkt - wie
// schon bisher bei automatikBetrieb/quelleAehnlichePinsAktiv in index.js.
let einstellungen = require('./config/einstellungen.json');
const rangPunkteConfig = require('./config/rang_punkte.json');

function liveEinstellungenLesen() {
  try { return JSON.parse(fs.readFileSync(EINSTELLUNGEN_PFAD, 'utf8')); }
  catch (e) { return einstellungen; }
}

// Minimale eigene .env-Unterstuetzung (kein zusaetzliches npm-Paket noetig,
// die Datei ist nur ein paar KEY=VALUE-Zeilen). Bereits gesetzte echte
// Umgebungsvariablen haben Vorrang und werden nicht ueberschrieben.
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

function apiKeyErmitteln() {
  const ausUmgebung = process.env.ANTHROPIC_API_KEY;
  if (ausUmgebung) return ausUmgebung;
  if (einstellungen.anthropicApiKey) return einstellungen.anthropicApiKey;
  throw new Error(
    'Kein Anthropic-API-Schluessel gefunden. Entweder ANTHROPIC_API_KEY in ' +
    `${path.join(__dirname, '.env')} eintragen (Zeile "ANTHROPIC_API_KEY=sk-ant-...") ` +
    'oder ersatzweise "anthropicApiKey" in config/einstellungen.json setzen.'
  );
}

function warte(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Teil 1 + 2 fuer EIN Bild. Wird nur fuer Pins aufgerufen, deren Datei im
// Vorfilter (siehe pinsMitEchterDateiFiltern) bereits als vorhanden+lesbar
// bestaetigt wurde - jeder Aufruf hier macht also garantiert einen echten
// Anthropic-API-Aufruf (Fix 1: die Drosselung danach ist deshalb immer
// gerechtfertigt). ENOENT trotzdem (Race: Datei zwischen Vorfilter und
// diesem Aufruf geloescht) zaehlt NICHT als vision_fehler, sondern landet
// sofort dauerhaft auf ohne_bild - genau wie eine von vornherein fehlende
// Datei, macht aber keinen API-Aufruf, also auch keine Drosselung.
async function einBildVerarbeiten(conn, pin, apiKey, log) {
  try {
    const tags = await bildKlassifizieren(pin.dateipfad, apiKey);
    // Schritt B1: die Sprache bestimmt ab hier NICHT mehr die KI
    // (tags.sprache_im_bild, wie die Bilderkennung es selbst eingeschaetzt
    // hat), sondern eine deterministische Bibliothek anhand des woertlichen
    // Bildtexts (tags.original_text) - siehe src/sprache.js fuer die
    // ausfuehrliche Begruendung (Treffsicherheit, Grenzfaelle). Ueberschreibt
    // das KI-Feld, bevor irgendetwas anderes es liest (Status-Entscheidung,
    // db.visionErgebnisSpeichern).
    const spracheErgebnis = spracheAusTextErmitteln(tags.original_text, einstellungen.sprachMinWoerter);
    tags.sprache_im_bild = spracheErgebnis.sprache;
    // Schritt 1.3: drei harte Aussortier-Stufen (erste zutreffende gewinnt):
    // kein_meme (Teil 2 Grundregeln: kein Meme/zu unsicher/NSFW) -> ohne_text
    // (Auftrag 2026-11-17, Schritt 2: zu wenig "echter" Text, siehe
    // klassifizierung.js: hatGenugText - NICHT geloescht, versteckter Bereich
    // "Ohne Text" unter Erweitert, per Knopf zurueckholbar) -> falsche_sprache
    // (Teil 2 Sprachfilter). Video-Standbild/echte Personen/nicht
    // uebersetzbar sind keine eigenen Status mehr, sondern weiche
    // Markierungen (siehe klassifizierung.js: weicheMarkierungen) - die Pins
    // laufen als 'vorgemerkt' normal weiter, bekommen aber in der
    // Endbewertung einen Stufen-Abzug statt ausgeschlossen zu werden.
    // "unklar" wird NICHT hart ausgeschlossen (siehe spracheAkzeptiert) -
    // der Pin laeuft weiter, bekommt aber vorerst keine automatische Stufe
    // (siehe endbewertung.js) und die sprache_pruefen-Markierung.
    //
    // hatGenugText() behandelt tags.original_text === null/undefined (die
    // KI hat das Feld technisch gar nicht geliefert, ANDERS als ein echtes
    // leeres "") als Fehlschlagen der Texterkennung - laesst in dem Fall
    // durch (true), statt faelschlich auf 'ohne_text' zu setzen. Hier
    // zusaetzlich klar geloggt, wie vom Auftrag verlangt.
    if (tags.original_text == null) {
      log(`[vision] Pin ${pin.pin_id}: Texterkennung hat original_text nicht geliefert - Text-Filter wird fuer diesen Pin uebersprungen (nicht aussortiert).`);
    }
    // Board-Import (2026-12-15, erweitert 2026-12-15 auf Nutzer-Nachfrage):
    // Pins vom eigenen Board (quelle='board') ueberspringen Text- UND
    // Sprachfilter - "die habe ich ja selbst ausgesucht, da soll nichts
    // rausfliegen" (Nutzer-Vorgabe). Nur der kein_meme/NSFW-Grundfilter
    // bleibt unveraendert aktiv (war nicht Teil der Vorgabe).
    let status;
    if (sollVerworfenWerden(tags, einstellungen)) status = 'kein_meme';
    else if (pin.quelle !== 'board' && !hatGenugText(tags.original_text, einstellungen)) status = 'ohne_text';
    else if (pin.quelle !== 'board' && !spracheAkzeptiert(tags.sprache_im_bild, einstellungen)) status = 'falsche_sprache';
    else status = 'vorgemerkt';
    dbMod.visionErgebnisSpeichern(conn, pin.pin_id, tags, status);
    return { ok: true, status, apiAufrufGemacht: true };
  } catch (e) {
    if (e.code === 'ENOENT') {
      log(`[vision] Pin ${pin.pin_id}: Datei verschwunden (${pin.dateipfad}) - dauerhaft ohne_bild.`);
      dbMod.pinOhneBildSetzen(conn, pin.pin_id);
      return { ok: false, apiAufrufGemacht: false };
    }
    log(`[vision] Pin ${pin.pin_id}: ${e.message}`);
    dbMod.visionVersuchFehlgeschlagen(conn, pin.pin_id);
    return { ok: false, apiAufrufGemacht: true };
  }
}

// Fix 2: Pins ohne (mehr) tatsaechlich vorhandene/lesbare Datei sofort und
// dauerhaft aussortieren (kein Retry - die Datei kommt nie zurueck), BEVOR
// sie in die gedrosselte Schleife kommen. pinsFuerVision filtert bereits
// "dateipfad IS NOT NULL" per SQL - ob die Datei WIRKLICH noch auf der
// Platte liegt, kann nur hier (per fs) geprueft werden.
function pinsMitEchterDateiFiltern(conn, batch, log) {
  const vorhanden = [];
  let ohneBildAnzahl = 0;
  for (const pin of batch) {
    try {
      fs.accessSync(pin.dateipfad, fs.constants.R_OK);
      vorhanden.push(pin);
    } catch (e) {
      dbMod.pinOhneBildSetzen(conn, pin.pin_id);
      ohneBildAnzahl++;
    }
  }
  if (ohneBildAnzahl) {
    log(`[vision] ${ohneBildAnzahl} Eintrag/Eintraege ohne auffindbare Datei - direkt auf ohne_bild gesetzt (keine Drosselung verbraucht).`);
  }
  return vorhanden;
}

async function einZyklus(conn, apiKey) {
  einstellungen = liveEinstellungenLesen(); // Schritt 5: frisch vor jedem Zyklus
  const roherBatch = dbMod.pinsFuerVision(conn, einstellungen.visionBatchGroesse);
  const batch = pinsMitEchterDateiFiltern(conn, roherBatch, log);
  if (batch.length) {
    const wartezeitProBild = 3600000 / einstellungen.visionBilderProStunde;
    let ok = 0, kein_meme = 0, ohne_text = 0, fehlgeschlagen = 0;
    for (const pin of batch) {
      const ergebnis = await einBildVerarbeiten(conn, pin, apiKey, log);
      if (!ergebnis.ok) fehlgeschlagen++;
      else if (ergebnis.status === 'kein_meme') kein_meme++;
      else if (ergebnis.status === 'ohne_text') ohne_text++;
      else ok++;
      // Fix 1: nur drosseln, wenn wirklich ein Anthropic-API-Aufruf
      // passiert ist - ein Pre-API-Fehler (Datei verschwunden) verbraucht
      // keine Wartezeit, damit er die Schlange nicht blockiert.
      if (ergebnis.apiAufrufGemacht) await warte(wartezeitProBild);
    }
    log(`[vision] Zyklus: ${batch.length} Bilder verarbeitet (${ok}x behalten, ${kein_meme}x kein_meme, ${ohne_text}x ohne Text aussortiert, ${fehlgeschlagen}x fehlgeschlagen).`);
  }

  const endbewertungErgebnis = endbewertungDurchfuehren(conn, einstellungen, rangPunkteConfig, log);
  const verschoben = ablageDurchfuehren(conn, einstellungen, log);

  return { verarbeitet: batch.length, ...endbewertungErgebnis, verschoben };
}

async function haupt() {
  log('Vision/Endbewertung startet...');
  const apiKey = apiKeyErmitteln();
  const conn = dbMod.oeffneDatenbank(); // Migration inkl. Altbestand-Markierung laeuft hier automatisch mit
  log(`Datenbank geoeffnet: ${dbMod.DB_PFAD}`);

  let fehlerHintereinander = 0;

  while (true) {
    try {
      const ergebnis = await einZyklus(conn, apiKey);
      fehlerHintereinander = 0;
      if (ergebnis.verarbeitet === 0 && ergebnis.verschoben === 0) {
        await warte(einstellungen.visionLeerlaufWartezeitMs); // nichts zu tun - nicht busy-loopen
      }
    } catch (e) {
      fehlerHintereinander++;
      fehler(`Zyklus fehlgeschlagen (${fehlerHintereinander}/${einstellungen.maxFehlerHintereinander} hintereinander): ${e.message}`);
      if (fehlerHintereinander >= einstellungen.maxFehlerHintereinander) {
        fehler(`${einstellungen.maxFehlerHintereinander} Fehler hintereinander - stoppe bewusst. Nach Behebung: pm2 restart pinscout-vision.`);
        conn.close();
        process.exit(1);
      }
      await warte(einstellungen.wartezeitNachFehlerMs);
    }
  }
}

haupt().catch((e) => {
  fehler(`Unerwarteter Absturz: ${e.message}\n${e.stack}`);
  process.exit(1);
});
