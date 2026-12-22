// pipeline.js - Stufe 3 (Herzen - direkt aus der Quelle wenn vorhanden, sonst
// gedrosselte Einzelabfrage als Rueckfallebene) und Schritt A (sprachfreier
// Vorfilter nach Herzen). Stufe 5/6 (Bild+Dedupe, Ablage) stehen in bild.js
// bzw. ablage.js.
//
// GEAENDERT (zwei Umbauten nacheinander):
// 1. Stufe 2 (Grobfilter nach saves) komplett entfallen. Ein echter
//    Mitschnitt zeigte, dass die Suche aggregated_pin_data.aggregated_stats
//    nicht mehr liefert (nur noch {node_id, has_xy_tags}), aber
//    reaction_counts (die Herz-Zahl) direkt im Suchergebnis mitkommt.
// 2. Die alte Stufe 4 (Bewertung per fixer Punkte-Tabelle bewertung.json,
//    je nach sprache_begriff) ist ERSETZT durch einen sprachfreien Vorfilter:
//    innerhalb eines Suchlaufs sind deutsche und englische Memes gemischt,
//    Englische haben systematisch mehr Herzen - eine gemeinsame Punkte-
//    Tabelle benachteiligt deutsche Memes unabhaengig von der Qualitaet. Die
//    echte Sprache steht erst nach der Bilderkennung fest (naechster
//    Schritt). Deshalb jetzt: pro lauf_id nach Herzen sortieren, oberste
//    vorfilterAnteil-Prozent (UND >= vorfilterMindestHerzen) werden
//    status=vorgemerkt und laufen normal weiter durch Stufe 5/6 (Bild+
//    Dedupe+Ablage) - OHNE Punktevergabe. punkteBerechnen()/bewertung.json
//    bleiben unten stehen, aber unbenutzt: Schritt B (Endbewertung nach der
//    Bilderkennung, rangbasiert je lauf_id+erkannter Bildsprache) ist
//    explizit noch nicht gebaut, nur die Spalten dafuer sind vorbereitet
//    (siehe db.js: lauf_id, rang_im_lauf, laufgroesse).
//
// saves/repins bleiben als Spalten bestehen, sind aber bei den meisten
// Quellen leer (siehe mitschnitt.js).

const db = require('./db');
const { warte, zufaelligeWartezeit } = require('./mitschnitt');
const { laufzeitInfo, geheZuUndPruefen, PinterestGesperrtError, TageslimitErreichtError } = require('./browser');
const { pinDetailUrl } = require('./quellen');

// x-app-version taucht (echt getestet) NUR bei Anfragen auf, die von einer
// Pin-Detailseite ausgehen - blosses Scrollen auf Suche/Startseite reicht
// nicht. Einmaliger Bootstrap: kurz eine echte Pin-Seite oeffnen, warten bis
// der Header auftaucht, danach fuer den Rest des Programmlaufs gecacht
// (siehe browser.js: laufzeitInfo.appVersion).
async function appVersionSicherstellen(page, pinId, log, conn, einstellungen) {
  if (laufzeitInfo.appVersion) return true;
  log(`[herzen] x-app-version noch unbekannt - oeffne Pin ${pinId} einmalig, um sie mitzulesen`);
  try {
    // Notbremse (siehe browser.js): zentrale Sperr-/Tageslimit-Pruefung +
    // Mindestabstand + Drosselungs-Erkennung statt rohem page.goto().
    await geheZuUndPruefen(page, pinDetailUrl(pinId), { conn, einstellungen, timeout: 15000 });
    for (let i = 0; i < 10 && !laufzeitInfo.appVersion; i++) {
      await warte(500);
    }
  } catch (e) {
    // Notbremse: ein Sperrverdacht/Tageslimit ist KEIN gewoehnlicher
    // Bootstrap-Fehlschlag - muss bis index.js durchgeworfen werden, sonst
    // wuerde er hier stillschweigend verschluckt und die Notbremse griffe nie.
    if (e instanceof PinterestGesperrtError || e instanceof TageslimitErreichtError) throw e;
    log(`[herzen] Bootstrap-Aufruf fuer x-app-version fehlgeschlagen: ${e.message}`);
  }
  if (!laufzeitInfo.appVersion) {
    log('[herzen] x-app-version konnte auch nach Bootstrap-Versuch nicht ermittelt werden.');
    return false;
  }
  log(`[herzen] x-app-version ermittelt: ${laufzeitInfo.appVersion}`);
  return true;
}

// NICHT MEHR AUFGERUFEN (siehe Kommentar oben) - bleibt fuer Schritt B
// (Endbewertung) stehen, weil unklar ist, ob/wie die absolute
// Herzen-Schwellen-Tabelle dort wiederverwendet wird (dort soll stattdessen
// der Rang innerhalb lauf_id+erkannter Bildsprache die Punkte ergeben).
// Punkte-Tabelle ist in bewertung.json absteigend sortiert - die erste
// Zeile, deren minHerzen erreicht wird, gewinnt.
function punkteBerechnen(herzen, spracheBegriff, bewertungConfig) {
  const schluessel = spracheBegriff === 'en' ? 'englisch' : 'deutsch';
  const tabelle = bewertungConfig[schluessel];
  for (const zeile of tabelle) {
    if (herzen >= zeile.minHerzen) return zeile.punkte;
  }
  return null;
}

// Die vom Auftrag exakt vorgegebene Einzelabfrage - nur noch Rueckfallebene
// fuer Pins, die ihre Herz-Zahl nicht schon beim Sammeln mitbekommen haben.
// Laeuft per page.evaluate()+fetch() aus der geladenen Pinterest-Seite
// heraus, damit Cookies automatisch mitgeschickt werden.
//
// WICHTIG (echt getestet, nicht geraten): ein CSRF-Header alleine reichte
// NICHT - Pinterest antwortete weiterhin mit HTTP 403 "Invalid Resource
// Request". Erst der komplette Header-Satz, den Pinterests eigenes Frontend
// bei einem echten Pin-Aufruf mitschickt (per Netzwerk-Mitschnitt ermittelt),
// brachte HTTP 200: x-requested-with, x-pinterest-source-url,
// x-pinterest-appstate, x-pinterest-pws-handler UND x-app-version. Letzterer
// ist ein Build-Hash, der sich bei jedem Pinterest-Deploy aendert - wird
// deshalb nicht fest eingetragen, sondern laufend aus echten Anfragen der
// Seite selbst mitgelesen (siehe browser.js: laufzeitInfo.appVersion).
async function herzenAbfrageVersuch(page, pinId, log, conn, einstellungen) {
  const bereit = await appVersionSicherstellen(page, pinId, log, conn, einstellungen);
  if (!bereit) return null;

  const data = JSON.stringify({ options: { id: pinId, field_set_key: 'auth_web_main_pin' }, context: {} });
  const url = `/resource/PinResource/get/?source_url=${encodeURIComponent('/pin/' + pinId + '/')}&data=${encodeURIComponent(data)}`;
  const ergebnis = await page.evaluate(async ({ u, pinUrl, appVersion }) => {
    const antwort = await fetch(u, {
      credentials: 'same-origin',
      headers: {
        'x-requested-with': 'XMLHttpRequest',
        accept: 'application/json, text/javascript, */*, q=0.01',
        'x-pinterest-source-url': pinUrl,
        'x-pinterest-appstate': 'active',
        'x-pinterest-pws-handler': 'www/pin/[id].js',
        'x-app-version': appVersion,
      },
    });
    if (!antwort.ok) return { fehler: `HTTP ${antwort.status}` };
    const json = await antwort.json().catch(() => null);
    if (!json) return { fehler: 'Antwort war kein gueltiges JSON' };
    return { reactionCounts: json?.resource_response?.data?.reaction_counts ?? null };
  }, { u: url, pinUrl: `/pin/${pinId}/`, appVersion: laufzeitInfo.appVersion });
  if (ergebnis.fehler) {
    // Notbremse: "HTTP 429" aus dieser Fetch-Antwort ist genauso ernst wie
    // ein 429 bei einem echten page.goto() - NICHT stillschweigend als
    // zu_wenig_herzen werten, sondern die Sperre ausloesen.
    if (ergebnis.fehler.includes('429')) {
      throw new PinterestGesperrtError(`HTTP 429 bei der Herzen-Einzelabfrage fuer Pin ${pinId} - Pinterest drosselt/sperrt gerade.`);
    }
    throw new Error(ergebnis.fehler);
  }
  return ergebnis.reactionCounts;
}

// Auftrag 2026-11-17 (Schritt 4): EIN Wiederholungsversuch, aber NUR bei
// einem Timeout (gleiche Flakiness wie beim Suchseiten-goto, siehe CLAUDE.md
// 16./17.11. - appVersionSicherstellen() nutzt denselben geheZuUndPruefen()).
// Ein "echter" Fehler (z.B. Antwort ohne reaction_counts, API-Format-
// Aenderung) ist NICHT transient - ein Retry wuerde dort nichts bringen,
// deshalb sofort als "keine Herzen ermittelbar" werten (siehe Aufrufer).
async function herzenAbfragen(page, pinId, log, conn, einstellungen) {
  for (let versuch = 1; versuch <= 2; versuch++) {
    try {
      return await herzenAbfrageVersuch(page, pinId, log, conn, einstellungen);
    } catch (e) {
      if (e instanceof PinterestGesperrtError || e instanceof TageslimitErreichtError) throw e;
      const istTimeout = /timeout/i.test(e.message);
      if (istTimeout && versuch === 1) {
        log(`[herzen] Pin ${pinId}: Timeout bei der Einzelabfrage - ein Wiederholungsversuch.`);
        continue;
      }
      log(`[herzen] Pin ${pinId}: ${e.message} - keine Herzzahl ermittelbar.`);
      return null;
    }
  }
}

// Stufe 3, fuer ALLE gesammelten Pins eines Laufs (kein Grobfilter mehr
// davor). Pins, die ihre Herz-Zahl schon aus der Quelle mitbringen
// (pin.herzen != null, siehe mitschnitt.js), werden SOFORT uebernommen -
// keine Netzwerk-Abfrage, keine Wartezeit. Nur fuer Pins OHNE Herz-Zahl
// greift die gedrosselte Einzelabfrage (max. 1 alle 3s + Zufallsschwankung).
// Reine Herzen-Beschaffung - KEINE Bewertung mehr hier (siehe Schritt A
// weiter unten).
//
// Auftrag 2026-11-17 (Schritt 4): bleibt die Herzzahl AUCH nach der
// Einzelabfrage (inkl. Wiederholungsversuch bei Timeout, siehe
// herzenAbfragen) unbekannt, wird der Pin NICHT mehr ausgeschlossen -
// stattdessen mit herzen=null + keineHerzen=true in die Rueckgabe
// aufgenommen (db.keineHerzenSetzen statt statusSetzen/zu_wenig_herzen).
// Die Aufrufer (vorfilterAnwenden/endbewertungDurchfuehren) ueberspringen
// fuer solche Pins ihre jeweilige Herzen-Schwelle vollstaendig - der Pin
// laeuft normal durch Bilderkennung/Text-Filter/alle anderen Filter, wird
// in der Durchsicht aber deutlich als "keine Herzen" markiert (siehe
// web.js/public/index.html).
async function herzenSicherstellen(page, conn, kandidaten, einstellungen, log, pruefeAbbruchFn) {
  const mitHerzen = [];
  let herzenDirektAusQuelle = 0;
  let herzenNachgeholt = 0;
  let weiterhinKeineHerzen = 0;
  // Auftrag 2026-11-22: herzenEinzelabfrageAktiv=false (neuer Default) -
  // kostet zwar kein Seitenaufruf-Budget (reiner page.evaluate+fetch), aber
  // durch die feste Drosselung (max. 1 alle ~3-4.5s) massive Wartezeit bei
  // vielen Pins ohne Herzzahl aus der Quelle. Uebersprungen statt abgefragt -
  // eigener Zaehler fuer den Log, getrennt von "trotz Versuch erfolglos".
  let herzenUebersprungen = 0;

  for (const pin of kandidaten) {
    pruefeAbbruchFn?.(); // Punkt 3: diese Schleife kann pro Pin mehrere Sekunden dauern (Einzelabfrage-Drosselung)
    let herzen = pin.herzen;
    if (herzen == null) {
      // Board-Import (2026-12-15): kommt komplett ohne Playwright/Browser
      // aus (RSS-Feed + Bild-CDN, siehe index.js: boardImportDurchfuehren) -
      // es gibt also gar keine Pinterest-Seite, aus der heraus die
      // Einzelabfrage (braucht ein echtes Session-Cookie + eine offene
      // Seite, siehe herzenAbfrageVersuch oben) ueberhaupt laufen koennte.
      // `page` ist fuer quelle='board' deshalb bewusst `null` - direkt
      // ueberspringen, NIE versuchen, page.* hier anzufassen.
      if (pin.quelle === 'board') {
        herzenUebersprungen++;
      } else if (einstellungen.herzenEinzelabfrageAktiv) {
        const reactionCounts = await herzenAbfragen(page, pin.pin_id, log, conn, einstellungen);
        // Drosselung gilt nur fuer tatsaechlich gestellte Einzelabfragen - Pins
        // mit Herz-Zahl direkt aus der Quelle brauchen keine Wartezeit.
        const wartezeit = zufaelligeWartezeit(
          einstellungen.herzenAbfrageWartezeitMs,
          einstellungen.herzenAbfrageWartezeitMs + einstellungen.herzenAbfrageZufallszuschlagMs
        );
        await warte(wartezeit);
        herzen = reactionCounts && typeof reactionCounts['1'] === 'number' ? reactionCounts['1'] : null;
        if (herzen != null) herzenNachgeholt++;
      } else {
        herzenUebersprungen++;
      }
    } else {
      herzenDirektAusQuelle++;
    }

    if (herzen == null) {
      db.keineHerzenSetzen(conn, pin.pin_id);
      weiterhinKeineHerzen++;
      mitHerzen.push({ ...pin, herzen: null, keineHerzen: true });
      continue;
    }
    db.herzenUndPunkteSetzen(conn, pin.pin_id, herzen, null); // punkte bleibt NULL bis Schritt B
    mitHerzen.push({ ...pin, herzen });
  }

  log(
    `[herzen] ${kandidaten.length} geprueft (${herzenDirektAusQuelle}x direkt aus der Quelle, ${herzenNachgeholt}x per Einzelabfrage nachgeholt, ` +
    `${herzenUebersprungen}x Einzelabfrage uebersprungen (Schalter aus), ` +
    `${weiterhinKeineHerzen}x weiterhin keine Herzen ermittelbar - werden trotzdem durchgelassen und markiert).`
  );
  return mitHerzen;
}

// Schritt A (Vorfilter): sprachfrei, nur nach Herzen, INNERHALB eines
// Laufs (lauf_id) - siehe grosser Kommentar oben, warum eine gemeinsame
// Bewertung deutsche Memes benachteiligen wuerde. Vergibt KEINE Punkte,
// nur status=vorgemerkt (oberste vorfilterAnteil-Prozent UND >=
// vorfilterMindestHerzen) oder status=zu_wenig_herzen (Rest). Jeder Pin mit
// Herz-Zahl bekommt seinen Rang + die Laufgroesse gespeichert, unabhaengig
// vom Ergebnis - fuer eine spaetere Auswertung interessant.
//
// Schritt 1.3 (Nutzer-Vorgabe): "wenig Herzen soll nur noch einsortieren,
// nicht mehr hart aussortieren". Per einstellungen.herzenVorfilterAktiv
// (Default jetzt false) abschaltbar - bei false laesst JEDER Pin mit
// ermittelter Herzzahl durch (rang/laufgroesse werden trotzdem gespeichert,
// damit eine spaetere Stufe/Sortierung "wenig Herzen -> weiter hinten"
// einsortieren kann, siehe rang_punkte.json/endbewertung.js). Die alten
// Schwellenwerte (vorfilterAnteil/vorfilterMindestHerzen) bleiben in
// einstellungen.json stehen, fuer ein spaeteres Wiedereinschalten.
//
// aehnlichePinsAnteil bestimmt zusaetzlich, welche vorgemerkten Pins das
// Einsammeln "Aehnlicher Pins" ausloesen (oberste X% des Laufs, ersetzt die
// alte Schwelle "ab 7 Punkten" - die gibt es hier ja nicht mehr).
function vorfilterAnwenden(conn, laufId, mitHerzenRoh, einstellungen, log) {
  // Board-Import (Auftrag 2026-12-15, Punkt 5: "KEIN Herz-Filter ... die
  // habe ich ja selbst ausgesucht"): Pins vom eigenen Board werden VOR
  // jeder Herzen-basierten Einsortierung herausgenommen - unabhaengig
  // davon, ob eine Herzzahl bekannt ist oder nicht (anders als der
  // keineHerzen-Fall unten, der NUR fehlende Herzzahl behandelt, die
  // absolute Mindest-Herzen-Grenze aber weiterhin anwendet). Immer
  // 'wird_geladen', kein Rang, kein "aehnliche Pins"-Trigger - exakt
  // dasselbe additive Muster wie der keineHerzen-Fall direkt darunter.
  const boardPins = mitHerzenRoh.filter((p) => p.quelle === 'board');
  const vorgemerktBoard = [];
  for (const pin of boardPins) {
    db.vorfilterErgebnisSetzen(conn, pin.pin_id, { rang: null, laufgroesse: null, status: 'wird_geladen' });
    vorgemerktBoard.push({ ...pin, rang_im_lauf: null, laufgroesse: null, aehnlicheAusloesen: false });
  }
  if (boardPins.length) log(`[vorfilter] Lauf ${laufId}: ${boardPins.length} Pin(s) vom eigenen Board - kein Herz-Filter, werden ungeprueft heruntergeladen.`);
  const restOhneBoard = mitHerzenRoh.filter((p) => p.quelle !== 'board');

  // Auftrag 2026-11-17 (Schritt 4): Pins ohne ermittelbare Herzzahl
  // (keineHerzen, siehe herzenSicherstellen) ueberspringen die komplette
  // Herzen-basierte Einsortierung hier - sie koennen weder sinnvoll in die
  // Herzen-Rangfolge einsortiert werden (sort() wuerde an null scheitern)
  // noch gegen eine Schwelle geprueft werden, die sie per Definition nicht
  // erfuellen koennen. Werden separat, IMMER als 'wird_geladen' behandelt,
  // OHNE rang_im_lauf/laufgroesse (keine sinnvolle Rangfolge moeglich) und
  // OHNE "aehnliche Pins"-Trigger (kein verlaesslicher Rang zum Beurteilen
  // von "oberste X%"). Die normale Rangfolge/Schwelle fuer alle ANDEREN
  // Pins bleibt dadurch komplett unveraendert (laufgroesse bezieht sich
  // weiterhin nur auf Pins MIT Herzzahl, wie schon immer).
  const mitHerzen = restOhneBoard.filter((p) => !p.keineHerzen);
  const ohneHerzen = restOhneBoard.filter((p) => p.keineHerzen);
  const vorgemerktOhneHerzen = [];
  for (const pin of ohneHerzen) {
    db.vorfilterErgebnisSetzen(conn, pin.pin_id, { rang: null, laufgroesse: null, status: 'wird_geladen' });
    vorgemerktOhneHerzen.push({ ...pin, rang_im_lauf: null, laufgroesse: null, aehnlicheAusloesen: false });
  }
  if (ohneHerzen.length) log(`[vorfilter] Lauf ${laufId}: ${ohneHerzen.length} Pin(s) ohne ermittelbare Herzzahl - werden trotzdem heruntergeladen (keine Herzen-Einsortierung/-Schwelle moeglich, kein "aehnliche Pins"-Trigger).`);

  const laufgroesse = mitHerzen.length;
  if (laufgroesse < einstellungen.vorfilterMindestPins) {
    log(
      `[vorfilter] Lauf ${laufId} unvollstaendig: nur ${laufgroesse} Pins mit Herzzahl ` +
      `(Minimum ${einstellungen.vorfilterMindestPins}) - Vorfilter laeuft trotzdem, aber die Rangfolge ist auf duenner Basis.`
    );
  }

  const vorfilterAktiv = einstellungen.herzenVorfilterAktiv === true;
  const sortiert = [...mitHerzen].sort((a, b) => b.herzen - a.herzen);
  const vorfilterGrenze = Math.floor(laufgroesse * einstellungen.vorfilterAnteil);
  const aehnlicheGrenze = Math.floor(laufgroesse * einstellungen.aehnlichePinsAnteil);

  // Punkt 3 (2026-10-13): fester, sprachfreier Mindest-Herzen-Vorfilter, IMMER
  // aktiv (unabhaengig von herzenVorfilterAktiv oben) - die Sprache steht hier
  // noch nicht fest, deshalb die NIEDRIGERE der beiden Sprach-Grenzen
  // (mindestHerzenDeutsch) verwenden: spart Download+Bilderkennungs-Kosten
  // fuer ohnehin aussichtslose Pins, ohne faelschlich deutsche Memes zu
  // verwerfen (die englische, hoehere Grenze greift erst NACH der
  // Bilderkennung, siehe endbewertung.js, wenn die Sprache bekannt ist).
  let unterAbsoluterUntergrenze = 0;
  const vorgemerkt = [];
  sortiert.forEach((pin, i) => {
    const rang = i + 1; // 1-basiert, 1 = meiste Herzen
    const inOberstenAnteil = i < vorfilterGrenze;
    const genugHerzen = pin.herzen >= einstellungen.vorfilterMindestHerzen;
    const ueberAbsoluterUntergrenze = pin.herzen >= einstellungen.mindestHerzenDeutsch;
    if (!ueberAbsoluterUntergrenze) unterAbsoluterUntergrenze++;
    // 'wird_geladen' statt direkt 'vorgemerkt': der Download passiert erst
    // NACH diesem Aufruf (siehe index.js). Wuerde hier schon 'vorgemerkt'
    // stehen, aber der Sammler wird genau in diesem Moment neu gestartet,
    // bliebe ein Pin ohne dateipfad liegen ("Zombie") - vision.js wuerde ihn
    // nie mehr los. 'vorgemerkt' wird jetzt AUSSCHLIESSLICH gemeinsam mit
    // dateipfad in derselben statusSetzen()-Aktualisierung vergeben (siehe
    // index.js: pinHerunterladenUndFinalisieren).
    const laesstDurch = ueberAbsoluterUntergrenze && (vorfilterAktiv ? (inOberstenAnteil && genugHerzen) : true);
    const status = laesstDurch ? 'wird_geladen' : 'zu_wenig_herzen';
    db.vorfilterErgebnisSetzen(conn, pin.pin_id, { rang, laufgroesse, status });
    if (status === 'wird_geladen') {
      vorgemerkt.push({ ...pin, rang_im_lauf: rang, laufgroesse, aehnlicheAusloesen: i < aehnlicheGrenze });
    }
  });

  log(
    (vorfilterAktiv
      ? `[vorfilter] Lauf ${laufId}: ${laufgroesse} mit Herzzahl, oberste ${Math.round(einstellungen.vorfilterAnteil * 100)}% ` +
        `UND >= ${einstellungen.vorfilterMindestHerzen} Herzen -> ${vorgemerkt.length}x wird_geladen, ` +
        `${laufgroesse - vorgemerkt.length}x zu_wenig_herzen`
      : `[vorfilter] Lauf ${laufId}: ${laufgroesse} mit Herzzahl, Vorfilter deaktiviert (herzenVorfilterAktiv=false) -> alle ${vorgemerkt.length}x wird_geladen (Rang/Laufgroesse nur zur Info gespeichert)`
    ) + ` - davon ${unterAbsoluterUntergrenze}x unter der festen Mindest-Herzen-Grenze (${einstellungen.mindestHerzenDeutsch}, Punkt 3) sofort raus.`
  );
  return [...vorgemerkt, ...vorgemerktOhneHerzen, ...vorgemerktBoard];
}

module.exports = { punkteBerechnen, herzenAbfragen, herzenSicherstellen, vorfilterAnwenden };
