// quellen.js - definiert die Endlos-Rotation durch alle Suchbegriffe +
// Startseite, sowie die URL-Bauer fuer alle drei Quellen. "Aehnliche Pins"
// ist bewusst NICHT Teil der Rotation - die wird direkt aus index.js heraus
// ausgeloest, sobald ein Pin zu den obersten aehnlichePinsAnteil-Prozent
// seines Laufs gehoert (siehe pipeline.js: Schritt A vergibt keine Punkte
// mehr, das Ranking ist rein herzenbasiert und laufrelativ).

// Erwartet eine FLACHE Struktur {thema: {sprache: [begriffe]}} ohne weitere
// Schluessel auf oberster Ebene - ein zusaetzlicher String-Schluessel (z.B.
// ein "_hinweis"-Kommentarfeld) wuerde hier sonst als Thema durchgehen und
// dessen einzelne Zeichen als Sprachen/Suchbegriffe interpretiert werden.
// Deshalb: Schluessel mit fuehrendem "_" werden uebersprungen.
//
// Jeder Begriff-Eintrag ist entweder ein reiner String (Altformat, gilt
// automatisch als aktiv) oder ein Objekt {begriff, aktiv} (siehe Auftrag
// "Suchbegriff deaktivieren, nicht loeschen") - aktiv:false wird hier
// komplett aus der Rotation entfernt, bleibt aber in der Datei stehen und
// ist ueber die Oberflaeche wieder aktivierbar.
function begriffEntpacken(eintrag) {
  if (typeof eintrag === 'string') return { begriff: eintrag, aktiv: true };
  return { begriff: eintrag.begriff, aktiv: eintrag.aktiv !== false };
}

function flacheSucheListe(begriffeConfig) {
  const liste = [];
  for (const [thema, sprachen] of Object.entries(begriffeConfig)) {
    if (thema.startsWith('_')) continue;
    for (const [sprache, begriffe] of Object.entries(sprachen)) {
      for (const roh of begriffe) {
        const { begriff, aktiv } = begriffEntpacken(roh);
        if (!aktiv) continue;
        liste.push({ typ: 'suche', thema, sprache, begriff });
      }
    }
  }
  return liste;
}

// Endlos-Generator: einmal alle Suchbegriffe, dann die Startseite, dann von
// vorn. So bleibt die Reihenfolge stabil und nachvollziehbar in den Logs.
// GEAENDERT (Punkt 2): ob die Startseite mitgenommen wird, entscheidet
// index.js jetzt PRO Durchlauf anhand des LIVE von der Platte gelesenen
// Schalters (quelleStartseiteAktiv) - hier immer yielden, der Aufrufer
// ueberspringt es bei Bedarf selbst (siehe index.js: haupt()). Das macht den
// Schalter wirksam ohne Neustart, ohne den Generator selbst neu erzeugen zu
// muessen.
//
// NUTZER-VORGABE (Schritt 1.1): eine LEERE Suchbegriffsliste ist KEIN
// Fehler mehr - die Rotation ueberspringt Suchbegriffe dann einfach und
// liefert nur noch die Startseite. Frueher warf das hier einen Fehler, der
// den gesamten Sammler-Prozess in eine Crash-Schleife schickte: pm2 startete
// ihn sofort neu, der naechste Versuch crashte am selben leeren Array genauso
// schnell wieder (gemessen: ~1x/Sekunde, 385.000+ Neustarts, bis der Prozess
// manuell gestoppt wurde). sucheListe.length===0 bedeutet jetzt einfach: die
// "for"-Schleife unten macht 0 Durchlaeufe, direkt weiter zu "startseite".
function* quellenRotation(begriffeConfig) {
  const sucheListe = flacheSucheListe(begriffeConfig);
  while (true) {
    for (const eintrag of sucheListe) yield eintrag;
    yield { typ: 'startseite' };
  }
}

// Fuer die Laufanzeige (Punkt 4a): zu welchem Thema gehoert ein Suchbegriff -
// auch fuer Warteschlangen-Eintraege wichtig, die selbst kein thema-Feld
// mitbringen (die Warteschlange kennt nur suchbegriff+sprache).
function themaFuerBegriff(begriffeConfig, begriff) {
  for (const [thema, sprachen] of Object.entries(begriffeConfig)) {
    if (thema.startsWith('_')) continue;
    for (const roheBegriffe of Object.values(sprachen)) {
      for (const roh of roheBegriffe) {
        if (begriffEntpacken(roh).begriff === begriff) return thema;
      }
    }
  }
  return null;
}

// de.pinterest.com statt www.pinterest.com - siehe Kommentar in browser.js
// (der csrftoken-Cookie ist hostOnly auf de.pinterest.com beschraenkt).
function suchUrl(begriff) {
  return `https://de.pinterest.com/search/pins/?q=${encodeURIComponent(begriff)}`;
}

const STARTSEITE_URL = 'https://de.pinterest.com/';

function pinDetailUrl(pinId) {
  return `https://de.pinterest.com/pin/${pinId}/`;
}

module.exports = { quellenRotation, flacheSucheListe, begriffEntpacken, themaFuerBegriff, suchUrl, STARTSEITE_URL, pinDetailUrl };
