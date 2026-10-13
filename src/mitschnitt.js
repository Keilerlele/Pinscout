// mitschnitt.js - DER gemeinsame Mechanismus fuer alle drei Quellen (Suche,
// Startseite, Aehnliche Pins): eine Seite oeffnen, langsam scrollen, dabei
// die API-Antworten mitschneiden und daraus Pin-Objekte herausziehen.
//
// Fuer die Suche ist das Antwortformat exakt nachgemessen (siehe Auftrag).
// Fuer Startseite/Aehnliche Pins ist es das nicht - deshalb erkennt
// pinsAusAntwortZiehen() Pin-Objekte generisch an "hat id + images", statt
// eine bestimmte Resource-Struktur vorauszusetzen. Kommt bei einer Quelle
// nichts heraus, taucht das als Warnung in "pm2 logs" auf (siehe quellen.js).

const { geheZuUndPruefen, scrollSchrittZaehlen } = require('./browser');

function zufaelligeWartezeit(minMs, maxMs) {
  return minMs + Math.random() * (maxMs - minMs);
}

function warte(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Sucht rekursiv nach Pin-Objekten in einer beliebigen JSON-Struktur.
// Ein Objekt zaehlt als Pin, wenn es "id" (String/Nummer) UND "images"
// (Objekt mit mind. einer Bild-Variante) hat - das ist die Pinterest-interne
// Form, egal aus welcher Resource sie kommt.
function pinsAusJsonZiehen(knoten, gefunden = [], tiefe = 0) {
  if (!knoten || typeof knoten !== 'object' || tiefe > 6) return gefunden;
  if (Array.isArray(knoten)) {
    for (const eintrag of knoten) pinsAusJsonZiehen(eintrag, gefunden, tiefe + 1);
    return gefunden;
  }
  const siehtAusWiePin = (knoten.id != null) && knoten.images && typeof knoten.images === 'object';
  if (siehtAusWiePin) {
    gefunden.push(knoten);
    // Ein Pin-Objekt kann selbst verschachtelte Pins enthalten (z.B.
    // "carousel_data") - trotzdem weiter absteigen, kostet nichts.
  }
  for (const wert of Object.values(knoten)) {
    if (wert && typeof wert === 'object') pinsAusJsonZiehen(wert, gefunden, tiefe + 1);
  }
  return gefunden;
}

// Wandelt ein rohes Pinterest-Pin-Objekt in unser DB-Zeilenformat um.
// Fehlt images.orig, wird der Pin verworfen (kein Bild = fuer uns nutzlos).
function pinNormalisieren(rohPin, quelle, suchbegriff, spracheBegriff, laufId) {
  const orig = rohPin.images && (rohPin.images.orig || rohPin.images.original);
  if (!orig || !orig.url) return null;
  // saves/repins: ein echter Mitschnitt zeigte, dass die Suche
  // aggregated_pin_data.aggregated_stats gar nicht mehr mitliefert (nur noch
  // {node_id, has_xy_tags}) - Spalten bleiben im Schema, aber null statt 0,
  // wenn das Feld fehlt (0 waere ein falscher Messwert, keine leere Angabe).
  const saves = rohPin.aggregated_pin_data?.aggregated_stats?.saves ?? null;
  const repins = rohPin.repin_count ?? null;
  // Herz-Zahl direkt mitnehmen, wenn sie schon im Suchergebnis steckt (war
  // laut urspruenglicher Messung nicht der Fall, ist es inzwischen aber oft -
  // spart die teure, gedrosselte Einzelabfrage in pipeline.js komplett).
  const herzen = (rohPin.reaction_counts && typeof rohPin.reaction_counts['1'] === 'number')
    ? rohPin.reaction_counts['1']
    : null;
  return {
    pin_id: String(rohPin.id),
    quelle,
    suchbegriff: suchbegriff ?? null,
    sprache_begriff: spracheBegriff ?? null,
    bild_url: orig.url,
    breite: orig.width ?? null,
    hoehe: orig.height ?? null,
    saves,
    repins,
    herzen,
    beschreibung: rohPin.description || rohPin.grid_title || null,
    lauf_id: laufId,
    // Echt getestet: rohPin.is_video ist NICHT zuverlaessig (war "false" bei
    // einem Pin mit echtem videos.video_list.V_HLSV4-Stream). Das videos-
    // Objekt selbst (nur bei echten Videos vorhanden) ist das verlaessliche
    // Signal - siehe Auftrag TEIL 1.
    ist_video: rohPin.videos ? 1 : 0,
    // Schritt 1.3: Werbung/Promoted hart raus. rohPin.is_promoted ist das
    // direkte, von Pinterest selbst gesetzte Feld (echte Mitschnitte in
    // debug_rohpin_beispiel.json/debug_videopin.json gegengeprueft - beide
    // Beispiele dort sind is_promoted:false, aber das Feld ist eindeutig
    // benannt und wird von Pinterest fuer alle Anzeigen-Pins gesetzt).
    ist_promoted: rohPin.is_promoted ? 1 : 0,
  };
}

// Oeffnet eine URL, scrollt langsam und schneidet dabei alle
// "/resource/.../get/"-Antworten mit. Ruft pro neu gefundenem Pin sofort
// speichernFn(pin) auf (statt am Ende zu sammeln), damit bei einem Abbruch
// mitten im Scrollen nichts verloren geht.
//
// Gibt zurueck, wie viele NEUE Pins tatsaechlich gespeichert wurden
// (speichernFn liefert true/false zurueck, siehe db.pinEinfuegenFallsNeu).
// pruefeAbbruchFn (Punkt 3, optional): wird bei jedem Scroll-Schritt
// aufgerufen und wirft, wenn der Nutzer "Aktuellen Lauf abbrechen" gedrueckt
// hat - das unterbricht die Schleife SOFORT (naechster Scroll-Schritt kommt
// nie), statt bis zum Ziel/Timeout weiterzulaufen. Bereits gespeicherte Pins
// bleiben unangetastet (speichernFn hat sie schon in die DB geschrieben).
// maxScrolls (Schritt 4, optional): begrenzt die Scroll-Schritte auf diesem
// EINEN Aufruf, unabhaengig von ziel/maxScrollVersucheOhneNeuePins - fuer
// den taeglichen Lauf ueber mehrere Suchbegriffe (siehe index.js:
// taeglichenLaufDurchfuehren), damit ein einzelner Begriff nicht das ganze
// Zeitbudget/Tagesziel fuer sich allein verbraucht, bevor der naechste
// Begriff ueberhaupt an die Reihe kommt.
async function seiteMitschneiden({ page, url, quelle, suchbegriff, spracheBegriff, laufId, ziel, einstellungen, speichernFn, log, pruefeAbbruchFn, conn, maxScrolls }) {
  const gesehenePinIds = new Set();
  let neuGespeichert = 0;

  const antwortHandler = async (response) => {
    try {
      const antwortUrl = response.url();
      if (!antwortUrl.includes('/resource/') || !antwortUrl.includes('/get/')) return;
      const contentType = response.headers()['content-type'] || '';
      if (!contentType.includes('json')) return;
      const json = await response.json().catch(() => null);
      if (!json) return;
      const rohPins = pinsAusJsonZiehen(json);
      for (const rohPin of rohPins) {
        if (gesehenePinIds.has(String(rohPin.id))) continue;
        gesehenePinIds.add(String(rohPin.id));
        const pin = pinNormalisieren(rohPin, quelle, suchbegriff, spracheBegriff, laufId);
        if (!pin) continue;
        const warNeu = speichernFn(pin);
        if (warNeu) neuGespeichert++;
      }
    } catch (e) {
      log(`[mitschnitt] Warnung: Antwort konnte nicht ausgewertet werden (${e.message})`);
    }
  };

  page.on('response', antwortHandler);
  try {
    // Notbremse (2b-2d, siehe browser.js): zentrale Stelle fuer Sperr-/
    // Tageslimit-Pruefung + Mindestabstand + Drosselungs-Erkennung nach dem
    // Laden - ersetzt den vorherigen rohen page.goto() hier.
    await geheZuUndPruefen(page, url, { conn, einstellungen, timeout: 30000 });

    let versucheOhneNeue = 0;
    let letzterStand = 0;
    let scrollSchritte = 0;
    while (
      neuGespeichert < ziel
      && versucheOhneNeue < einstellungen.maxScrollVersucheOhneNeuePins
      && (maxScrolls == null || scrollSchritte < maxScrolls)
    ) {
      pruefeAbbruchFn?.();
      scrollSchritte++;
      scrollSchrittZaehlen(conn, einstellungen);
      await page.mouse.wheel(0, 1800 + Math.random() * 800);
      const pause = zufaelligeWartezeit(einstellungen.scrollPauseMinMs, einstellungen.scrollPauseMaxMs);
      await warte(pause);

      if (neuGespeichert === letzterStand) {
        versucheOhneNeue++;
      } else {
        versucheOhneNeue = 0;
        letzterStand = neuGespeichert;
      }
    }
  } finally {
    page.off('response', antwortHandler);
  }

  return neuGespeichert;
}

module.exports = { seiteMitschneiden, pinsAusJsonZiehen, pinNormalisieren, warte, zufaelligeWartezeit };
