// bild.js - Stufe 5: Bild in Originalgroesse laden, Wahrnehmungs-Fingerabdruck
// (pHash) berechnen, gegen bereits bekannte Bilder auf Duplikate pruefen.
//
// WICHTIG (Speicherplatz-Logik): das Bild wird hier nur INS SPEICHER geladen,
// um den Hash zu berechnen. Auf die Platte geschrieben wird es erst in
// ablage.js, und nur wenn der Pin wirklich status=angenommen bekommt.

const phash = require('sharp-phash');

// sharp-phash liefert einen 64-Zeichen-String aus '0'/'1' (kein Hex) -
// siehe Test beim Bau dieses Moduls. Hamming-Abstand = Anzahl der
// Positionen, an denen sich zwei gleich lange solche Strings unterscheiden.
function hammingAbstand(hashA, hashB) {
  if (!hashA || !hashB || hashA.length !== hashB.length) return Infinity;
  let unterschiede = 0;
  for (let i = 0; i < hashA.length; i++) {
    if (hashA[i] !== hashB[i]) unterschiede++;
  }
  return unterschiede;
}

async function bildHerunterladenUndHashen(bildUrl) {
  const antwort = await fetch(bildUrl);
  if (!antwort.ok) {
    throw new Error(
      `Bild-Download fehlgeschlagen (HTTP ${antwort.status}) bei ${bildUrl}. ` +
      `Falls das haeufiger passiert: Pinterest hat evtl. die Bild-URL geaendert, ` +
      `dann muss images.orig.url in mitschnitt.js neu geprueft werden.`
    );
  }
  const buffer = Buffer.from(await antwort.arrayBuffer());
  const hash = await phash(buffer);
  return { buffer, hash };
}

// Vergleicht einen neuen Hash gegen alle bekannten. Gibt die pin_id des
// ersten Treffers innerhalb der Schwelle zurueck, sonst null.
function findeDuplikat(neuerHash, bekanntePhashes, schwelle) {
  for (const { pin_id, phash: bekannterHash } of bekanntePhashes) {
    if (hammingAbstand(neuerHash, bekannterHash) <= schwelle) return pin_id;
  }
  return null;
}

module.exports = { bildHerunterladenUndHashen, hammingAbstand, findeDuplikat };
