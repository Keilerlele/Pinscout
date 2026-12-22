// endbewertung.js - Schritt 1.4: Teil 3 (absolute Bewertung nach Herzen-
// Schwellen je erkannter Bildsprache) und Teil 4 (Verschieben nach ausgabe/,
// sortiert nach Punkten absteigend). Ersetzt die alte rang-/gruppenbasierte
// Punktevergabe komplett (echt gemessen, Grund fuer den Umbau: Gruppen nach
// suchbegriff+sprache_im_bild waren fast immer zu klein fuer eine sinnvolle
// Prozent-Rangfolge - die groesste Gruppe hatte 17 Mitglieder, alle 107
// angenommenen Memes bekamen deshalb pauschal den Baseline-Punktwert). Jeder
// Pin wird jetzt direkt und sofort anhand seiner EIGENEN Herzzahl+Sprache
// bewertet, kein Warten auf Gruppengroesse mehr noetig - punkteFuerRang()/
// betroffeneGruppenErmitteln() sind damit entfallen (siehe Git-Historie,
// falls das Rang-Modell je zurueckgebraucht wird).

const db = require('./db');
// weicheMarkierungen() wird hier bewusst NICHT mehr importiert/aufgerufen -
// Aufgabe 2 Punkt 2 (2026-10-26, Nutzer-Vorgabe): der Punkte-Abzug dafuer
// ist deaktiviert, die Funktion selbst bleibt unangetastet in
// klassifizierung.js stehen (auch weiterhin dort exportiert) und wird vom
// Sprach-Button in web.js nicht mehr fuer einen Abzug genutzt (public/
// index.html zeigt echte_personen/witz_uebersetzbar/videobild stattdessen
// direkt als Hinweis-Badges an, ohne Umweg ueber diese Funktion).
const { pinInAusgabeVerschieben } = require('./ablage');
const { echteWortanzahl } = require('./klassifizierung');

// Stufe 5-10: aus rang_punkte.json, absteigend nach minHerzen sortiert -
// erste Zeile, deren Schwelle erreicht wird, gewinnt. Stufe 1-4: gleichmaessig
// gestaffelt UNTER der niedrigsten Schwelle (Nutzer-Vorgabe) - z.B. Deutsch
// 250 Herzen / 4 = 62,5er-Baender, 0-62->1, 63-125->2, usw., 1 ist der Boden
// (auch fuer 0 Herzen). sprache 'keine' oder jede unerwartete Sprache faellt
// auf 'de' zurueck (gleiche Konvention wie vorher pipeline.js:
// punkteBerechnen - "alles was nicht explizit 'en' ist, gilt als deutsch").
function stufeFuerHerzen(herzen, sprache, rangPunkteConfig) {
  // Aufgabe 2 Punkt 2 (2026-10-26): 'unklar' faellt auf die englische
  // (strengere) Tabelle, NICHT mehr auf die deutsche - gleiche Konvention
  // wie mindestHerzenFuerSprache() unten. Vorher landete 'unklar' hier in
  // der de-Tabelle (nur sprache==='en' wurde geprueft), WAEHREND endbewer-
  // tungDurchfuehren() fuer 'unklar' diese Funktion ohnehin nie aufrief,
  // sondern hart Stufe 1 vergab (siehe dort) - beide Stellen mussten
  // zusammen korrigiert werden, siehe Commit-Nachricht.
  const tabelle = (sprache === 'en' || sprache === 'unklar') ? rangPunkteConfig.sprachen.en : rangPunkteConfig.sprachen.de;
  for (const zeile of tabelle) {
    if (herzen >= zeile.minHerzen) return zeile.stufe;
  }
  const niedrigsteSchwelle = tabelle[tabelle.length - 1].minHerzen;
  const bandbreite = niedrigsteSchwelle / 4;
  return Math.min(4, Math.max(1, Math.ceil(herzen / bandbreite) || 1));
}

// Punkt 3 (2026-10-13): feste Mindest-Herzen-Grenze je erkannter
// Bildsprache, IMMER aktiv. 'unklar' faellt auf die englische (hoehere)
// Grenze - Nutzer-Vorgabe, da ohne gesicherte Sprache das strengere Kriterium
// gilt. Alles andere (inkl. 'de'/'keine'/unerwartete Werte) auf die deutsche
// Grenze, gleiche Rueckfall-Konvention wie stufeFuerHerzen().
//
// Ausnahme (Auftrag 2026-11-17, Schritt 2): 'unklar' heisst "franc konnte
// die Sprache nicht sicher bestimmen" - das kann an echtem Sprach-
// Ratemangel liegen (kurzer/gemischter Text), nicht an fehlendem Text. Hat
// der Fund den Text-Filter (hatGenugWortanzahl, siehe klassifizierung.js:
// echteWortanzahl, bereits VOR diesem Aufruf per status='ohne_text'
// ausgefiltert fuer echte Textarmut) trotzdem mit genug echten Woertern
// bestanden, gilt die niedrigere deutsche Grenze statt der strengeren
// englischen - 'unklar' ist dann ein reines Sprach-Rateproblem, kein
// Text-Mangel. Echtes 'en' bleibt UNVERAENDERT bei der englischen Grenze.
function mindestHerzenFuerSprache(sprache, hatGenugWortanzahl, einstellungen) {
  if (sprache === 'unklar' && hatGenugWortanzahl) return einstellungen.mindestHerzenDeutsch;
  return (sprache === 'en' || sprache === 'unklar') ? einstellungen.mindestHerzenEnglisch : einstellungen.mindestHerzenDeutsch;
}

// Teil 3: jeder frische Kandidat (status='vorgemerkt', tags_json gesetzt,
// punkte_vorlaeufig=1 - noch nicht final bewertet) bekommt direkt seine
// Stufe. Schritt 1.3: zusaetzlich ein Abzug von 1 Stufe pro zutreffender
// weicher Markierung (echte_personen/nicht_uebersetzbar/videobild, siehe
// klassifizierung.js), nach unten hin bei Stufe 1 begrenzt - "nur markieren
// und weiter hinten einsortieren", nie unter die unterste Stufe.
function endbewertungDurchfuehren(conn, einstellungen, rangPunkteConfig, log) {
  const kandidaten = db.pinsZurEndbewertung(conn);
  if (!kandidaten.length) return { bewertet: 0, herzenAbgelehnt: 0 };

  let bewertet = 0;
  let herzenAbgelehnt = 0;
  for (const pin of kandidaten) {
    // Punkt 3: feste, sprachbasierte Mindest-Herzen-Grenze - IMMER aktiv
    // (ersetzt den alten, nur per herzenVorfilterAktiv zuschaltbaren
    // Re-Check). Erst JETZT (nach der Bilderkennung) ist die Bildsprache
    // bekannt, der grobe sprachfreie Vorfilter in pipeline.js nutzt deshalb
    // nur die niedrigere der beiden Grenzen.
    //
    // Schritt 2 (2026-11-17): fuer die 'unklar'-Ausnahme oben wird die echte
    // Wortanzahl aus tags_json gebraucht - Pins, die hier ankommen, haben
    // den Text-Filter in vision.js schon bestanden (sonst waeren sie bereits
    // status='ohne_text'), diese Pruefung ist also nur noch fuer die
    // Schwellenwahl selbst da, nicht mehr fuer Aussortieren.
    let hatGenugWortanzahl = true;
    try {
      const tags = JSON.parse(pin.tags_json);
      hatGenugWortanzahl = echteWortanzahl(tags.original_text || '') >= (einstellungen.mindestWoerterText ?? 2);
    } catch (e) { /* kaputtes tags_json - Ausnahme greift sicherheitshalber nicht, normale (strengere) Grenze */ }
    // Auftrag 2026-11-17 (Schritt 4): keine_herzen-Pins haben herzen=null -
    // "null < Schwelle" waere in JS sonst IMMER wahr (null wird zu 0), der
    // Pin wuerde faelschlich abgelehnt. Ueberspringt die Herzen-Schwelle
    // hier komplett, GENAUSO wie schon in pipeline.js: vorfilterAnwenden.
    //
    // Board-Import (2026-12-15): Pins vom eigenen Board (quelle='board')
    // ueberspringen diese Schwelle IMMER, unabhaengig von ihrer Herzzahl -
    // "KEIN Herz-Filter" (Nutzer-Vorgabe, siehe pipeline.js:vorfilterAnwenden
    // fuer denselben Gedanken vor der Bilderkennung). stufeFuerHerzen()
    // direkt darunter berechnet die Stufe trotzdem ganz normal aus der
    // tatsaechlichen Herzzahl (bzw. faellt auf Stufe 1, wenn keine bekannt
    // ist) - nur die Ablehnung selbst entfaellt.
    if (!pin.keine_herzen && pin.quelle !== 'board' && pin.herzen < mindestHerzenFuerSprache(pin.sprache_im_bild, hatGenugWortanzahl, einstellungen)) {
      db.statusSetzen(conn, pin.pin_id, 'zu_wenig_herzen');
      herzenAbgelehnt++;
      continue;
    }
    // Aufgabe 2 Punkt 2 (2026-10-26, echter Fehlerbericht: Hamster-Pin mit
    // 2310 Herzen/"unklar" zeigte Stufe 1 statt 6): die alte Sonderregel
    // unten gab "unklar" IMMER hart Stufe 1, unabhaengig von der Herzzahl -
    // das war nie "pruefen vor automatischer Stufe" (wie der Kommentar
    // sagte), sondern schlicht falsch, sobald "unklar" trotzdem genug
    // Herzen hatte. Jetzt: ganz normal ueber stufeFuerHerzen (die "unklar"
    // jetzt selbst auf die englische Tabelle legt, siehe oben) - der
    // Sprach-Button in web.js bleibt trotzdem sinnvoll, weil er bei
    // tatsaechlich 'de' die (niedrigere) deutsche Tabelle nachtraegt.
    //
    // Abzug fuer weiche Markierungen (echte_personen/nicht_uebersetzbar/
    // videobild) ABSICHTLICH DEAKTIVIERT (Nutzer-Vorgabe 2026-10-26): sollen
    // nur noch als Hinweis in der Oberflaeche erscheinen (siehe
    // public/index.html), nicht mehr die Punktzahl senken. Die Funktion
    // bleibt bewusst im Code/Import stehen (fuer die Hinweis-Anzeige UND
    // falls die Abzugslogik spaeter wieder gebraucht wird), wird hier nur
    // nicht mehr auf "stufe" angewendet.
    const stufe = stufeFuerHerzen(pin.herzen, pin.sprache_im_bild, rangPunkteConfig);
    db.endbewertungErgebnisSetzen(conn, pin.pin_id, { rang: null, punkte: stufe, punkteVorlaeufig: false });
    bewertet++;
  }

  if (bewertet) log(`[endbewertung] ${bewertet} Pin(s) direkt nach Herzen+Sprache bewertet (Stufe 1-10, inkl. Abzug fuer weiche Markierungen).`);
  if (herzenAbgelehnt) log(`[endbewertung] ${herzenAbgelehnt} Pin(s) unter der sprachbasierten Mindest-Herzen-Grenze (de/unklar-mit-genug-Text ${einstellungen.mindestHerzenDeutsch} / en+unklar-ohne-genug-Text ${einstellungen.mindestHerzenEnglisch}) auf zu_wenig_herzen zurueckgestuft.`);
  return { bewertet, herzenAbgelehnt };
}

// Teil 4: alle Pins mit vergebenen Punkten (aus diesem oder einem frueheren
// Zyklus, siehe db.pinsZurAblage), sortiert nach Punkten absteigend, aus
// roh/ nach ausgabe/ verschieben.
function ablageDurchfuehren(conn, einstellungen, log) {
  const zurAblage = db.pinsZurAblage(conn);
  let verschoben = 0;
  for (const pin of zurAblage) {
    try {
      const neuerPfad = pinInAusgabeVerschieben(conn, pin, einstellungen);
      db.pinAngenommenSetzen(conn, pin.pin_id, neuerPfad);
      verschoben++;
    } catch (e) {
      log(`[ablage] Pin ${pin.pin_id}: ${e.message}`);
    }
  }
  if (verschoben) log(`[ablage] ${verschoben} Pin(s) nach ausgabe/ verschoben.`);
  return verschoben;
}

module.exports = { endbewertungDurchfuehren, ablageDurchfuehren, stufeFuerHerzen, mindestHerzenFuerSprache };
