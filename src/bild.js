// bild.js - Stufe 5: Bild in Originalgroesse laden, Wahrnehmungs-Fingerabdruck
// (pHash) berechnen, gegen bereits bekannte Bilder auf Duplikate pruefen.
//
// WICHTIG (Speicherplatz-Logik): das Bild wird hier nur INS SPEICHER geladen,
// um den Hash zu berechnen. Auf die Platte geschrieben wird es erst in
// ablage.js, und nur wenn der Pin wirklich status=angenommen bekommt.
//
// Schritt B2: Pinterest liefert manche Bilder als .heic (Apple HEIF/HEVC).
// sharp (und damit sharp-phash) scheitert daran zuverlaessig - NICHT weil
// das Format grundsaetzlich unbekannt waere, sondern weil sharps
// mitgeliefertes, eigenstaendiges libvips/libheif (node_modules/@img/
// sharp-libvips-*, UNABHAENGIG vom System-libheif) ohne HEVC-Decoder-Plugin
// gebaut ist ("No decoding plugin installed for this compression format",
// echt reproduziert). Ein System-weites `apt install libheif-plugin-
// libde265` aendert daran NICHTS, weil sharp dieses System-libheif gar
// nicht benutzt. ffmpeg dagegen ist dynamisch gegen das System-libheif
// gelinkt und kann die Datei (nach der obigen apt-Installation) decodieren -
// wird deshalb hier als Fallback-Konverter benutzt, NICHT als Haupt-Pfad
// (normale JPEG/PNG/WEBP-Bilder bleiben auf dem schnelleren sharp-phash-
// Direktweg).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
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

// Letzter Ausweg fuer Formate, die sharp nicht lesen kann (bisher nur HEIC
// beobachtet, aber bewusst nicht formatspezifisch geschrieben - jedes
// zukuenftige, aehnlich exotische Format landet hier genauso). Schreibt auf
// die Platte (ffmpeg braucht einen seekbaren Dateizugriff, ein Versuch mit
// stdin/stdout-Pipes scheiterte echt getestet an HEICs Kachel-("grid"-)
// Struktur: "grid box with non seekable input").
function perFfmpegKonvertieren(buffer) {
  const zufall = Math.random().toString(36).slice(2);
  const tmpIn = path.join(os.tmpdir(), `pinscout_konv_${zufall}_in`);
  const tmpOut = path.join(os.tmpdir(), `pinscout_konv_${zufall}_out.png`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    const r = spawnSync('ffmpeg', ['-y', '-i', tmpIn, '-frames:v', '1', tmpOut], { timeout: 20000 });
    if (r.status !== 0 || !fs.existsSync(tmpOut)) {
      const stderrEnde = (r.stderr || Buffer.alloc(0)).toString().trim().split('\n').pop();
      throw new Error(`ffmpeg-Konvertierung fehlgeschlagen: ${stderrEnde || 'unbekannter Fehler'}`);
    }
    return fs.readFileSync(tmpOut);
  } finally {
    try { fs.unlinkSync(tmpIn); } catch (_) {}
    try { fs.unlinkSync(tmpOut); } catch (_) {}
  }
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
  let buffer = Buffer.from(await antwort.arrayBuffer());
  let endungErzwingen = null;
  try {
    const hash = await phash(buffer);
    return { buffer, hash, endungErzwingen };
  } catch (e) {
    // NICHT jeden phash-Fehler als Format-Problem behandeln (ein echt
    // kaputter/leerer Download soll weiter normal als Fehler durchgehen,
    // siehe index.js: bleibt auf wird_geladen) - nur das spezifische
    // "libvips kann das nicht dekodieren"-Muster loest die Konvertierung aus.
    if (!/heif|no decoding plugin|unsupported image format|bad seek/i.test(e.message)) throw e;
    buffer = perFfmpegKonvertieren(buffer); // wirft eigenen, klaren Fehler bei erneutem Fehlschlag
    endungErzwingen = '.png';
    const hash = await phash(buffer);
    return { buffer, hash, endungErzwingen };
  }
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
