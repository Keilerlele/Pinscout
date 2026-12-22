// konfig.js - Einstellungen und Suchbegriffe laden/speichern (2026-12-23).
//
// Alles, was der Nutzer ueber die Oberflaeche aendert, liegt in config/lokal/
// (gitignored, nur auf dem Server). Vorher schrieb die Oberflaeche direkt in
// die versionierten Dateien config/einstellungen.json und config/begriffe.json -
// jede Aenderung blockierte damit das automatische GitHub-Pull.
//
// - config/einstellungen.json = Standardwerte aus GitHub,
//   config/lokal/einstellungen.json = NUR die ueber die Oberflaeche geaenderten
//   Schluessel, sie gewinnen. Neue Standardwerte aus GitHub kommen weiter an.
// - config/lokal/begriffe.json = komplette Liste, ersetzt config/begriffe.json,
//   sobald sie existiert (angelegt bei der ersten Aenderung).

const fs = require('fs');
const path = require('path');

const CONFIG = path.join(__dirname, '..', 'config');
const LOKAL = path.join(CONFIG, 'lokal');
const EINST_STANDARD = path.join(CONFIG, 'einstellungen.json');
const EINST_LOKAL = path.join(LOKAL, 'einstellungen.json');
const BEGR_STANDARD = path.join(CONFIG, 'begriffe.json');
const BEGR_LOKAL = path.join(LOKAL, 'begriffe.json');

const lesen = (pfad) => JSON.parse(fs.readFileSync(pfad, 'utf8'));

// Erst temporaer schreiben, dann umbenennen - nie eine halbe Datei.
function atomarSchreiben(pfad, daten) {
  fs.mkdirSync(path.dirname(pfad), { recursive: true });
  const tempPfad = `${pfad}.tmp`;
  fs.writeFileSync(tempPfad, JSON.stringify(daten, null, 2));
  fs.renameSync(tempPfad, pfad);
}

// Wirft bei kaputter Datei: lieber eine klare Fehlermeldung als still mit
// Standardwerten weiterlaufen (und die Nutzer-Werte beim Speichern verlieren).
function einstellungenLaden() {
  const standard = lesen(EINST_STANDARD);
  return fs.existsSync(EINST_LOKAL) ? { ...standard, ...lesen(EINST_LOKAL) } : standard;
}

// neu = komplettes Einstellungs-Objekt; gespeichert wird nur, was sich
// gegenueber dem bisherigen Stand geaendert hat.
function einstellungenSpeichern(neu) {
  const bisher = einstellungenLaden();
  const lokal = fs.existsSync(EINST_LOKAL) ? lesen(EINST_LOKAL) : {};
  for (const [k, v] of Object.entries(neu)) {
    if (JSON.stringify(v) !== JSON.stringify(bisher[k])) lokal[k] = v;
  }
  atomarSchreiben(EINST_LOKAL, lokal);
}

function begriffeLaden() {
  return lesen(fs.existsSync(BEGR_LOKAL) ? BEGR_LOKAL : BEGR_STANDARD);
}
function begriffeSpeichern(daten) {
  atomarSchreiben(BEGR_LOKAL, daten);
}

module.exports = { einstellungenLaden, einstellungenSpeichern, begriffeLaden, begriffeSpeichern };
