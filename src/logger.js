// logger.js - einfache Log-Helfer. Alles geht auf stdout/stderr, damit es
// unter pm2 ganz normal per "pm2 logs pinscout" mitlesbar ist - kein
// eigenes Log-Datei-Handling noetig, das macht pm2 schon.

function log(nachricht) {
  console.log(`[${new Date().toISOString()}] ${nachricht}`);
}

function fehler(nachricht) {
  console.error(`[${new Date().toISOString()}] FEHLER: ${nachricht}`);
}

// Eine Zusammenfassung pro Durchlauf: Quelle, gefunden, vorgemerkt (Schritt-
// A-Vorfilter nach Herzen, sprachfrei - siehe pipeline.js), heruntergeladen
// (nach roh/, siehe ablage.js), doppelt verworfen. "angenommen" gibt es hier
// bewusst NICHT mehr - das echte Annehmen passiert erst in vision.js (Teil
// 4, nach Bilderkennung + Endbewertung). Wie viele Herzen direkt aus der
// Quelle kamen bzw. per Einzelabfrage nachgeladen wurden, steht schon in der
// eigenen [herzen]-Zeile davor; die Vorfilter-Details in der [vorfilter]-
// Zeile davor.
function durchlaufZusammenfassung({ quelle, suchbegriff, gefunden, vorgemerkt, heruntergeladen, doppeltVerworfen, zuWenigHerzen }) {
  log(
    `=== Durchlauf fertig: ${quelle}${suchbegriff ? '/' + suchbegriff : ''} | ` +
    `gefunden: ${gefunden} | ` +
    `zu_wenig_herzen: ${zuWenigHerzen} | vorgemerkt: ${vorgemerkt} | ` +
    `heruntergeladen: ${heruntergeladen} | doppelt verworfen: ${doppeltVerworfen} ===`
  );
}

module.exports = { log, fehler, durchlaufZusammenfassung };
