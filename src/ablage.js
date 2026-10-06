// ablage.js - zwei getrennte Ablageorte, seit Schritt 2 die Bild-Downloads
// vom endgueltigen Annehmen trennt:
//   roh/          - Sammler laedt hierhin herunter (status bleibt 'vorgemerkt')
//   ausgabe/NNNN/ - Endbewertung (vision.js, Teil 4) verschiebt hierhin, NUR
//                   fuer Pins, die tatsaechlich Punkte bekommen haben.
// Verworfene Bilder (kein_meme, zu_wenig_herzen, etc.) bleiben in roh/ liegen
// und werden NICHT geloescht - der Nutzer raeumt das selbst auf, wenn er die
// Trefferquote gesehen hat.

const fs = require('fs');
const path = require('path');
const db = require('./db');

const ROH_ORDNER = path.join(__dirname, '..', 'roh');
const AUSGABE_ORDNER = path.join(__dirname, '..', 'ausgabe');

function bildEndungRaten(url) {
  // heic/heif/avif erkannt, damit eine NICHT konvertierte Datei (z.B. falls
  // die ffmpeg-Konvertierung in bild.js fehlschlaegt, bevor ueberhaupt bis
  // hierher gespeichert wird - kommt in der Praxis nicht vor, da ein Fehler
  // dort schon vorher wirft) wenigstens mit der ECHTEN Endung landet statt
  // faelschlich als .jpg (Schritt B2 - vorher lautlos falsch benannt).
  const treffer = /\.(jpg|jpeg|png|webp|gif|heic|heif|avif)(\?|$)/i.exec(url || '');
  return treffer ? `.${treffer[1].toLowerCase()}` : '.jpg';
}

// Sammler (Stufe 5): Bild nach roh/ schreiben, flach, keine Ordner-Rotation -
// die kommt erst in Teil 4 (Ablage), wenn feststeht, welche Pins ueberhaupt
// angenommen werden. Gibt den Pfad zurueck, der als dateipfad in der DB
// landet (siehe index.js) - Teil 4 findet die Datei darueber wieder.
// Erst in eine temporaere Datei schreiben, dann atomar umbenennen - ein
// mitten im Schreiben abgebrochener Prozess (z.B. pm2 restart) hinterlaesst
// so nie eine halbfertige Datei unter dem echten Dateinamen. fs.renameSync
// ist innerhalb desselben Dateisystems atomar (roh/ liegt im selben Volume).
// endungErzwingen (Schritt B2): bild.js setzt das auf '.png', wenn der
// Buffer per ffmpeg konvertiert wurde (z.B. urspruenglich .heic) - die
// REALEN Bytes sind dann PNG, die Dateiendung muss das widerspiegeln,
// sonst waere die Datei fuer jeden Betrachter falsch benannt.
function rohSpeichern(buffer, pinId, bildUrl, endungErzwingen) {
  if (!fs.existsSync(ROH_ORDNER)) fs.mkdirSync(ROH_ORDNER, { recursive: true });
  const endung = endungErzwingen || bildEndungRaten(bildUrl);
  const dateiPfad = path.join(ROH_ORDNER, `${pinId}${endung}`);
  const tempPfad = `${dateiPfad}.tmp`;
  fs.writeFileSync(tempPfad, buffer);
  fs.renameSync(tempPfad, dateiPfad);
  return dateiPfad;
}

function ordnerNameAusNummer(nummer) {
  return String(nummer).padStart(4, '0');
}

// Ermittelt den aktuellen Ziel-Ordner (legt ihn bei Bedarf an) unter
// Beruecksichtigung von maxBilderProOrdner - auch nach einem Neustart des
// Programms korrekt, weil die Zaehlung aus der Datenbank kommt statt aus
// einer Variable im Speicher.
function zielOrdnerErmitteln(conn, einstellungen) {
  let nummer = Math.max(1, db.hoechsteOrdnerNummer(conn));
  let ordnerName = ordnerNameAusNummer(nummer);
  let ordnerPfad = path.join(AUSGABE_ORDNER, ordnerName);
  if (!fs.existsSync(ordnerPfad)) fs.mkdirSync(ordnerPfad, { recursive: true });

  const anzahl = db.anzahlDateienImOrdner(conn, ordnerName);
  if (anzahl >= einstellungen.maxBilderProOrdner) {
    nummer += 1;
    ordnerName = ordnerNameAusNummer(nummer);
    ordnerPfad = path.join(AUSGABE_ORDNER, ordnerName);
    fs.mkdirSync(ordnerPfad, { recursive: true });
  }
  return ordnerPfad;
}

// Teil 4 (Endbewertung/vision.js): verschiebt eine BEREITS in roh/
// heruntergeladene Datei (pin.dateipfad zeigt dorthin) in den naechsten
// ausgabe/NNNN/-Ordner - kein erneuter Download. Schreibt zusaetzlich die
// JSON-Metadatei mit dem kompletten, endgueltigen Datensatz (inkl. Tags aus
// tags_json). Gibt den neuen Bild-Pfad zurueck (kommt als dateipfad in die
// DB, siehe db.pinAngenommenSetzen).
function pinInAusgabeVerschieben(conn, pin, einstellungen) {
  if (!pin.dateipfad || !fs.existsSync(pin.dateipfad)) {
    throw new Error(
      `Pin ${pin.pin_id}: keine Datei unter dateipfad (${pin.dateipfad}) gefunden - ` +
      `wurde sie schon verschoben oder liegt roh/ nicht mehr da?`
    );
  }
  const ordnerPfad = zielOrdnerErmitteln(conn, einstellungen);
  const dateiEndung = path.extname(pin.dateipfad) || bildEndungRaten(pin.bild_url);
  const neuerBildPfad = path.join(ordnerPfad, `${pin.pin_id}${dateiEndung}`);
  const jsonPfad = path.join(ordnerPfad, `${pin.pin_id}.json`);

  fs.renameSync(pin.dateipfad, neuerBildPfad);

  const endgueltigerStand = {
    ...pin,
    status: 'angenommen',
    dateipfad: neuerBildPfad,
    entschieden_am: new Date().toISOString(),
    tags: pin.tags_json ? JSON.parse(pin.tags_json) : null,
  };
  fs.writeFileSync(jsonPfad, JSON.stringify(endgueltigerStand, null, 2));

  return neuerBildPfad;
}

// Gegenstueck zu pinInAusgabeVerschieben - fuer die einmalige Rueckwirk-
// Bereinigung in TEIL 2 (Sprachfilter): ein bereits angenommenes Meme mit
// falscher Sprache wandert von ausgabe/NNNN/ zurueck nach roh/, die
// zugehoerige .json-Metadatei wird geloescht (sie beschrieb einen
// "angenommenen" Stand, der nicht mehr gilt). Gibt den neuen Pfad zurueck.
function pinZurueckNachRohVerschieben(pin) {
  if (!pin.dateipfad || !fs.existsSync(pin.dateipfad)) {
    throw new Error(`Pin ${pin.pin_id}: keine Datei unter dateipfad (${pin.dateipfad}) gefunden.`);
  }
  if (!fs.existsSync(ROH_ORDNER)) fs.mkdirSync(ROH_ORDNER, { recursive: true });
  const dateiEndung = path.extname(pin.dateipfad);
  const neuerPfad = path.join(ROH_ORDNER, `${pin.pin_id}${dateiEndung}`);
  fs.renameSync(pin.dateipfad, neuerPfad);
  const jsonPfad = pin.dateipfad.replace(/\.[^./]+$/, '.json');
  if (fs.existsSync(jsonPfad)) fs.unlinkSync(jsonPfad);
  return neuerPfad;
}

module.exports = { rohSpeichern, pinInAusgabeVerschieben, pinZurueckNachRohVerschieben, zielOrdnerErmitteln, ROH_ORDNER, AUSGABE_ORDNER };
