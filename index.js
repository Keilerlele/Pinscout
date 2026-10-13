// index.js - PinScout Hauptschleife (Schritt 1: Sammler).
//
// Seit Umbau Schritt 1.2 KEIN Endlosbetrieb mehr: der Prozess bleibt meiste
// Zeit im Leerlauf (alle ~30s eine Pruefung, kein Browser offen) und wird
// nur durch einen von drei Triggern aktiv: (1) ein wartender Warteschlangen-
// Eintrag (manuelle Einzelsuche ueber die Oberflaeche), (2) der manuelle
// "Jetzt sammeln"-Knopf, (3) die taeglich konfigurierte Startzeit
// (sammlerStartUhrzeit) - dann NUR Startseite, kein begriffe.json-Suchlauf
// mehr automatisch. Nach jedem Trigger wird der Browser wieder KOMPLETT
// geschlossen. Die alte Endlos-Rotation (quellenRotation in quellen.js)
// bleibt als Code stehen (fuer eine evtl. spaetere Reaktivierung), wird aber
// hier nicht mehr aufgerufen. "Aehnliche Pins" ist weiterhin keine eigene
// Rotations-Quelle, sondern wird (sofern quelleAehnlichePinsAktiv - per
// Schritt 1.3 standardmaessig deaktiviert) direkt ausgeloest, sobald ein Pin
// beim Vorfilter zu den obersten aehnlichePinsAnteil-Prozent seines Laufs
// gehoert.
//
// Beenden nur ueber "pm2 stop pinscout".

const fs = require('fs');
const path = require('path');
const dbMod = require('./src/db');
const { browserStarten, pruefeAngemeldet, PinterestGesperrtError, TageslimitErreichtError } = require('./src/browser');
const { seiteMitschneiden, warte } = require('./src/mitschnitt');
const { suchUrl, STARTSEITE_URL, pinDetailUrl, themaFuerBegriff } = require('./src/quellen');
const { herzenSicherstellen, vorfilterAnwenden } = require('./src/pipeline');
const { bildHerunterladenUndHashen, findeDuplikat } = require('./src/bild');
const { rohSpeichern } = require('./src/ablage');
const { log, fehler, durchlaufZusammenfassung } = require('./src/logger');

const EINSTELLUNGEN_PFAD = path.join(__dirname, 'config', 'einstellungen.json');
const einstellungen = require('./config/einstellungen.json');
const begriffeConfig = require('./config/begriffe.json');

// Punkt 2: automatikBetrieb / quelleStartseiteAktiv / quelleAehnlichePinsAktiv
// muessen OHNE Neustart wirken - die einmalig gecachte require()-Konstante
// oben reicht dafuer nicht (Node cached das Modul). Fuer genau diese drei
// Schalter deshalb bei jeder Entscheidung frisch von der Platte lesen. Alle
// anderen Einstellungen bleiben bewusst beim alten "Neustart noetig"-Modell
// (siehe _hinweis in der Datei selbst).
function liveEinstellungen() {
  try { return JSON.parse(fs.readFileSync(EINSTELLUNGEN_PFAD, 'utf8')); }
  catch (e) { return einstellungen; }
}

// Punkt 3: web.js setzt (prozessuebergreifend, ueber die gemeinsame DB) das
// Abbruch-Flag - hier wird es an mehreren Stellen in den lang laufenden
// Schleifen (Scrollen, Herzen-Abfrage, Download) geprueft. Wirft absichtlich,
// um die Schleifen SOFORT zu verlassen statt bis zum naechsten natuerlichen
// Ende weiterzulaufen.
class LaufAbgebrochenError extends Error {}
// Eigene Unterklasse (Schritt 1.2): ein Zeitlimit-Stopp ist ein natuerliches,
// erwartetes Ende des taeglichen Laufs (kein Nutzer-Klick) - einenDurchlauf
// Ausfuehren() darf ihn deshalb NICHT wie den Nutzer-Abbruch behandeln und
// dabei den (ohnehin nie gesetzten) Abbruch-Wunsch in der DB zuruecksetzen.
class ZeitlimitErreichtError extends LaufAbgebrochenError {}

function pruefeAbbruch(conn) {
  if (dbMod.istAbbruchAngefordert(conn)) throw new LaufAbgebrochenError('Lauf abgebrochen');
}

// Schritt 1.2: Zeitlimit fuer den taeglichen Startseiten-Lauf - wirft sobald
// maxMinuten seit startZeitpunkt vergangen sind. Wird sowohl vor als auch
// WAEHREND eines Teil-Durchlaufs geprueft (siehe zusatzAbbruchFn unten), damit
// ein einzelner langer Scroll-/Download-Batch das Limit nicht ueberschreitet.
function pruefeZeitlimit(startZeitpunkt, maxMinuten) {
  const vergangeneMinuten = (Date.now() - startZeitpunkt) / 60000;
  if (vergangeneMinuten >= maxMinuten) {
    throw new ZeitlimitErreichtError(`Zeitlimit erreicht (${maxMinuten} Minuten)`);
  }
}

// Notbremse (2a): unterbrechbares Warten fuer den Leer-Durchlauf-Backoff -
// schlaeft in 15s-Schritten statt am Stueck, damit ein Nutzer-Abbruch oder
// das Zeitlimit eine lange Wartezeit (bis zu 60 Minuten) nicht blind
// durchlaufen laesst, bevor sie wirken.
async function warteUnterbrechbar(conn, gesamtMs, startZeitpunkt, maxMinuten) {
  const schrittMs = 15000;
  let verstrichenMs = 0;
  while (verstrichenMs < gesamtMs) {
    pruefeAbbruch(conn);
    pruefeZeitlimit(startZeitpunkt, maxMinuten);
    const dauer = Math.min(schrittMs, gesamtMs - verstrichenMs);
    await warte(dauer);
    verstrichenMs += dauer;
  }
}

// Schritt 1.2: ist die taeglich konfigurierte Startuhrzeit (HH:MM,
// lokale Serverzeit) bereits erreicht? ">=" statt "===", damit ein kurz
// verpasster Moment (Prozess war z.B. gerade in einem anderen Lauf
// beschaeftigt) nicht bis zum naechsten Tag wartet.
function zeitplanErreicht(startUhrzeit) {
  const teile = String(startUhrzeit || '06:00').split(':').map(Number);
  const [stunde, minute] = [teile[0] || 0, teile[1] || 0];
  const jetzt = new Date();
  return jetzt.getHours() > stunde || (jetzt.getHours() === stunde && jetzt.getMinutes() >= minute);
}

// Eindeutige ID fuer einen Sammel-Durchlauf - gruppiert alle in diesem Lauf
// gefundenen Pins fuer den Vorfilter (Schritt A) UND spaeter fuer Schritt B
// (Endbewertung je lauf_id + erkannter Bildsprache). Zwei Laeufe desselben
// Suchbegriffs an verschiedenen Tagen bleiben so getrennt.
function neueLaufId(quelle, suchbegriff) {
  return `${quelle}:${suchbegriff ?? 'na'}:${Date.now()}`;
}

// Download + Dedupe + finaler Status fuer EINEN Pin mit status='wird_geladen'
// (siehe pipeline.js: vorfilterAnwenden). Genau ZWEI moegliche Endzustaende:
// 'doppelt' oder 'vorgemerkt' (immer zusammen mit dateipfad in derselben
// Aktualisierung - das ist der Kern des Zombie-Fixes, siehe db.js:
// zombiesAufOhneBildSetzen). Schlaegt der Download selbst fehl (Netzwerk),
// bleibt der Pin bewusst auf 'wird_geladen' stehen und wird beim naechsten
// Sammler-Start automatisch erneut versucht (siehe unterbrocheneDownloads
// Fortsetzen) statt verloren zu gehen.
async function pinHerunterladenUndFinalisieren(conn, pin, bekanntePhashes, log) {
  try {
    const { buffer, hash, endungErzwingen } = await bildHerunterladenUndHashen(pin.bild_url);
    dbMod.phashSetzen(conn, pin.pin_id, hash);
    const duplikatVon = findeDuplikat(hash, bekanntePhashes, einstellungen.phashHammingSchwelle);
    if (duplikatVon) {
      dbMod.statusSetzen(conn, pin.pin_id, 'doppelt');
      dbMod.doppeltGesehenErhoehen(conn, duplikatVon);
      return { ok: true, doppelt: true };
    }
    // Schritt B2: endungErzwingen ist gesetzt, wenn bild.js den Buffer per
    // ffmpeg konvertiert hat (z.B. HEIC -> PNG) - die Datei muss dann mit
    // der ECHTEN (neuen) Endung gespeichert werden, nicht der aus der
    // Original-URL geratenen.
    const rohPfad = rohSpeichern(buffer, pin.pin_id, pin.bild_url, endungErzwingen);
    // 'vorgemerkt' wird ERST HIER, zusammen mit dateipfad, in derselben
    // Aktualisierung vergeben - niemals vorher (siehe pipeline.js-Kommentar).
    dbMod.statusSetzen(conn, pin.pin_id, 'vorgemerkt', { dateipfad: rohPfad });
    // Im gleichen Batch nachfolgende Pins muessen auch gegen DIESES Bild
    // pruefen koennen, nicht nur gegen den Stand vor dem Batch.
    bekanntePhashes.push({ pin_id: pin.pin_id, phash: hash });
    return { ok: true, doppelt: false };
  } catch (e) {
    // Notbremse (2e): Bild-Downloads laufen per rohem fetch() (bild.js),
    // NICHT durch browser.js' geheZuUndPruefen() - ein HTTP 429 von
    // Pinterests Bild-CDN (i.pinimg.com) muss deshalb hier gesondert erkannt
    // und durchgeworfen werden, sonst wuerde es als gewoehnlicher
    // Download-Fehler verschluckt und die Notbremse griffe nie.
    if (/HTTP 429/.test(e.message)) {
      throw new PinterestGesperrtError(`Bild-Download gedrosselt (429) bei Pin ${pin.pin_id}: ${e.message}`);
    }
    log(`[bild] Pin ${pin.pin_id}: ${e.message} - bleibt auf wird_geladen, wird beim naechsten Start erneut versucht`);
    return { ok: false };
  }
}

// Verarbeitet EINEN gesammelten Lauf durch Stufe 3 (Herzen), Schritt A
// (Vorfilter) und Stufe 5 (Bild+Dedupe). ebene='haupt' loest bei den
// obersten aehnlichePinsAnteil-Prozent das Einsammeln aehnlicher Pins aus,
// ebene='aehnliche' NICHT - das ist die Bremse gegen Rekursion.
//
// GEAENDERT (Schritt 2): Downloads landen jetzt in roh/ statt direkt in
// ausgabe/ - status BLEIBT 'vorgemerkt' (nicht mehr 'angenommen'). Das
// echte Annehmen (Stufe 6/Teil 4) passiert erst in vision.js, nach
// Bilderkennung + Endbewertung. Nur Duplikate werden hier noch final
// entschieden (status=doppelt), weil die schon vor der Bilderkennung
// eindeutig aussortiert werden koennen.
async function batchVerarbeiten({ conn, page, laufId, ebene, zusatzAbbruchFn }) {
  const gesammelt = dbMod.pinsEinesLaufs(conn, laufId);
  const mitHerzen = await herzenSicherstellen(page, conn, gesammelt, einstellungen, log, () => { pruefeAbbruch(conn); zusatzAbbruchFn?.(); });
  const wirdGeladen = vorfilterAnwenden(conn, laufId, mitHerzen, einstellungen, log);

  let heruntergeladenAnzahl = 0;
  let doppeltAnzahl = 0;
  const bekanntePhashes = dbMod.allePhashes(conn);

  for (const pin of wirdGeladen) {
    pruefeAbbruch(conn);
    zusatzAbbruchFn?.();
    if (ebene === 'haupt' && pin.aehnlicheAusloesen && liveEinstellungen().quelleAehnlichePinsAktiv !== false) {
      await aehnlichePinsEinsammelnUndVerarbeiten({ conn, page, originPin: pin });
    }

    const ergebnis = await pinHerunterladenUndFinalisieren(conn, pin, bekanntePhashes, log);
    if (ergebnis.ok) {
      if (ergebnis.doppelt) doppeltAnzahl++;
      else heruntergeladenAnzahl++;
    }
  }

  return {
    gesammeltAnzahl: gesammelt.length,
    vorgemerktAnzahl: wirdGeladen.length,
    heruntergeladenAnzahl,
    doppeltAnzahl,
  };
}

// Beim Start: Pins, deren Download beim letzten Programmlauf unterbrochen
// wurde (status='wird_geladen', z.B. durch pm2 restart mitten im Batch),
// erneut versuchen statt liegen zu lassen - das ist der eigentliche
// Zombie-Fix (vorher wurden solche Pins nie wieder angefasst).
async function unterbrocheneDownloadsFortsetzen(conn) {
  const offene = dbMod.pinsInBearbeitung(conn);
  if (!offene.length) return;
  log(`[start] ${offene.length} unterbrochene(r) Download(s) aus einem frueheren Lauf gefunden - werden erneut versucht.`);
  const bekanntePhashes = dbMod.allePhashes(conn);
  let ok = 0, weiterhinOffen = 0;
  for (const pin of offene) {
    const ergebnis = await pinHerunterladenUndFinalisieren(conn, pin, bekanntePhashes, log);
    if (ergebnis.ok) ok++; else weiterhinOffen++;
  }
  log(`[start] Unterbrochene Downloads: ${ok}x nachgeholt, ${weiterhinOffen}x weiterhin fehlgeschlagen (bleiben auf wird_geladen).`);
}

// Oeffnet die Detailseite eines Pins aus den obersten aehnlichePinsAnteil-
// Prozent seines Laufs, sammelt die dort nachgeladenen "aehnlichen Pins" ein
// (eine Ebene tief) und schickt sie durch dieselbe Pipeline wie jede andere
// Quelle.
async function aehnlichePinsEinsammelnUndVerarbeiten({ conn, page, originPin }) {
  log(`[aehnliche] Pin ${originPin.pin_id} gehoert zu den obersten ${Math.round(einstellungen.aehnlichePinsAnteil * 100)}% seines Laufs (Rang ${originPin.rang_im_lauf}/${originPin.laufgroesse}) - oeffne Detailseite und sammle aehnliche Pins ein`);
  // sprache_begriff='unbekannt': fuer Aehnliche Pins (genau wie fuer die
  // Startseite) ist die tatsaechliche Sprache nicht bekannt.
  const laufId = neueLaufId('aehnliche', null);
  // Punkt 4a: "zu welchem Ursprungs-Meme" - der Suchbegriff, aus dem der
  // Origin-Pin selbst stammt (oder 'Startseite', falls er von dort kam;
  // Aehnliche-Pins-Rekursion ist auf eine Ebene begrenzt, der Origin-Pin
  // kommt also immer direkt aus 'suche' oder 'startseite').
  const ursprungBeschreibung = originPin.suchbegriff ?? 'Startseite';
  dbMod.laufAnlegen(conn, {
    lauf_id: laufId, quelle: 'aehnliche', ursprung_beschreibung: ursprungBeschreibung,
    ziel_anzahl: einstellungen.zielAehnlichePinsProMeme,
  });
  try {
    const gefunden = await seiteMitschneiden({
      page,
      url: pinDetailUrl(originPin.pin_id),
      quelle: 'aehnliche',
      suchbegriff: null,
      spracheBegriff: 'unbekannt',
      laufId,
      ziel: einstellungen.zielAehnlichePinsProMeme,
      einstellungen,
      speichernFn: (pin) => dbMod.pinEinfuegenFallsNeu(conn, pin),
      log,
      pruefeAbbruchFn: () => pruefeAbbruch(conn),
      conn,
    });
    await pruefeAngemeldet(page);

    const ergebnis = await batchVerarbeiten({ conn, page, laufId, ebene: 'aehnliche' });
    durchlaufZusammenfassung({
      quelle: 'aehnliche',
      suchbegriff: `ausgeloest von Pin ${originPin.pin_id}`,
      gefunden,
      vorgemerkt: ergebnis.vorgemerktAnzahl,
      zuWenigHerzen: ergebnis.gesammeltAnzahl - ergebnis.vorgemerktAnzahl,
      heruntergeladen: ergebnis.heruntergeladenAnzahl,
      doppeltVerworfen: ergebnis.doppeltAnzahl,
    });
    dbMod.laufAbschliessen(conn, laufId, 'fertig');
  } catch (e) {
    if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError || e instanceof PinterestGesperrtError) {
      dbMod.laufAbschliessen(conn, laufId, 'abgebrochen');
      throw e; // weiterwerfen - Abbruch/Notbremse sollen auch den Hauptdurchlauf sofort stoppen, nicht nur diesen Teil
    }
    log(`[aehnliche] Einsammeln fuer Pin ${originPin.pin_id} fehlgeschlagen (${e.message}) - Hauptdurchlauf laeuft normal weiter.`);
    dbMod.laufAbschliessen(conn, laufId, 'fehler');
  }
}

// warteschlangeId gesetzt = dieser Durchlauf wurde vom Nutzer ueber die
// Oberflaeche in die Warteschlange gestellt (TEIL 4/5a) statt aus der
// begriffe.json-Rotation zu stammen - dann wird der Warteschlangen-Eintrag
// mit der lauf_id verknuepft (fuer die Live-Fundzahl, siehe web.js) und am
// Ende auf 'fertig' gesetzt.
async function einenDurchlaufAusfuehren({ conn, page, quelleEintrag, warteschlangeId, zusatzAbbruchFn }) {
  const quelle = quelleEintrag.typ === 'suche' ? 'suche' : 'startseite';
  const suchbegriff = quelleEintrag.typ === 'suche' ? quelleEintrag.begriff : null;
  // Home-Feed hat keinen Suchbegriff und damit keine bekannte Sprache.
  const spracheBegriff = quelleEintrag.typ === 'suche' ? quelleEintrag.sprache : 'unbekannt';
  const url = quelleEintrag.typ === 'suche' ? suchUrl(quelleEintrag.begriff) : STARTSEITE_URL;
  const laufId = neueLaufId(quelle, suchbegriff);
  // Rotation liefert thema schon mit (siehe quellen.js: flacheSucheListe) -
  // ein Warteschlangen-Eintrag kennt nur suchbegriff+sprache, deshalb hier
  // nachschlagen (Punkt 4a: "Bei Suchbegriff: ... und Thema").
  const thema = quelleEintrag.thema ?? (suchbegriff ? themaFuerBegriff(begriffeConfig, suchbegriff) : null);

  dbMod.laufAnlegen(conn, {
    lauf_id: laufId, quelle, suchbegriff, sprache: spracheBegriff, thema,
    ziel_anzahl: einstellungen.zielPinsProDurchlauf, warteschlange_id: warteschlangeId,
  });
  if (warteschlangeId) {
    dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'laeuft', { gestartet_am: new Date().toISOString(), lauf_id: laufId });
  }

  log(`--- Durchlauf startet: ${quelle}${suchbegriff ? '/' + suchbegriff : ''} (lauf_id=${laufId}) ---`);

  try {
    const gefunden = await seiteMitschneiden({
      page,
      url,
      quelle,
      suchbegriff,
      spracheBegriff,
      laufId,
      ziel: einstellungen.zielPinsProDurchlauf,
      einstellungen,
      speichernFn: (pin) => dbMod.pinEinfuegenFallsNeu(conn, pin),
      log,
      pruefeAbbruchFn: () => { pruefeAbbruch(conn); zusatzAbbruchFn?.(); },
      conn,
    });
    await pruefeAngemeldet(page); // Sicherheitsnetz: Session kann auch mitten im Scrollen ablaufen

    const ergebnis = await batchVerarbeiten({ conn, page, laufId, ebene: 'haupt', zusatzAbbruchFn });

    durchlaufZusammenfassung({
      quelle,
      suchbegriff,
      gefunden,
      vorgemerkt: ergebnis.vorgemerktAnzahl,
      zuWenigHerzen: ergebnis.gesammeltAnzahl - ergebnis.vorgemerktAnzahl,
      heruntergeladen: ergebnis.heruntergeladenAnzahl,
      doppeltVerworfen: ergebnis.doppeltAnzahl,
    });

    dbMod.laufAbschliessen(conn, laufId, 'fertig');
    if (warteschlangeId) {
      dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'fertig', {
        beendet_am: new Date().toISOString(),
        gefunden_anzahl: gefunden,
      });
    }
    return ergebnis; // Schritt 1.2: der taegliche Startseiten-Lauf braucht heruntergeladenAnzahl fuer sein Tagesziel
  } catch (e) {
    if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError) {
      // Punkt 3 (Nutzer-Abbruch) ODER Schritt 1.2 (Zeitlimit) ODER Notbremse
      // 2d (hartes Tages-Seitenaufruflimit): bereits gefundene Pins bleiben
      // in der DB (nichts wird geloescht), nur der Lauf-Status aendert sich.
      // Kein echter Fehler - wird aber (anders als frueher) an den Aufrufer
      // WEITERGEWORFEN, der entscheidet, ob er (z.B. beim naechsten
      // Warteschlangen-Eintrag) trotzdem weitermacht oder (z.B. Zeitlimit/
      // Nutzer-Abbruch beim taeglichen Lauf) ganz aufhoert.
      log(`[abbruch] Durchlauf ${laufId} abgebrochen (${e.message}) - bereits gefundene Pins bleiben gespeichert.`);
      dbMod.laufAbschliessen(conn, laufId, 'abgebrochen');
      if (warteschlangeId) {
        dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'abgebrochen', { beendet_am: new Date().toISOString() });
      }
      // Nur bei einem echten Nutzer-Klick zuruecksetzen - bei einem reinen
      // Zeitlimit-/Tageslimit-Stopp war das DB-Flag ohnehin nie gesetzt (kein Klick).
      if (!(e instanceof ZeitlimitErreichtError) && !(e instanceof TageslimitErreichtError)) dbMod.abbruchZuruecksetzen(conn);
      throw e;
    }
    if (e instanceof PinterestGesperrtError) {
      // Notbremse (2c): KEIN "echter Fehler" im alten Sinn (kein Cookie-/
      // Seitenformat-Problem) - aber auch kein sauberer Abbruch wie oben.
      // laeuft() wird 'fehler', aber die eigentliche Sperr-Reaktion (24h-
      // Pause setzen) passiert zentral in haupt(), das diese Fehlerklasse
      // gesondert abfaengt - hier nur weiterwerfen.
      dbMod.laufAbschliessen(conn, laufId, 'fehler');
      if (warteschlangeId) {
        dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'abgebrochen', { beendet_am: new Date().toISOString() });
      }
      throw e;
    }
    dbMod.laufAbschliessen(conn, laufId, 'fehler');
    if (warteschlangeId) {
      dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'abgebrochen', { beendet_am: new Date().toISOString() });
    }
    throw e; // echter Fehler - haupt() kuemmert sich wie bisher um Backoff/Crash-Schutz
  }
}

// Schritt 1.2: alle aktuell wartenden Warteschlangen-Eintraege (manuell
// ueber die Oberflaeche angestossene Einzelsuchen, TEIL 4/5a) nacheinander
// abarbeiten, EIN Browser fuer alle (statt pro Eintrag neu zu oeffnen).
// Bricht ein Eintrag per Nutzer-Abbruch ab, bleiben weitere wartende
// Eintraege unangetastet stehen - der naechste Trigger (naechster Tag,
// naechster Klick) versucht sie erneut.
async function warteschlangeAbarbeiten(conn, page) {
  let eintrag;
  while ((eintrag = dbMod.warteschlangeNaechsterWartenderEintrag(conn))) {
    const quelleEintrag = { typ: 'suche', begriff: eintrag.suchbegriff, sprache: eintrag.sprache };
    try {
      await einenDurchlaufAusfuehren({ conn, page, quelleEintrag, warteschlangeId: eintrag.id });
    } catch (e) {
      if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError) {
        log(`[warteschlange] Abgebrochen (${e.message}) - verbleibende Eintraege bleiben in der Warteschlange stehen.`);
        return;
      }
      throw e; // echter Fehler ODER PinterestGesperrtError - von haupt() behandelt
    }
  }
}

// Schritt 1.2: der taegliche (oder manuell angestossene) Startseiten-Lauf.
// Wiederholt einenDurchlaufAusfuehren() mit quelle=startseite, bis entweder
// sammlerZielMemesProTag NEU heruntergeladene (nicht: Werbung/Duplikat/schon
// bekannte) Pins erreicht sind, oder sammlerMaxLaufzeitMinuten seit Start
// vergangen sind - je nachdem, was zuerst eintritt.
//
// Notbremse 2a (nach dem echten HTTP-429-Vorfall vom 2026-10-06 eingefuehrt):
// ein Durchlauf OHNE einen einzigen heruntergeladenen Pin loeste vorher
// SOFORT den naechsten aus - 26 leere Durchlaeufe in 16 Minuten waren die
// Ursache des Vorfalls. Jetzt: nach jedem leeren Durchlauf eine Pause
// (sammlerLeerBackoffMinuten, eskalierend), nach sammlerLeerDurchlaufAbbruch
// leeren Durchlaeufen IN FOLGE wird der Tageslauf sauber beendet statt
// weiterzumachen (wahrscheinlichste Ursachen: leerer Feed, Drosselung,
// Login-Problem - alle drei sollten NICHT zu minutenlangem Dauerfeuer fuehren).
async function startseitenLaufMitZielUndZeitlimit({ conn, page, live }) {
  const startZeitpunkt = Date.now();
  let gesamtHeruntergeladen = 0;
  let leerHintereinander = 0;
  const backoffStufen = live.sammlerLeerBackoffMinuten ?? [5, 15, 60];
  const abbruchSchwelle = live.sammlerLeerDurchlaufAbbruch ?? 3;
  while (gesamtHeruntergeladen < live.sammlerZielMemesProTag) {
    try {
      pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
      const ergebnis = await einenDurchlaufAusfuehren({
        conn, page,
        quelleEintrag: { typ: 'startseite' },
        warteschlangeId: null,
        zusatzAbbruchFn: () => pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten),
      });
      gesamtHeruntergeladen += ergebnis.heruntergeladenAnzahl;
      if (ergebnis.heruntergeladenAnzahl === 0) {
        leerHintereinander++;
        if (leerHintereinander >= abbruchSchwelle) {
          log(`[start] ${leerHintereinander} leere Durchlaeufe in Folge - Tageslauf wird beendet (moegliche Ursachen: Feed gerade leer, Drosselung, Login-Problem). Insgesamt ${gesamtHeruntergeladen}/${live.sammlerZielMemesProTag} Memes heute.`);
          return;
        }
        const wartenMin = backoffStufen[Math.min(leerHintereinander - 1, backoffStufen.length - 1)];
        log(`[start] Durchlauf ohne neuen Pin (${leerHintereinander}/${abbruchSchwelle} leer in Folge) - warte ${wartenMin} Minuten vor dem naechsten Versuch.`);
        await warteUnterbrechbar(conn, wartenMin * 60000, startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
      } else {
        leerHintereinander = 0;
        log(`[start] Startseiten-Lauf: ${gesamtHeruntergeladen}/${live.sammlerZielMemesProTag} Memes heute heruntergeladen.`);
      }
    } catch (e) {
      if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError) {
        log(`[start] Startseiten-Lauf beendet (${e.message}) - insgesamt ${gesamtHeruntergeladen}/${live.sammlerZielMemesProTag} Memes heute.`);
        return;
      }
      throw e; // echter Fehler ODER PinterestGesperrtError - vom Aufrufer (haupt()) behandelt
    }
  }
  log(`[start] Tagesziel erreicht: ${gesamtHeruntergeladen}/${live.sammlerZielMemesProTag} Memes heute heruntergeladen.`);
}

async function haupt() {
  log('PinScout startet...');
  const conn = dbMod.oeffneDatenbank();
  log(`Datenbank geoeffnet: ${dbMod.DB_PFAD}`);
  dbMod.abbruchZuruecksetzen(conn); // sauberer Start - ein evtl. von einem harten Absturz noch offener Abbruch-Wunsch verfaellt

  // Schritt 1.2: kein dauerhaft offener Browser mehr. Stattdessen alle ~30s
  // pruefen, ob einer von drei Trigger-Faellen vorliegt (Warteschlange,
  // manueller Knopf, Tagesplan) - nur DANN einen Browser oeffnen, den Lauf
  // fahren und ihn danach wieder KOMPLETT schliessen (Nutzer-Vorgabe). Im
  // Leerlauf (die meiste Zeit des Tages) verbraucht der Prozess so praktisch
  // keine Ressourcen.
  let fehlerHintereinander = 0;
  let unterbrocheneDownloadsErledigt = false;
  let sperrGemeldet = false;
  while (true) {
    // Notbremse 2c: ALLERERSTE Pruefung in jeder Runde, vor allem anderen
    // (auch vor unterbrocheneDownloadsFortsetzen, das ja selbst Pinterest-
    // Bild-URLs anfragt) - eine aktive Sperre blockiert WIRKLICH jede
    // Pinterest-Anfrage, nicht nur den Sammler-Browser.
    const sperrStatus = dbMod.pinterestSperrStatus(conn);
    if (sperrStatus.gesperrt) {
      if (!sperrGemeldet) {
        fehler(`[notbremse] Pinterest-Zugriff gesperrt bis ${sperrStatus.bis} (noch ${sperrStatus.verbleibendMinuten} Minuten) - Grund: ${sperrStatus.grund}. Keine einzige Anfrage, bis die Sperre ausgelaufen ist (siehe Web-UI).`);
        sperrGemeldet = true;
      }
      await warte(30000);
      continue;
    }
    if (sperrGemeldet) {
      log('[notbremse] Sperre ausgelaufen - Sammler nimmt den Betrieb wieder auf.');
      sperrGemeldet = false;
    }

    if (!unterbrocheneDownloadsErledigt) {
      try {
        await unterbrocheneDownloadsFortsetzen(conn);
      } catch (e) {
        if (e instanceof PinterestGesperrtError) {
          const stunden = liveEinstellungen().sperrstundenBeiVerdacht ?? 24;
          dbMod.pinterestSperren(conn, stunden * 60, e.message);
          fehler(`[notbremse] Sperrverdacht beim Nachholen unterbrochener Downloads: ${e.message} - Sammler pausiert jetzt ${stunden} Stunden.`);
          continue; // naechste Runde sieht sofort die aktive Sperre
        }
        throw e;
      }
      unterbrocheneDownloadsErledigt = true;
    }

    const live = liveEinstellungen();
    const wartenderEintrag = dbMod.warteschlangeNaechsterWartenderEintrag(conn);
    const manuellAngefordert = dbMod.istManuellerStartAngefordert(conn);
    // Notbremse 2d: "max. 1 Tageslauf pro Tag (+ manuelle Starts zaehlen
    // mit)" - ein manueller Klick darf NICHT mehr zusaetzlich zum
    // automatischen Tagesplan-Lauf feuern (das war vorher bewusst erlaubt,
    // wird jetzt auf Nutzer-Vorgabe hin eingeschraenkt).
    const heuteSchonGelaufen = dbMod.istHeutigerSammlerLaufSchonGestartet(conn);
    if (manuellAngefordert && heuteSchonGelaufen) {
      dbMod.manuellenStartZuruecksetzen(conn);
      log('[start] Manueller Start ignoriert - heute ist bereits ein Startseiten-Lauf gelaufen (max. 1 pro Tag, siehe Notbremse 2d).');
    }
    // Schritt 2 (2026-10-13, Nutzer-Entscheidung "Startseite bleibt
    // komplett aus"): quelleStartseiteAktiv gate jetzt auch fuer den
    // manuellen Knopf, nicht nur fuer den automatischen Tagesplan - vorher
    // konnte "Jetzt sammeln" die Startseite IMMER ausloesen, unabhaengig von
    // diesem Schalter (echte Luecke, siehe CLAUDE.md). quelleStartseiteAktiv
    // steht auf false, bis Schritt 3/4 den manuellen Knopf UND den
    // Tagesplan komplett auf die neue Warteschlange/Liste-Logik umstellen
    // (dann wird dieser ganze Trigger + STARTSEITE_URL entfernt statt nur
    // abgeschaltet).
    const startseiteTrigger = !heuteSchonGelaufen && live.quelleStartseiteAktiv !== false
      && (manuellAngefordert || (
        live.automatikBetrieb !== false && zeitplanErreicht(live.sammlerStartUhrzeit)
      ));

    if (!wartenderEintrag && !startseiteTrigger) {
      await warte(30000); // Leerlauf - kein Browser offen
      continue;
    }

    // Manuellen Knopf SOFORT zuruecksetzen (vor dem eigentlichen Lauf) -
    // genau ein Lauf pro Klick, ein zweiter Klick waehrend des Laufs wird
    // dadurch nicht ignoriert, loest aber auch keinen dritten Lauf aus.
    if (manuellAngefordert) dbMod.manuellenStartZuruecksetzen(conn);

    const grund = wartenderEintrag
      ? `Warteschlangen-Eintrag "${wartenderEintrag.suchbegriff}"`
      : manuellAngefordert
        ? 'manueller Start ueber die Web-UI'
        : `Tagesplan (${live.sammlerStartUhrzeit})`;
    log(`[start] Trigger: ${grund} - oeffne Browser.`);

    let harterStopp = false;
    let browser = null;
    try {
      // Notbremse-Vorfall 2026-10-08: ein PinterestGesperrtError aus
      // browserStarten() selbst muss GENAUSO behandelt werden wie einer aus
      // dem eigentlichen Lauf danach, deshalb im selben try/catch (vorher
      // ausserhalb - der Fehler blieb unabgefangen, der Prozess stuerzte ab,
      // OHNE dass die 24h-Sperre gesetzt wurde). Schritt 2 (2026-10-13):
      // browserStarten() navigiert selbst nirgendwo mehr hin (keine
      // Startseite mehr) - der erste echte Seitenaufruf (Login-Check
      // inklusive) ist jetzt der erste echte Suchlauf-Aufruf weiter unten
      // (warteschlangeAbarbeiten/taeglichenLaufDurchfuehren).
      const gestartet = await browserStarten();
      browser = gestartet.browser;
      const page = gestartet.page;
      if (wartenderEintrag) {
        await warteschlangeAbarbeiten(conn, page);
      } else {
        await startseitenLaufMitZielUndZeitlimit({ conn, page, live });
      }
      fehlerHintereinander = 0;
    } catch (e) {
      if (e instanceof PinterestGesperrtError) {
        const stunden = live.sperrstundenBeiVerdacht ?? 24;
        dbMod.pinterestSperren(conn, stunden * 60, e.message);
        fehler(`[notbremse] Sperrverdacht erkannt: ${e.message} - Sammler pausiert jetzt ${stunden} Stunden, kein automatischer Versuch vor Ablauf.`);
        // Kein fehlerHintereinander-Zaehler/Hard-Stop hier - das ist keine
        // gewoehnliche Fehlerserie, die Sperre selbst ist die Reaktion.
      } else {
        fehlerHintereinander++;
        fehler(`[start] Lauf fehlgeschlagen (${fehlerHintereinander}/${einstellungen.maxFehlerHintereinander} hintereinander): ${e.message}`);
        if (fehlerHintereinander >= einstellungen.maxFehlerHintereinander) {
          fehler(
            `${einstellungen.maxFehlerHintereinander} Lauf-Fehlschlaege hintereinander - stoppe bewusst, statt sinnlos weiterzuhaemmern. ` +
            `Wahrscheinlichste Ursache: Cookies abgelaufen (siehe Meldung oben) oder Pinterest hat sein Seitenformat geaendert. ` +
            `Nach Behebung: pm2 restart pinscout (zeigt sich bis dahin in der Web-UI als "errored").`
          );
          harterStopp = true;
        }
      }
    } finally {
      // browser ist null, wenn schon browserStarten() selbst warf (dort wird
      // in dem Fall bereits intern geschlossen, siehe browser.js) - nur
      // schliessen, wenn wir wirklich eins bekommen haben.
      if (browser) {
        await browser.close();
        log('[start] Browser komplett geschlossen.');
      }
    }
    if (harterStopp) {
      conn.close();
      process.exit(1);
    }
  }
}

haupt().catch((e) => {
  fehler(`Unerwarteter Absturz: ${e.message}\n${e.stack}`);
  process.exit(1);
});
