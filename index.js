// index.js - PinScout Hauptschleife (Schritt 1: Sammler).
//
// Endlosschleife durch alle Quellen (Suchbegriffe aus config/begriffe.json,
// dann Startseite, dann von vorn). "Aehnliche Pins" ist keine eigene
// Rotations-Quelle, sondern wird direkt ausgeloest, sobald ein Pin beim
// Vorfilter (siehe pipeline.js) zu den obersten aehnlichePinsAnteil-Prozent
// seines Laufs gehoert (ersetzt die fruehere Schwelle "ab 7 Punkten" - Punkte
// gibt es in diesem Schritt nicht mehr, siehe pipeline.js).
//
// Beenden nur ueber "pm2 stop pinscout".

const fs = require('fs');
const path = require('path');
const dbMod = require('./src/db');
const { browserStarten, pruefeAngemeldet } = require('./src/browser');
const { seiteMitschneiden, warte } = require('./src/mitschnitt');
const { quellenRotation, suchUrl, STARTSEITE_URL, pinDetailUrl, themaFuerBegriff } = require('./src/quellen');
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
function pruefeAbbruch(conn) {
  if (dbMod.istAbbruchAngefordert(conn)) throw new LaufAbgebrochenError('Lauf abgebrochen');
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
    const { buffer, hash } = await bildHerunterladenUndHashen(pin.bild_url);
    dbMod.phashSetzen(conn, pin.pin_id, hash);
    const duplikatVon = findeDuplikat(hash, bekanntePhashes, einstellungen.phashHammingSchwelle);
    if (duplikatVon) {
      dbMod.statusSetzen(conn, pin.pin_id, 'doppelt');
      dbMod.doppeltGesehenErhoehen(conn, duplikatVon);
      return { ok: true, doppelt: true };
    }
    const rohPfad = rohSpeichern(buffer, pin.pin_id, pin.bild_url);
    // 'vorgemerkt' wird ERST HIER, zusammen mit dateipfad, in derselben
    // Aktualisierung vergeben - niemals vorher (siehe pipeline.js-Kommentar).
    dbMod.statusSetzen(conn, pin.pin_id, 'vorgemerkt', { dateipfad: rohPfad });
    // Im gleichen Batch nachfolgende Pins muessen auch gegen DIESES Bild
    // pruefen koennen, nicht nur gegen den Stand vor dem Batch.
    bekanntePhashes.push({ pin_id: pin.pin_id, phash: hash });
    return { ok: true, doppelt: false };
  } catch (e) {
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
async function batchVerarbeiten({ conn, page, laufId, ebene }) {
  const gesammelt = dbMod.pinsEinesLaufs(conn, laufId);
  const mitHerzen = await herzenSicherstellen(page, conn, gesammelt, einstellungen, log, () => pruefeAbbruch(conn));
  const wirdGeladen = vorfilterAnwenden(conn, laufId, mitHerzen, einstellungen, log);

  let heruntergeladenAnzahl = 0;
  let doppeltAnzahl = 0;
  const bekanntePhashes = dbMod.allePhashes(conn);

  for (const pin of wirdGeladen) {
    pruefeAbbruch(conn);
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
    if (e instanceof LaufAbgebrochenError) {
      dbMod.laufAbschliessen(conn, laufId, 'abgebrochen');
      throw e; // weiterwerfen - ein Abbruch soll auch den Hauptdurchlauf sofort stoppen, nicht nur diesen Teil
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
async function einenDurchlaufAusfuehren({ conn, page, quelleEintrag, warteschlangeId }) {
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
      pruefeAbbruchFn: () => pruefeAbbruch(conn),
    });
    await pruefeAngemeldet(page); // Sicherheitsnetz: Session kann auch mitten im Scrollen ablaufen

    const ergebnis = await batchVerarbeiten({ conn, page, laufId, ebene: 'haupt' });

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
  } catch (e) {
    if (e instanceof LaufAbgebrochenError) {
      // Punkt 3: bewusster Nutzer-Abbruch - bereits gefundene Pins bleiben in
      // der DB (nichts wird geloescht), nur der Lauf-Status aendert sich.
      // Kein echter Fehler aus Sicht von haupt() - deshalb hier NICHT
      // weiterwerfen, die Schleife macht ohne Wartezeit/Fehlerzaehler weiter.
      log(`[abbruch] Durchlauf ${laufId} auf Nutzerwunsch abgebrochen - bereits gefundene Pins bleiben gespeichert.`);
      dbMod.laufAbschliessen(conn, laufId, 'abgebrochen');
      if (warteschlangeId) {
        dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'abgebrochen', { beendet_am: new Date().toISOString() });
      }
      dbMod.abbruchZuruecksetzen(conn);
      return;
    }
    dbMod.laufAbschliessen(conn, laufId, 'fehler');
    if (warteschlangeId) {
      dbMod.warteschlangeStatusSetzen(conn, warteschlangeId, 'abgebrochen', { beendet_am: new Date().toISOString() });
    }
    throw e; // echter Fehler - haupt() kuemmert sich wie bisher um Backoff/Crash-Schutz
  }
}

async function haupt() {
  log('PinScout startet...');
  const conn = dbMod.oeffneDatenbank();
  log(`Datenbank geoeffnet: ${dbMod.DB_PFAD}`);
  dbMod.abbruchZuruecksetzen(conn); // sauberer Start - ein evtl. von einem harten Absturz noch offener Abbruch-Wunsch verfaellt

  const { browser, page } = await browserStarten();

  await unterbrocheneDownloadsFortsetzen(conn);

  let fehlerHintereinander = 0;
  const rotation = quellenRotation(begriffeConfig);

  while (true) {
    // TEIL 4: vor jeder neuen Runde ZUERST die Warteschlange pruefen (ein
    // laufender Durchlauf wird nie unterbrochen, das hier passiert nur
    // zwischen zwei Durchlaeufen). Ist sie leer, entscheidet Punkt 2 ueber
    // das weitere Vorgehen: Automatikbetrieb an -> normale Rotation,
    // Automatikbetrieb aus -> Leerlauf (nichts tun, bis ein Auftrag kommt).
    const aktuelleEinstellungen = liveEinstellungen();
    const wartenderEintrag = dbMod.warteschlangeNaechsterWartenderEintrag(conn);
    let quelleEintrag;
    let warteschlangeId = null;

    if (wartenderEintrag) {
      quelleEintrag = { typ: 'suche', begriff: wartenderEintrag.suchbegriff, sprache: wartenderEintrag.sprache };
      warteschlangeId = wartenderEintrag.id;
    } else if (aktuelleEinstellungen.automatikBetrieb === false) {
      await warte(2000); // Leerlauf - kurz warten und erneut auf einen neuen Warteschlangen-Eintrag pruefen
      continue;
    } else {
      // Startseite live ueberspringbar (Punkt 2) - ohne den Generator selbst
      // neu erzeugen zu muessen, einfach beim naechsten "kein Startseite"-
      // Eintrag weitermachen.
      quelleEintrag = rotation.next().value;
      while (quelleEintrag.typ === 'startseite' && aktuelleEinstellungen.quelleStartseiteAktiv === false) {
        quelleEintrag = rotation.next().value;
      }
    }

    try {
      await einenDurchlaufAusfuehren({ conn, page, quelleEintrag, warteschlangeId });
      fehlerHintereinander = 0;
    } catch (e) {
      fehlerHintereinander++;
      fehler(`Durchlauf fehlgeschlagen (${fehlerHintereinander}/${einstellungen.maxFehlerHintereinander} hintereinander): ${e.message}`);
      if (fehlerHintereinander >= einstellungen.maxFehlerHintereinander) {
        fehler(
          `${einstellungen.maxFehlerHintereinander} Fehler hintereinander - stoppe bewusst, statt sinnlos weiterzuhaemmern. ` +
          `Wahrscheinlichste Ursache: Cookies abgelaufen (siehe Meldung oben) oder Pinterest hat sein Seitenformat geaendert. ` +
          `Nach Behebung: pm2 restart pinscout.`
        );
        await browser.close();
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
