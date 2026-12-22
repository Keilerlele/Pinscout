// index.js - PinScout Hauptschleife (Schritt 1: Sammler).
//
// Seit Umbau Schritt 1.2 KEIN Endlosbetrieb mehr: der Prozess bleibt meiste
// Zeit im Leerlauf (alle ~30s eine Pruefung, kein Browser offen) und wird
// nur durch einen von drei Triggern aktiv: (1) ein wartender Warteschlangen-
// Eintrag (manuelle Einzelsuche ueber die Oberflaeche), (2) der manuelle
// "Jetzt suchen"-Knopf, (3) die taeglich konfigurierte Startzeit
// (sammlerStartUhrzeit). Nach jedem Trigger wird der Browser wieder
// KOMPLETT geschlossen.
//
// Seit Schritt 4 (2026-10-13, siehe taeglichenLaufDurchfuehren): die
// Startseite wird NIE mehr angefragt (Schritt 2, Nutzer-Entscheidung nach
// dem 429-Ursachen-Test - die Startseite war erkennbar staerker geschuetzt
// als Suchseiten). Stattdessen wird bei jedem "grossen" Lauf (Tagesplan/
// manueller Knopf) ERST die Warteschlange, dann die Suchbegriff-Liste
// (laengste nicht gesucht zuerst, begrenzte Scrolls pro Begriff)
// abgearbeitet, bis das Tagesziel erreicht ist. "Aehnliche Pins" wird dabei
// von zugeordneten Memes ausgeloest (neueste Zuordnung zuerst, gekappter
// Anteil), NICHT mehr vom Rang innerhalb einer Suche (die alte, per
// quelleAehnlichePinsAktiv abschaltbare Logik in batchVerarbeiten() bleibt
// als totes Feature bestehen, falls spaeter doch wieder gebraucht). Die
// alte Endlos-Rotation (quellenRotation in quellen.js) bleibt ebenfalls als
// Code stehen, wird aber nirgends mehr aufgerufen.
//
// Beenden nur ueber "pm2 stop pinscout".

const fs = require('fs');
const path = require('path');
const dbMod = require('./src/db');
const { browserStarten, pruefeAngemeldet, geheZuUndPruefen, scrollSchrittZaehlen, PinterestGesperrtError, TageslimitErreichtError } = require('./src/browser');
const { seiteMitschneiden, pinsAusJsonZiehen, pinNormalisieren, warte, zufaelligeWartezeit } = require('./src/mitschnitt');
const { suchUrl, pinDetailUrl, themaFuerBegriff, flacheSucheListe } = require('./src/quellen');
const { herzenSicherstellen, vorfilterAnwenden } = require('./src/pipeline');
const { bildHerunterladenUndHashen, findeDuplikat } = require('./src/bild');
const { rohSpeichern } = require('./src/ablage');
const { log, fehler, durchlaufZusammenfassung } = require('./src/logger');

const konfig = require('./src/konfig'); // config/ + config/lokal/ (2026-12-23)
// Schritt 5 (2026-11-17, PLAN_MORGEN.md): war vorher "const" - jetzt "let",
// damit die Zuweisung weiter unten (direkt nach jedem liveEinstellungen()-
// Aufruf in haupt()s Schleife) den GESAMTEN Modul-weiten Bezeichner
// aktualisiert. Alle ueber 20 Stellen im Code, die bisher die beim Start
// einmalig gecachte Konstante lasen (z.B. vorfilterAnwenden/
// pinHerunterladenUndFinalisieren/aehnlichePinsEinsammelnUndVerarbeiten -
// keine davon bekommt "live" als eigenen Parameter), sehen dadurch ab jetzt
// automatisch den jeweils aktuellen Stand, OHNE dass irgendeine
// Funktionssignatur/jeder Aufrufer einzeln angepasst werden musste.
let einstellungen = konfig.einstellungenLaden();

// Punkt 2 (urspruenglich nur fuer automatikBetrieb/quelleStartseiteAktiv/
// quelleAehnlichePinsAktiv gedacht) - liest IMMER schon die KOMPLETTE Datei
// frisch von der Platte (nicht nur diese drei Felder). Seit Schritt 5 wird
// das Ergebnis zusaetzlich in die Modul-Variable "einstellungen" oben
// zurueckgeschrieben (siehe haupt()), wirkt dadurch jetzt fuer ALLE
// Einstellungen, nicht nur die drei urspruenglich gemeinten.
function liveEinstellungen() {
  try { return konfig.einstellungenLaden(); }
  catch (e) { return einstellungen; }
}

// Schritt 4 (2026-10-13): die Suchbegriff-Liste ist jetzt der Haupt-Workflow
// und wird jederzeit ueber die Oberflaeche bearbeitet (hinzufuegen/
// entfernen/an-aus) - braucht deshalb denselben "immer frisch von der
// Platte lesen"-Mechanismus wie liveEinstellungen() oben, sonst wuerde ein
// neu eingetragener Begriff erst nach einem pm2 restart beruecksichtigt.
function liveBegriffeConfig() {
  try { return konfig.begriffeLaden(); }
  catch (e) { return {}; }
}

// Schritt 4: Suchbegriffe aus der Liste, die am laengsten nicht gesucht
// wurden zuerst (nie gesuchte Begriffe zaehlen als "am laengsten her" und
// stehen damit ganz vorn). begriffeLetzteLaeufe() liefert "zuletzt gesucht
// am" aus der laeufe-Tabelle (siehe db.js) - bewusst NICHT in begriffe.json
// gespeichert, bleibt dadurch mit der Datei selbst unabhaengig synchron.
function naechsteBegriffeNachAlter(conn, begriffeConfigAktuell) {
  const aktive = flacheSucheListe(begriffeConfigAktuell);
  const letzteLaeufe = dbMod.begriffeLetzteLaeufe(conn);
  return aktive
    .map((e) => ({ ...e, zuletztGesuchtAm: letzteLaeufe[e.begriff]?.zuletztGesuchtAm ?? null }))
    .sort((a, b) => {
      if (!a.zuletztGesuchtAm && !b.zuletztGesuchtAm) return 0;
      if (!a.zuletztGesuchtAm) return -1;
      if (!b.zuletztGesuchtAm) return 1;
      return new Date(a.zuletztGesuchtAm) - new Date(b.zuletztGesuchtAm);
    });
}

// Auftrag 2026-11-22 (Punkt 6): gleiche Schwelle wie die "schwach"-Anzeige
// in der Weboberflaeche (public/index.html: begriffIstSchwach()) - mind.
// 100 gesehen UND unter 5% davon angenommen.
function istBegriffSchwach(stat) {
  if (!stat || !stat.gefunden || stat.gefunden < 100) return false;
  return (stat.angenommen / stat.gefunden) < 0.05;
}
// Wie naechsteBegriffeNachAlter() oben, aber als schwach markierte Begriffe
// werden ans Ende sortiert (auch wenn sie laenger nicht gesucht wurden als
// andere) - innerhalb beider Gruppen bleibt die Alters-Sortierung erhalten.
// Eigene, zusaetzliche Funktion statt die bestehende zu aendern (die bleibt
// unveraendert fuer den Fall, dass sie noch woanders ohne Schwach-Sortierung
// gebraucht wird).
// live (optional): wenn suchbegriffWiederholungsTageAktiv (Standard true,
// Auftrag 2026-11-22) NICHT explizit auf false steht, werden Begriffe
// ausgeschlossen, die innerhalb der letzten suchbegriffWiederholungsTage
// (Standard 3) Tage schon gesucht wurden - ersetzt das "von vorne beginnen,
// sobald die Liste durch ist" von Feste Regel 21. Schalter schaltet auf die
// ALTE Logik zurueck (reihenfolge bleibt vollstaendig, keine Tage-Filterung)
// - die bleibt dafuer unveraendert im Code.
function naechsteBegriffeNachAlterMitSchwachZuletzt(conn, begriffeConfigAktuell, live) {
  let reihenfolge = naechsteBegriffeNachAlter(conn, begriffeConfigAktuell);
  if (!live || live.suchbegriffWiederholungsTageAktiv !== false) {
    const tageMs = (live?.suchbegriffWiederholungsTage ?? 3) * 24 * 60 * 60 * 1000;
    const grenze = Date.now() - tageMs;
    reihenfolge = reihenfolge.filter((e) => !e.zuletztGesuchtAm || new Date(e.zuletztGesuchtAm).getTime() < grenze);
  }
  const stats = dbMod.begriffeStatistiken(conn);
  const normal = [], schwach = [];
  for (const e of reihenfolge) {
    (istBegriffSchwach(stats[e.begriff]) ? schwach : normal).push(e);
  }
  return [...normal, ...schwach];
}

// Auftrag 2026-11-22 (Punkt 2, Budget-Aufteilung): selbstausgleichend -
// vergleicht, wie viele Seitenaufrufe HEUTE schon je Quelle verbraucht
// wurden (dbMod.tagesStatistikProQuelle, bereits vorhandene Daten aus
// laeufe), und waehlt die Quelle, deren bisheriger Anteil unter ihrem
// Ziel-Anteil liegt. Ohne bisherige Aktivitaet heute: beliebig 'suche'.
function naechsteQuelleFuerBudget(conn, live) {
  const heute = new Date().toISOString().slice(0, 10);
  const stats = dbMod.tagesStatistikProQuelle(conn).filter((s) => s.tag === heute);
  const verbraucht = (quelle) => stats.find((s) => s.quelle === quelle)?.seitenaufrufe || 0;
  const sucheVerbraucht = verbraucht('suche');
  const kettenVerbraucht = verbraucht('kette');
  const gesamt = sucheVerbraucht + kettenVerbraucht;
  if (gesamt === 0) return 'suche';
  const zielKette = live.budgetAnteilKette ?? 0.5;
  return (kettenVerbraucht / gesamt) < zielKette ? 'kette' : 'suche';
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

// Punkt 5 (2026-10-13, nach dem DRITTEN unkontrollierten Loop-Vorfall):
// allgemeiner Waechter-Fehler, ausgeloest wenn einer der festen Stunden-/
// Minuten-Eimer (siehe db.js: browserStartsZaehlen/laeufeZaehlen/
// fehlerZaehlen) ueberschritten wird - UNABHAENGIG von der jeweiligen
// Ursache. Wird in haupt() GENAUSO wie ein harterStopp behandelt (Sammler
// bleibt stehen), setzt zusaetzlich db.js: waechterAusloesen() - das macht
// den Stopp dauerhaft und DB-gestuetzt (ueberlebt einen pm2-Neustart, kein
// automatisches Wiederanlaufen).
class WaechterError extends Error {}

function laeufeWaechterPruefen(conn, live) {
  const max = live.waechterMaxLaeufeProStunde ?? 20;
  const n = dbMod.laeufeZaehlen(conn);
  if (n > max) throw new WaechterError(`Mehr als ${max} Laeufe in der letzten Stunde (${n}) - moeglicher unkontrollierter Loop.`);
}

// Zaehlt einen Fehler fuer den Minuten-Eimer UND wirft, wenn das Limit
// ueberschritten ist - direkt an jeder Fehlerbehandlungsstelle aufgerufen
// (auch an Stellen, die einen Fehler sonst nur loggen und NICHT weiterwerfen,
// z.B. aehnlichePinsEinsammelnUndVerarbeiten() - sonst wuerde eine schnelle
// Fehlerserie dort den Waechter nie erreichen).
function fehlerWaechterPruefen(conn, live) {
  const max = live.waechterMaxFehlerProMinute ?? 5;
  const n = dbMod.fehlerZaehlen(conn);
  if (n > max) throw new WaechterError(`Mehr als ${max} Fehler in der letzten Minute (${n}) - moeglicher unkontrollierter Loop.`);
}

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

// Auftrag 2026-11-17 (Tagesziel = angenommene Pins, nicht heruntergeladene):
// pinscout-vision laeuft als EIGENER, unabhaengiger Prozess (kein geteilter
// Speicher, siehe CLAUDE.md) - der Sammler kann also nicht direkt wissen,
// wann die Bilderkennung mit den Pins EINES Laufs fertig ist, sondern muss
// das ueber die gemeinsame DB abwarten. Pollt alle 15s, bis kein Pin dieses
// Laufs mehr auf status='vorgemerkt' steht (siehe db.js:
// pinsInBearbeitungFuerLauf - das ist das einzige "noch nicht fertig"-
// Zwischenstadium), hoechstens maxWartenMs (Auftrag: 10 Minuten), danach
// wird trotzdem weitergemacht (Nutzer-Vorgabe) und die bis dahin erreichte
// angenommen-Zahl gilt als Zwischenstand. Bricht wie warteUnterbrechbar bei
// Nutzer-Abbruch/Zeitlimit sofort ab.
//
// Sauberer Alternativweg waere ein eigener Benachrichtigungsmechanismus
// (z.B. eine kleine "Bilderkennung fertig fuer lauf_id X"-Markierung, die
// vision.js selbst setzt) statt reinem Zeit-Polling - das haette den
// Vorteil, nicht auf das naechste visionLeerlaufWartezeitMs/visionBatchGroesse-
// Fenster warten zu muessen. Bewusst NICHT gebaut: Polling ist deutlich
// einfacher (kein neuer Zustand, keine Race Conditions zwischen zwei
// Prozessen beim Setzen/Loeschen der Markierung) und bei max. 10 Minuten
// Wartezeit + 15s-Schritten kein nennenswerter Mehraufwand.
async function warteAufVisionAbschlussFuerLauf(conn, laufId, startZeitpunkt, maxMinuten, maxWartenMs = 600000) {
  const schrittMs = 15000;
  let verstrichenMs = 0;
  while (dbMod.pinsInBearbeitungFuerLauf(conn, laufId) > 0 && verstrichenMs < maxWartenMs) {
    pruefeAbbruch(conn);
    pruefeZeitlimit(startZeitpunkt, maxMinuten);
    await warte(schrittMs);
    verstrichenMs += schrittMs;
  }
  const nochOffen = dbMod.pinsInBearbeitungFuerLauf(conn, laufId);
  if (nochOffen > 0) {
    log(`[start] Lauf ${laufId}: nach ${Math.round(maxWartenMs / 60000)} Minuten Warten sind noch ${nochOffen} Pin(s) nicht von der Bilderkennung fertig bearbeitet - zaehle trotzdem jetzt weiter (Nutzer-Vorgabe).`);
  }
}

// Schritt 1.2: ist die taeglich konfigurierte Startuhrzeit (HH:MM,
// lokale Serverzeit) bereits erreicht? ">=" statt "===", damit ein kurz
// verpasster Moment (Prozess war z.B. gerade in einem anderen Lauf
// beschaeftigt) nicht bis zum naechsten Tag wartet.
// Aufgabe 3 Punkt 1 (2026-10-26, Nutzer-Rueckfrage): der Server laeuft mit
// fester Systemzeitzone Etc/UTC (keine eigene Sommerzeit, siehe
// `timedatectl`). Vorher verglich diese Funktion gegen jetzt.getHours() -
// also UTC-Stunden - wodurch "06:00" in Wahrheit 08:00 deutscher
// Sommerzeit (MESZ, UTC+2) entsprach und seit der Zeitumstellung am
// 25.10. auf 07:00 deutscher Winterzeit (MEZ, UTC+1) gerutscht ist (echt
// nachgestellt: zeitplanErreicht gegen feste UTC-Zeitpunkte vor/nach dem
// 25.10. getestet). Jetzt explizit gegen die Uhrzeit in Europe/Berlin
// verglichen, damit der Tagesplan ganzjaehrig (inkl. kuenftiger
// Zeitumstellungen) zur selben deutschen Uhrzeit startet.
function zeitplanErreicht(startUhrzeit) {
  const teile = String(startUhrzeit || '06:00').split(':').map(Number);
  const [stunde, minute] = [teile[0] || 0, teile[1] || 0];
  const parts = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const jetztStunde = Number(parts.find(p => p.type === 'hour').value);
  const jetztMinute = Number(parts.find(p => p.type === 'minute').value);
  return jetztStunde > stunde || (jetztStunde === stunde && jetztMinute >= minute);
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
    // Neue Duplikat-Regel (2026-12-22): bekanntePhashes enthaelt nur noch
    // sperrende Bilder (db.sperrendePhashes); "aussortiert" sperrt keine
    // Board-Pins (selbst gepinnt).
    // "Trotzdem in die Durchsicht" (Bereich Duplikate): keine Pruefung.
    const vergleich = pin.duplikat_ignorieren ? [] : pin.quelle === 'board' ? bekanntePhashes.filter((b) => b.grund !== 'aussortiert') : bekanntePhashes;
    const duplikatVon = findeDuplikat(hash, vergleich, einstellungen.phashHammingSchwelle);
    if (duplikatVon) {
      const treffer = vergleich.find((b) => b.pin_id === duplikatVon);
      if (pin.quelle === 'board' && treffer && treffer.grund === 'offen' && treffer.quelle !== 'board') {
        dbMod.alsBoardMarkieren(conn, duplikatVon);
      }
      dbMod.statusSetzen(conn, pin.pin_id, 'doppelt', { doppelt_von: duplikatVon });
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
    bekanntePhashes.push({ pin_id: pin.pin_id, phash: hash, grund: 'offen', quelle: pin.quelle });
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
  const bekanntePhashes = dbMod.sperrendePhashes(conn, einstellungen.duplikatSperreTage ?? 21);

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

// ============================================================
// Kettensuche (Auftrag 2026-11-22) - EIN Schritt: Pin-Detailseite oeffnen,
// kettenMaxScrollsProSchritt Scroll-Schuebe, aehnliche Pins einsammeln.
// Schritt 1 (echter Test, 5 von 10 erlaubten Seitenaufrufen) ergab: diese
// Seite liefert NIE reaction_counts (Herzen) direkt mit, anders als die
// normale Suche - nur 'aggregated_pin_data.aggregated_stats.saves' ist bei
// einem Teil der Pins vorhanden. Nutzer-Entscheidung danach: Top-N (Standard
// 25, konfigurierbar) werden NICHT nach saves vorsortiert, sondern in der
// Reihenfolge genommen, wie Pinterest sie liefert (saves ist nicht
// zuverlaessig genug) - NUR diese N werden ueberhaupt gespeichert/
// heruntergeladen (begrenzt die Laufzeit - bei 40-90 Pins pro Schritt waere
// sonst JEDER einzeln an der jetzt wieder aktiven Herz-Einzelabfrage
// vorbeigelaufen, mehrere Minuten pro Schritt). Der naechste Hop wird unter
// diesen N per ECHTER Herzzahl gewaehlt (kommt automatisch aus
// batchVerarbeiten()/herzenSicherstellen(), keine zusaetzliche eigene
// Herzen-Abfrage noetig) - Kandidaten mit 'meme' in Titel/Beschreibung
// werden bevorzugt (kostenlos). Ein Kandidat, der in UNSERER DB schon einen
// Bilderkennungs-Stand OHNE Text hat (status='ohne_text'), wird NICHT als
// Hop gewaehlt (naechstbester stattdessen) - ohne vorhandenen Stand wird
// normal gewaehlt (nicht gewartet). ALLE Top-N-Pins landen ganz normal in
// der Durchsicht (wie jeder andere Fund), nicht nur der gewaehlte Hop.
async function kettenSchrittAusfuehren({ conn, page, pinId, laufId, einstellungen, log, zusatzAbbruchFn }) {
  const gesammelt = [];
  const antwortHandler = async (response) => {
    try {
      const antwortUrl = response.url();
      if (!antwortUrl.includes('/resource/') || !antwortUrl.includes('/get/')) return;
      const contentType = response.headers()['content-type'] || '';
      if (!contentType.includes('json')) return;
      const json = await response.json().catch(() => null);
      if (!json) return;
      gesammelt.push(...pinsAusJsonZiehen(json));
    } catch (e) {
      log(`[kette] Warnung: Antwort konnte nicht ausgewertet werden (${e.message})`);
    }
  };
  page.on('response', antwortHandler);
  try {
    await geheZuUndPruefen(page, pinDetailUrl(pinId), { conn, einstellungen, timeout: 30000 });
    await pruefeAngemeldet(page);
    const scrollSchritte = einstellungen.kettenMaxScrollsProSchritt ?? 1;
    for (let s = 0; s < scrollSchritte; s++) {
      zusatzAbbruchFn?.();
      scrollSchrittZaehlen(conn, einstellungen);
      await page.mouse.wheel(0, 1800 + Math.random() * 800);
      await warte(zufaelligeWartezeit(einstellungen.scrollPauseMinMs, einstellungen.scrollPauseMaxMs));
    }
  } finally {
    page.off('response', antwortHandler);
  }

  const andere = gesammelt.filter((p) => String(p.id) !== String(pinId));
  const topN = andere.slice(0, einstellungen.kettenTopNProSchritt ?? 25);
  const titelHatMeme = {};
  for (const roh of topN) {
    titelHatMeme[String(roh.id)] = /meme/i.test(`${roh.grid_title || ''} ${roh.description || ''}`);
    const pin = pinNormalisieren(roh, 'kette', null, 'unbekannt', laufId);
    if (pin) dbMod.pinEinfuegenFallsNeu(conn, pin);
  }
  if (!topN.length) return { heruntergeladenAnzahl: 0, naechsterPin: null };

  const ergebnis = await batchVerarbeiten({ conn, page, laufId, ebene: 'kette', zusatzAbbruchFn });

  const ids = topN.map((p) => String(p.id));
  const kandidaten = conn.prepare(
    `SELECT pin_id, herzen, status FROM pins WHERE pin_id IN (${ids.map(() => '?').join(',')}) AND herzen IS NOT NULL`
  ).all(...ids).filter((p) => p.status !== 'ohne_text');
  kandidaten.sort((a, b) => ((titelHatMeme[b.pin_id] ? 1 : 0) - (titelHatMeme[a.pin_id] ? 1 : 0)) || (b.herzen - a.herzen));

  return { heruntergeladenAnzahl: ergebnis.heruntergeladenAnzahl, naechsterPin: kandidaten[0]?.pin_id || null };
}

// Beim Start: Pins, deren Download beim letzten Programmlauf unterbrochen
// wurde (status='wird_geladen', z.B. durch pm2 restart mitten im Batch),
// erneut versuchen statt liegen zu lassen - das ist der eigentliche
// Zombie-Fix (vorher wurden solche Pins nie wieder angefasst).
async function unterbrocheneDownloadsFortsetzen(conn) {
  const offene = dbMod.pinsInBearbeitung(conn);
  if (!offene.length) return;
  log(`[start] ${offene.length} unterbrochene(r) Download(s) aus einem frueheren Lauf gefunden - werden erneut versucht.`);
  const bekanntePhashes = dbMod.sperrendePhashes(conn, einstellungen.duplikatSperreTage ?? 21);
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
  // Schritt 4 (2026-10-13): originPin kommt jetzt normalerweise von einem
  // bereits ZUGEORDNETEN Meme (siehe taeglichenLaufDurchfuehren), nicht
  // mehr vom Rang innerhalb einer Suche - rang_im_lauf/laufgroesse fehlen
  // dann (fruehere Version loggte hier faelschlich "Rang undefined/
  // undefined"). Die alte, per quelleAehnlichePinsAktiv abschaltbare
  // Rang-Logik in batchVerarbeiten() liefert rang_im_lauf weiterhin mit,
  // falls sie je reaktiviert wird.
  const rangInfo = originPin.rang_im_lauf != null
    ? ` (gehoert zu den obersten ${Math.round(einstellungen.aehnlichePinsAnteil * 100)}% seines Laufs, Rang ${originPin.rang_im_lauf}/${originPin.laufgroesse})`
    : ' (bereits zugeordnet)';
  log(`[aehnliche] Pin ${originPin.pin_id}${rangInfo} - oeffne Detailseite und sammle aehnliche Pins ein`);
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
  laeufeWaechterPruefen(conn, liveEinstellungen()); // Punkt 5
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
    return { laufId }; // Auftrag 2026-11-17: fuer das Warten auf Bilderkennung + angenommen-Zaehlung beim Aufrufer
  } catch (e) {
    if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError || e instanceof PinterestGesperrtError) {
      dbMod.laufAbschliessen(conn, laufId, 'abgebrochen');
      throw e; // weiterwerfen - Abbruch/Notbremse sollen auch den Hauptdurchlauf sofort stoppen, nicht nur diesen Teil
    }
    log(`[aehnliche] Einsammeln fuer Pin ${originPin.pin_id} fehlgeschlagen (${e.message}) - Hauptdurchlauf laeuft normal weiter.`);
    dbMod.laufAbschliessen(conn, laufId, 'fehler');
    fehlerWaechterPruefen(conn, liveEinstellungen()); // Punkt 5 - dieser Fehler wird sonst NIE weitergeworfen
    return { laufId }; // auch bei einem (nicht weitergeworfenen) Fehler - evtl. haben trotzdem schon einige Pins einen Status bekommen
  }
}

// warteschlangeId gesetzt = dieser Durchlauf wurde vom Nutzer ueber die
// Oberflaeche in die Warteschlange gestellt (TEIL 4/5a) statt aus der
// begriffe.json-Rotation zu stammen - dann wird der Warteschlangen-Eintrag
// mit der lauf_id verknuepft (fuer die Live-Fundzahl, siehe web.js) und am
// Ende auf 'fertig' gesetzt.
async function einenDurchlaufAusfuehren({ conn, page, quelleEintrag, warteschlangeId, zusatzAbbruchFn, maxScrolls }) {
  // Schritt 4 (2026-10-13): Startseite komplett entfernt (siehe Schritt 2) -
  // quelleEintrag.typ ist jetzt immer 'suche', egal ob aus Warteschlange
  // oder Suchbegriff-Liste.
  const quelle = 'suche';
  const suchbegriff = quelleEintrag.begriff;
  const spracheBegriff = quelleEintrag.sprache;
  const url = suchUrl(quelleEintrag.begriff);
  const laufId = neueLaufId(quelle, suchbegriff);
  // Liste liefert thema schon mit (siehe quellen.js: flacheSucheListe) -
  // ein Warteschlangen-Eintrag kennt nur suchbegriff+sprache, deshalb hier
  // nachschlagen (Punkt 4a: "Bei Suchbegriff: ... und Thema").
  const thema = quelleEintrag.thema ?? themaFuerBegriff(liveBegriffeConfig(), suchbegriff);

  dbMod.laufAnlegen(conn, {
    lauf_id: laufId, quelle, suchbegriff, sprache: spracheBegriff, thema,
    ziel_anzahl: einstellungen.zielPinsProDurchlauf, warteschlange_id: warteschlangeId,
  });
  laeufeWaechterPruefen(conn, liveEinstellungen()); // Punkt 5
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
      maxScrolls,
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
    return { ...ergebnis, laufId }; // Auftrag 2026-11-17: laufId zusaetzlich, damit der Aufrufer auf die Bilderkennung warten + angenommen-Anzahl zaehlen kann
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

// Schritt 4 (2026-10-13, ersetzt den alten Startseiten-Tagesplan aus
// Schritt 1.2 komplett - Startseite bleibt per Schritt 2 dauerhaft aus):
// der taegliche (oder manuell angestossene) Such-Lauf. Ablauf (Nutzer-
// Vorgabe): 1) ERST die komplette Warteschlange, in der Reihenfolge des
// Nutzers, OHNE Scroll-Kappung (der Nutzer hat den Begriff bewusst
// einzeln angefordert). 2) Reicht das noch nicht fuer zielAngenommenProTag
// (Auftrag 2026-11-17: zaehlt angenommene Pins in der Durchsicht, nicht
// mehr heruntergeladene - sammlerZielMemesProTag bleibt in den
// Einstellungen stehen, wird aber fuer diese Entscheidung nicht mehr
// gelesen), Suchbegriffe aus der Liste - am laengsten nicht gesuchte zuerst, JEWEILS
// mit maxScrollsProSuchbegriff gekappt, damit nicht ein einziger Begriff
// das ganze Zeitbudget verbraucht, bevor der naechste ueberhaupt drankommt.
// 3) Nach jedem Durchlauf ein kleiner, gekappter Anteil "Aehnliche Pins"
// (siehe evtlAehnlichePinsEinschieben unten).
//
// Notbremse 2a (nach dem echten HTTP-429-Vorfall vom 2026-10-06 eingefuehrt,
// unveraendert uebernommen): ein Durchlauf OHNE einen einzigen
// heruntergeladenen Pin loeste vorher SOFORT den naechsten aus - 26 leere
// Durchlaeufe in 16 Minuten waren die Ursache des Vorfalls. Jetzt: nach
// jedem leeren Durchlauf eine Pause (sammlerLeerBackoffMinuten,
// eskalierend), nach sammlerLeerDurchlaufAbbruch leeren Durchlaeufen IN
// FOLGE wird der Tageslauf sauber beendet statt weiterzumachen.
// nurWarteschlange (Schritt 4): wenn dieser Lauf NUR durch einen einzelnen
// wartenden Warteschlangen-Eintrag ausgeloest wurde (nicht durch den
// Tagesplan/manuellen Knopf), wird NUR die Warteschlange abgearbeitet,
// OHNE danach in die Suchbegriff-Liste weiterzugehen - genau wie vor
// Schritt 4 (Notbremse 2d: die Warteschlange ist von der "1x/Tag"-Grenze
// bewusst ausgenommen, DARF aber deshalb auch nicht nebenbei einen
// kompletten Listen-Durchlauf auslösen, nur weil ein einzelner Begriff
// eingetragen wurde).
// Karteileichen-Fix (2026-12-22): lauf_id der gerade offenen Kette. Endete
// der Tageslauf (Ziel erreicht, Zeitlimit, Fehler, Abbruch) mitten in einer
// Kette, blieb deren laeufe-Zeile fuer immer auf status='laeuft' (28 Stueck
// seit 2026-11-24). Wird jetzt beim Verlassen des Tageslaufs IMMER
// abgeschlossen, siehe taeglichenLaufDurchfuehren() unten.
let offeneKettenLaufId = null;
async function taeglichenLaufDurchfuehren(args) {
  try {
    return await taeglichenLaufDurchfuehrenInnen(args);
  } finally {
    if (offeneKettenLaufId) {
      try { dbMod.laufAbschliessen(args.conn, offeneKettenLaufId, 'fertig', 'tageslauf_beendet'); } catch (_) {}
      offeneKettenLaufId = null;
    }
  }
}
async function taeglichenLaufDurchfuehrenInnen({ conn, page, live, nurWarteschlange }) {
  const startZeitpunkt = Date.now();
  let gesamtHeruntergeladen = 0;
  // Auftrag 2026-11-17: das eigentliche Tagesziel (live.zielAngenommenProTag)
  // zaehlt NICHT mehr heruntergeladene Pins (gesamtHeruntergeladen bleibt nur
  // fuer die bestehende "leerer Durchlauf"-Notbremse/Info-Logs erhalten),
  // sondern wie viele nach ALLEN Filtern wirklich in der Durchsicht
  // ankommen (status='angenommen') - siehe warteAufVisionAbschlussFuerLauf()
  // + die Zaehlung direkt nach jedem Durchlauf unten.
  let gesamtAngenommen = 0;
  // Auftrag 2026-11-22 (Kettensuche): Zustand der aktuell laufenden Kette
  // (null = keine aktive Kette, naechste kettenEinheitAusfuehren()-Ausfuehrung
  // startet eine neue). kettenVerfuegbar wird einmalig false, wenn kein
  // Ketten-Start mehr gefunden wird (sonst wuerde naechsteQuelleFuerBudget()
  // endlos 'kette' waehlen, ohne dass je etwas passiert).
  let ketteState = null;
  let kettenVerfuegbar = true;
  let leerHintereinander = 0;
  let suchDurchlaeufe = 0;
  let aehnlicheDurchlaeufe = 0;
  // Auftrag 2026-11-16: wie viele Suchbegriff-LISTEN-Eintraege (nicht
  // Warteschlange) in Folge auch nach Wiederholung endgueltig gescheitert
  // sind - siehe einenListenEintragMitRetryAbarbeiten() unten.
  let begriffFehlerHintereinander = 0;
  const backoffStufen = live.sammlerLeerBackoffMinuten ?? [5, 15, 60];
  const abbruchSchwelle = live.sammlerLeerDurchlaufAbbruch ?? 3;
  const maxScrollsProBegriff = live.maxScrollsProSuchbegriff ?? 8;
  const aehnlicheMaxAnteil = live.aehnlichePinsAusZugeordnetenAnteil ?? 0.2;

  // Kappung ist eine Approximation ueber die ANZAHL Durchlaeufe, nicht die
  // exakte Seitenaufruf-Zahl (beide Durchlauf-Arten verbrauchen eine
  // vergleichbare Groessenordnung an Seitenaufrufen pro Durchlauf) - fuer
  // "hoechstens ~20% der Seitenaufrufe" reicht das, exakte Zaehlung waere
  // deutlich komplexer fuer denselben praktischen Nutzen.
  // Auftrag 2026-11-17: nach einem Durchlauf auf die (unabhaengig
  // laufende) Bilderkennung warten, dann die seitdem fuer DIESEN lauf_id
  // tatsaechlich angenommenen Pins zu gesamtAngenommen addieren. Gemeinsam
  // genutzt von Suchbegriff-Durchlaeufen UND aehnlichen Pins, damit beide
  // Quellen gleich zum Tagesziel beitragen.
  async function aufBilderkennungWartenUndZaehlen(laufId) {
    if (!laufId) return;
    await warteAufVisionAbschlussFuerLauf(conn, laufId, startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
    gesamtAngenommen += dbMod.angenommenAnzahlFuerLauf(conn, laufId);
  }

  // Auftrag 2026-11-22 (Kettensuche): EIN Schritt (oder Kettenstart, falls
  // gerade keine Kette laeuft). Gibt true zurueck, wenn der Tageslauf normal
  // weitermachen soll (egal ob die Kette selbst beendet wurde - dann beginnt
  // die naechste Ausfuehrung einfach eine neue), false bei einem echten
  // Abbruchgrund (ueber eine geworfene Ausnahme, siehe aussen catch).
  async function kettenEinheitAusfuehren() {
    if (!ketteState) {
      const start = dbMod.naechsterKettenStart(conn);
      if (!start) {
        log('[kette] Kein angenommenes Meme mit Herzen fuer einen neuen Ketten-Start verfuegbar - Kettensuche fuer den Rest dieses Laufs pausiert, normale Suche uebernimmt das Budget.');
        kettenVerfuegbar = false;
        return true;
      }
      const laufId = neueLaufId('kette', null);
      dbMod.laufAnlegen(conn, { lauf_id: laufId, quelle: 'kette', ziel_anzahl: null });
      dbMod.kettenStartBenutztSetzen(conn, start.pin_id);
      ketteState = { pinId: start.pin_id, laufId, schritteOhneErfolg: 0, schritteGesamt: 0 };
      offeneKettenLaufId = laufId;
      log(`[kette] Neue Kette gestartet ab Pin ${start.pin_id} (${start.herzen} Herzen).`);
    }
    const zusatzAbbruchFn = () => pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
    let ergebnis;
    try {
      ergebnis = await kettenSchrittAusfuehren({ conn, page, pinId: ketteState.pinId, laufId: ketteState.laufId, einstellungen: live, log, zusatzAbbruchFn });
    } catch (e) {
      // Fehler im Schritt: Kette sauber als 'fehler' schliessen (vorher blieb
      // sie auf 'laeuft'), dann wie bisher weiterwerfen.
      try { dbMod.laufAbschliessen(conn, ketteState.laufId, 'fehler', 'kettenschritt_fehler'); } catch (_) {}
      offeneKettenLaufId = null;
      ketteState = null;
      throw e;
    }
    ketteState.schritteGesamt++;
    if (ergebnis.heruntergeladenAnzahl > 0) ketteState.schritteOhneErfolg = 0;
    else ketteState.schritteOhneErfolg++;
    await aufBilderkennungWartenUndZaehlen(ketteState.laufId);
    const kettenMaxOhneErfolg = live.kettenMaxSchritteOhneErfolg ?? 3;
    const kettenMax = live.kettenMaxSchritte ?? 15;
    const beenden = !ergebnis.naechsterPin || ketteState.schritteOhneErfolg >= kettenMaxOhneErfolg || ketteState.schritteGesamt >= kettenMax;
    if (beenden) {
      log(`[kette] Kette beendet nach ${ketteState.schritteGesamt} Schritt(en) (${ketteState.schritteOhneErfolg} ohne Erfolg in Folge, naechsterPin=${ergebnis.naechsterPin || '-'}).`);
      dbMod.laufAbschliessen(conn, ketteState.laufId, 'fertig');
      offeneKettenLaufId = null;
      ketteState = null;
    } else {
      ketteState.pinId = ergebnis.naechsterPin;
    }
    return true;
  }

  async function evtlAehnlichePinsEinschieben() {
    while (aehnlicheDurchlaeufe < (suchDurchlaeufe + aehnlicheDurchlaeufe) * aehnlicheMaxAnteil) {
      pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
      const ziel = dbMod.naechsterZugeordneterFuerAehnliche(conn);
      if (!ziel) return; // keine neu zugeordneten Pins (mehr) uebrig
      const aehnlicheErgebnis = await aehnlichePinsEinsammelnUndVerarbeiten({ conn, page, originPin: { pin_id: ziel.pin_id, suchbegriff: ziel.suchbegriff } });
      dbMod.aehnlicheAusgeloestSetzen(conn, ziel.pin_id);
      aehnlicheDurchlaeufe++;
      await aufBilderkennungWartenUndZaehlen(aehnlicheErgebnis?.laufId);
    }
  }

  // Gibt false zurueck, wenn der ganze Tageslauf beendet werden soll
  // (Abbruchschwelle erreicht), sonst true (naechster Eintrag/Begriff).
  async function einenEintragAbarbeiten(quelleEintrag, warteschlangeId, maxScrolls) {
    const ergebnis = await einenDurchlaufAusfuehren({
      conn, page, quelleEintrag, warteschlangeId, maxScrolls,
      zusatzAbbruchFn: () => pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten),
    });
    suchDurchlaeufe++;
    gesamtHeruntergeladen += ergebnis.heruntergeladenAnzahl;
    if (ergebnis.heruntergeladenAnzahl === 0) {
      leerHintereinander++;
      if (leerHintereinander >= abbruchSchwelle) {
        log(`[start] ${leerHintereinander} leere Durchlaeufe in Folge - Tageslauf wird beendet (moegliche Ursachen: Feed gerade leer, Drosselung, Login-Problem). Insgesamt ${gesamtAngenommen}/${live.zielAngenommenProTag ?? 100} in der Durchsicht angekommen (${gesamtHeruntergeladen} heruntergeladen).`);
        dbMod.letztenLaufGrundSetzen(conn, 'feed_leer_oder_blockade_verdacht');
        return false;
      }
      const wartenMin = backoffStufen[Math.min(leerHintereinander - 1, backoffStufen.length - 1)];
      log(`[start] Durchlauf ohne neuen Pin (${leerHintereinander}/${abbruchSchwelle} leer in Folge) - warte ${wartenMin} Minuten vor dem naechsten Versuch.`);
      await warteUnterbrechbar(conn, wartenMin * 60000, startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
    } else {
      leerHintereinander = 0;
    }
    // Erst hier (statt sofort nach dem Durchlauf) warten/zaehlen - der
    // Backoff oben betrifft nur den "0 NEUE Pins gefunden"-Sonderfall, der
    // ohnehin keine Bilderkennung ausloest.
    await aufBilderkennungWartenUndZaehlen(ergebnis.laufId);
    log(`[start] ${gesamtAngenommen}/${live.zielAngenommenProTag ?? 100} in der Durchsicht angekommen (${gesamtHeruntergeladen} heruntergeladen).`);
    await evtlAehnlichePinsEinschieben();
    return true;
  }

  // Auftrag 2026-11-16 (Diagnose siehe CLAUDE.md: gelegentlicher
  // page.goto-Timeout bei der Suchseite, ~20-30%, KEINE Pinterest-Sperre -
  // trat am 14./15.11. je einmal mitten in der Suchbegriff-Liste auf und
  // beendete dabei den KOMPLETTEN restlichen Tageslauf, weil
  // einenDurchlaufAusfuehren() seinen Fehler ungefangen bis hier
  // durchgereicht hat). Macht NUR die Liste (Schritt 2 unten) robust gegen
  // einen einzelnen Fehlschlag - GENAUSO wie die Warteschlange (Schritt 1)
  // es durch haupt()s eigene Wiederanlauf-Schleife bereits ist, die hier
  // bewusst unveraendert bleibt.
  //
  // Pro Begriff: 1 Wiederholungsversuch nach kurzer Pause (20-30s), dann
  // Begriff ueberspringen (persistenter Fehler-Zustand in begriffe_fehler,
  // siehe db.js - NICHT als "zuletzt gesucht" gewertet, begriffeLetzteLaeufe()
  // schliesst status='fehler' seit diesem Auftrag aus). 3 Begriffe
  // HINTEREINANDER endgueltig gescheitert -> Verdacht auf eine leise
  // Blockade, Liste wird fuer heute beendet (wirft einen normalen Error,
  // der ganz regulaer durch den bestehenden Fehler-Pfad in haupt() laeuft -
  // KEIN zweiter, paralleler Zaehler, der dort schon vorhandene
  // fehlerHintereinander/maxFehlerHintereinander-Mechanismus greift dadurch
  // automatisch mit). Echte Blockade-Erkennung (429, PinterestGesperrtError)
  // und alle anderen Abbruch-Bedingungen werden SOFORT weitergeworfen,
  // genau wie bisher - daran aendert sich nichts.
  async function einenListenEintragMitRetryAbarbeiten(eintrag) {
    for (let versuch = 1; versuch <= 2; versuch++) {
      try {
        const weiter = await einenEintragAbarbeiten(
          { typ: 'suche', begriff: eintrag.begriff, sprache: eintrag.sprache, thema: eintrag.thema },
          null,
          maxScrollsProBegriff,
        );
        begriffFehlerHintereinander = 0;
        dbMod.begriffErfolgVermerken(conn, eintrag.begriff);
        return weiter;
      } catch (e) {
        if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError || e instanceof PinterestGesperrtError || e instanceof WaechterError) throw e;
        if (versuch === 1) {
          const wartenMs = zufaelligeWartezeit(20000, 30000);
          log(`[start] Begriff "${eintrag.begriff}" fehlgeschlagen (${e.message}) - ein Wiederholungsversuch in ${Math.round(wartenMs / 1000)}s.`);
          await warteUnterbrechbar(conn, wartenMs, startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
          continue;
        }
        log(`[start] Begriff "${eintrag.begriff}" nach Wiederholung endgueltig gescheitert (${e.message}) - wird fuer heute uebersprungen.`);
        dbMod.begriffFehlerVermerken(conn, eintrag.begriff, e.message);
        begriffFehlerHintereinander++;
        if (begriffFehlerHintereinander >= 3) {
          throw new Error(`3 Suchbegriffe hintereinander fehlgeschlagen (zuletzt "${eintrag.begriff}") - moeglicher leiser Blockade-Verdacht, Suchbegriff-Liste wird fuer heute beendet (keine automatische 24h-Sperre, das bleibt echten 429/Sperr-Erkennungen vorbehalten).`);
        }
        return true; // ueberspringen, naechster Begriff
      }
    }
  }

  try {
    // 1. Warteschlange komplett zuerst, in Nutzer-Reihenfolge - UNABHAENGIG
    // vom Tagesziel (Nutzer-Vorgabe: "zuerst ALLE Eintraege der
    // Warteschlange", das Tagesziel entscheidet erst danach, ob noch die
    // Liste folgt - genau wie vor Schritt 4 bei warteschlangeAbarbeiten()).
    let wartenderEintrag;
    while ((wartenderEintrag = dbMod.warteschlangeNaechsterWartenderEintrag(conn))) {
      pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
      const weiter = await einenEintragAbarbeiten(
        { typ: 'suche', begriff: wartenderEintrag.suchbegriff, sprache: wartenderEintrag.sprache },
        wartenderEintrag.id,
        null, // keine Scroll-Kappung - der Nutzer hat diesen Begriff bewusst einzeln angefordert
      );
      if (!weiter) return;
    }

    // 2. Suchbegriff-Liste, am laengsten nicht gesucht zuerst (schwach
    // markierte zuletzt), gekappte Scrolls. Auftrag 2026-11-17: Tagesziel
    // zaehlt gesamtAngenommen (in der Durchsicht angekommen), nicht mehr
    // gesamtHeruntergeladen - siehe aufBilderkennungWartenUndZaehlen() oben.
    // Auftrag 2026-11-22 (Punkt 6): ist die Liste einmal komplett
    // durchlaufen OHNE dass das Tagesziel erreicht wurde, NICHT beenden,
    // sondern von vorn beginnen (frisch berechnete Alters-Reihenfolge - die
    // gerade bearbeiteten Begriffe sind jetzt automatisch die am laengsten
    // nicht gesuchten). Endet nur noch durch: Tagesziel erreicht (Log nach
    // dem try/catch), eine echte Ausnahme (Zeitlimit/Tageslimit/Abbruch/
    // Blockade, siehe catch unten) oder eine WIRKLICH leere Liste (sofortiger
    // return - dieser Fall wird nie erneut versucht, kein Endlos-Loop
    // moeglich). Die bestehende "leerer Durchlauf"-Notbremse
    // (leerHintereinander >= abbruchSchwelle, siehe einenEintragAbarbeiten)
    // bleibt zusaetzlich bestehen und verhindert ein endloses, voellig
    // unproduktives Wiederholen derselben Begriffe.
    // Auftrag 2026-11-22 (Punkt 2): pro Einheit (ein Suchbegriff ODER ein
    // Kettenschritt) wird live neu entschieden, welche Quelle als naechstes
    // drankommt (naechsteQuelleFuerBudget - selbstausgleichend anhand der
    // heute schon verbrauchten Seitenaufrufe je Quelle). kettensucheAktiv
    // schaltet die Kette komplett ab (dann wie bisher nur Suchbegriffe).
    if (!nurWarteschlange && gesamtAngenommen < (live.zielAngenommenProTag ?? 100)) {
      let reihenfolge = naechsteBegriffeNachAlterMitSchwachZuletzt(conn, liveBegriffeConfig(), live);
      let cursor = 0;
      while (gesamtAngenommen < (live.zielAngenommenProTag ?? 100)) {
        pruefeZeitlimit(startZeitpunkt, live.sammlerMaxLaufzeitMinuten);
        const quelle = (live.kettensucheAktiv !== false && kettenVerfuegbar) ? naechsteQuelleFuerBudget(conn, live) : 'suche';
        if (quelle === 'kette') {
          const weiter = await kettenEinheitAusfuehren();
          if (!weiter) return;
          continue;
        }
        if (cursor >= reihenfolge.length) {
          reihenfolge = naechsteBegriffeNachAlterMitSchwachZuletzt(conn, liveBegriffeConfig(), live);
          cursor = 0;
          if (!reihenfolge.length) {
            log('[start] Warteschlange UND Suchbegriff-Liste sind leer (oder alle Begriffe innerhalb des Wiederholungs-Zeitraums) - nichts mehr zu tun.');
            dbMod.letztenLaufGrundSetzen(conn, 'liste_leer');
            return;
          }
        }
        const eintrag = reihenfolge[cursor++];
        const weiter = await einenListenEintragMitRetryAbarbeiten(eintrag);
        if (!weiter) return;
      }
    }
  } catch (e) {
    if (e instanceof LaufAbgebrochenError || e instanceof TageslimitErreichtError) {
      log(`[start] Lauf beendet (${e.message}) - insgesamt ${gesamtAngenommen}/${live.zielAngenommenProTag ?? 100} in der Durchsicht angekommen (${gesamtHeruntergeladen} heruntergeladen).`);
      // TageslimitErreichtError (hartes Seitenaufruf-Tageslimit, siehe
      // browser.js) extends NICHT LaufAbgebrochenError - zuerst pruefen.
      // ZeitlimitErreichtError (3-Stunden-Laufzeitlimit) extends
      // LaufAbgebrochenError - ebenfalls vor dem generischen Fall pruefen.
      // Alles andere (generisches LaufAbgebrochenError) = echter
      // Nutzer-Klick auf "Abbrechen".
      if (e instanceof TageslimitErreichtError) dbMod.letztenLaufGrundSetzen(conn, 'seitenaufruf_grenze');
      else if (e instanceof ZeitlimitErreichtError) dbMod.letztenLaufGrundSetzen(conn, '3_stunden_limit');
      else dbMod.letztenLaufGrundSetzen(conn, 'nutzer_abbruch');
      return;
    }
    if (e instanceof PinterestGesperrtError) dbMod.letztenLaufGrundSetzen(conn, 'blockade');
    throw e; // echter Fehler ODER PinterestGesperrtError - vom Aufrufer (haupt()) behandelt
  }
  log(`[start] Tagesziel erreicht: ${gesamtAngenommen}/${live.zielAngenommenProTag ?? 100} in der Durchsicht angekommen (${gesamtHeruntergeladen} heruntergeladen).`);
  dbMod.letztenLaufGrundSetzen(conn, 'ziel_erreicht');
}

// ============================================================
// Board-Import (Auftrag 2026-12-15) - eigener, von Suche/Kette komplett
// unabhaengiger Hintergrund-Job: holt in regelmaessigen Abstaenden
// (boardImportIntervallMinuten) die Pins vom eigenen, OEFFENTLICHEN
// Pinterest-Board des Nutzers, KOMPLETT OHNE Login (Nutzer-Vorgabe, um das
// echte Konto nicht durch automatisiertes Verhalten zu gefaehrden).
//
// WICHTIG (echt getestet, nicht geraten - siehe Diagnose vom 2026-12-15):
// die Board-SEITE selbst zeigt einem anonymen Besucher KEINE Pins, nur
// einen Login-Wall ("You are signed out - Sign in to get the best
// experience") - obwohl das Board oeffentlich ist und sein Titel/die
// Pin-Anzahl im Seitentext korrekt erscheinen. Ein normales
// scrollen+mitschneiden wie bei der Suche (urspruenglicher Ansatz) liefert
// deshalb IMMER 0 Pins. Pinterest liefert fuer oeffentliche Boards aber
// weiterhin einen alten RSS-Feed OHNE jede Zugriffsbeschraenkung aus
// (reiner HTTP-GET, kein Browser/Login noetig) - der listet allerdings nur
// die ~26 zuletzt gepinnten Pins (nicht den gesamten Board-Bestand) und
// keine Herzzahlen. Fuer das Originalbild (+ evtl. Herzen, falls Pinterest
// die anonym doch mitliefert) wird dafuer JEDER im Feed neue Pin einzeln
// anonym ueber seine eigene Pin-Detailseite abgerufen - GENAU der Weg, den
// Feste Regel 9 (siehe CLAUDE.md) bereits als anonym funktionierend
// bestaetigt hat (anders als die Board-Seite).
// WICHTIG (echt getestet, zwei Fehlschlaege nacheinander, siehe Git-
// Historie dieses Abschnitts fuer die Diagnose-Details):
// 1. Die Board-SEITE selbst zeigt einem anonymen Besucher KEINE Pins, nur
//    einen Login-Wall - obwohl das Board oeffentlich ist. Normales
//    Scrollen+Mitschneiden (wie bei der Suche) liefert deshalb IMMER 0 Pins.
// 2. Der RSS-Feed des Boards ist zwar oeffentlich (siehe unten), liefert
//    aber nur eine Pinterest-interne "e1_..."-Kurz-ID pro Pin - ein
//    anonymer Besuch von de.pinterest.com/pin/<diese ID>/ kann diese ID
//    NICHT aufloesen und landet (ohne Fehler/Redirect auf die Login-Seite,
//    also von der bestehenden Notbremse unbemerkt) auf der generischen
//    "/ideas/"-Explore-Seite - komplett andere, zufaellige Pins.
// Geloest OHNE jeden Browser: der RSS-Feed selbst (<description>) enthaelt
// bereits eine Bild-URL auf Pinterests oeffentlichem Bild-CDN
// (i.pinimg.com - demselben CDN, von dem bild.js ohnehin JEDES Bild
// herunterlaedt, hier also kein neues Risiko) - nur in niedriger
// "236x"-Aufloesung. Dieselbe URL mit einem anderen Groessen-Segment
// (boardBildUrlAufloesen unten) liefert in aller Regel die Originalgroesse,
// ohne jede Pinterest-Web-App-Anfrage. Herzen liefert der RSS-Feed nicht -
// bleibt null, faellt automatisch auf "keine Herzen" (Feste Regel 18).
// Einschraenkung (bewusst in Kauf genommen, siehe Auftrag/Rueckfrage an den
// Nutzer): der Feed listet nur die ~26 zuletzt gepinnten Pins, nicht den
// gesamten Board-Bestand - fuer laufende neue Pins reicht das.

// Ein <item> im RSS-Feed sieht (echt geprueft) z.B. so aus:
//   <item>
//     <link>https://www.pinterest.com/pin/<id>/</link>
//     <description>&lt;a href="..."&gt;&lt;img src="https://i.pinimg.com/236x/aa/bb/cc/<hash>.jpg"&gt;&lt;/a&gt; </description>
//     <pubDate>...</pubDate>
//   </item>
function boardRssItemsParsen(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(xml))) {
    const block = itemMatch[1];
    const link = block.match(/<link>(.*?)<\/link>/)?.[1];
    const pinId = link?.match(/\/pin\/([^/]+)\/?/)?.[1];
    const thumbUrl = block.match(/&lt;img src=&quot;([^&]+)&quot;/)?.[1];
    if (pinId && thumbUrl) items.push({ pinId, thumbUrl });
  }
  return items;
}

// Echt beobachtet (2026-12-15): derselbe RSS-Aufruf liefert manchmal HTTP
// 404 "Board not found", unabhaengig von Client/Headers (ein direkt
// danach wiederholter curl/fetch gegen EXAKT dieselbe URL lief problemlos
// durch) - dieselbe Art gelegentlicher Pinterest-Flakiness wie beim
// page.goto in Feste Regel 16 (CLAUDE.md), kein echter Block. Deshalb EIN
// Wiederholungsversuch nach kurzer Pause, gleiches Prinzip wie
// einenListenEintragMitRetryAbarbeiten().
async function boardRssEinmalLaden(rssUrl) {
  const antwort = await fetch(rssUrl, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36' },
  });
  if (!antwort.ok) throw new Error(`RSS-Feed nicht erreichbar (HTTP ${antwort.status}) bei ${rssUrl}`);
  return antwort.text();
}

async function boardRssLaden(boardUrl, log) {
  // Der RSS-Feed wird nur unter "www." ausgeliefert, nicht unter "de." (echt
  // getestet) - Pfad aus der konfigurierten (evtl. de.pinterest.com-)URL
  // uebernehmen, Host fest auf www. setzen.
  const pfad = new URL(boardUrl).pathname.replace(/\/+$/, '');
  const rssUrl = `https://www.pinterest.com${pfad}.rss`;
  let xml;
  try {
    xml = await boardRssEinmalLaden(rssUrl);
  } catch (e) {
    log(`[board-import] RSS-Feed-Versuch 1 fehlgeschlagen (${e.message}) - ein Wiederholungsversuch.`);
    await warte(10000);
    xml = await boardRssEinmalLaden(rssUrl);
  }
  const items = boardRssItemsParsen(xml);
  log(`[board-import] RSS-Feed gelesen (${rssUrl}): ${items.length} Pin(s) gelistet.`);
  return items;
}

// Versucht, aus der kleinen RSS-Vorschau-URL (immer "236x", echt geprueft)
// eine groessere Aufloesung desselben Bildes zu bekommen - reine
// HEAD-Anfragen an i.pinimg.com (oeffentliches CDN, kein Login/Browser
// noetig). Nicht jede Groesse existiert fuer jedes Bild (echt getestet: ein
// Bild lieferte bei "originals" HTTP 403) - deshalb eine Prioritaetsliste,
// mit der kleinen Vorschau selbst als letzter, garantiert funktionierender
// Rueckfall.
const BOARD_BILD_GROESSEN_PRIORITAET = ['originals', '736x', '564x', '474x'];
async function boardBildUrlAufloesen(thumbUrl, log) {
  for (const groesse of BOARD_BILD_GROESSEN_PRIORITAET) {
    const kandidat = thumbUrl.replace(/\/\d+x\//, `/${groesse}/`);
    try {
      const r = await fetch(kandidat, { method: 'HEAD' });
      if (r.ok) return kandidat;
    } catch (e) { /* naechste Groesse versuchen */ }
  }
  log(`[board-import] Keine groessere Aufloesung gefunden fuer ${thumbUrl} - nutze die kleine RSS-Vorschau.`);
  return thumbUrl;
}

// ============================================================
// Board ANGEMELDET lesen (2026-12-22, Nutzer-Vorgabe "bitte alle Memes"):
// Der RSS-Feed liefert nur die ~25 neuesten Pins - wer mehr pinnt, verliert
// den Rest. Deshalb oeffnet der Import jetzt das Board mit den Cookies (rein
// lesend: kein Klick, kein Merken), scrollt es durch und schneidet die
// Pin-Daten mit (gleiches Prinzip wie die Suche). Beim ersten Mal bzw. alle
// boardVollLesenTage Tage wird das ganze Board gelesen, sonst nur bis
// boardScrollsOhneNeues Scrolls hintereinander nichts Neues mehr kommt.
// Jeder Scroll zaehlt wie ein Seitenaufruf gegen das Tageslimit. Scheitert
// das (Cookies abgelaufen, Tageslimit, Fehler), laeuft der Import wie
// bisher nur ueber den RSS-Feed weiter. Ein Sperrverdacht (429) setzt wie
// ueberall die 24h-Pause.
//
// Welche Pins gehoeren zum Board? Die Board-Seite laedt unten auch fremde
// "Mehr Ideen"-Pins nach. Genommen wird ein Pin nur, wenn sein board.url zum
// Board-Pfad passt, ODER (falls Pinterest kein board-Feld mitliefert) wenn er
// aus einer BoardFeedResource-Antwort stammt.
// NICHT gegen echtes Pinterest getestet (Projektregel) - nur mit Testdaten.
function boardPfadNormalisieren(u) {
  try { return decodeURIComponent(new URL(u, 'https://de.pinterest.com').pathname).replace(/\/+$/, '').toLowerCase(); }
  catch { return String(u || '').replace(/\/+$/, '').toLowerCase(); }
}
function boardPinsAusJson(json, boardPfad, ausBoardFeed) {
  const raus = [];
  for (const roh of pinsAusJsonZiehen(json)) {
    const bUrl = roh.board && roh.board.url;
    const passt = bUrl ? boardPfadNormalisieren(bUrl) === boardPfad : ausBoardFeed;
    if (passt) raus.push(roh);
  }
  return raus;
}

async function boardMitBrowserLesen(conn, live, boardUrl, istSchonBekanntFn) {
  const boardPfad = boardPfadNormalisieren(boardUrl);
  const url = `https://de.pinterest.com${new URL(boardUrl).pathname}`;
  const vollLesen = dbMod.boardVollLesenFaellig(conn, live);
  const boardEinst = { ...live, zugriffFuer: 'board' }; // darf die Board-Reserve nutzen (browser.js: tageslimitFuer)
  const maxScrolls = live.boardMaxScrolls ?? 40;
  const stoppNach = vollLesen ? 4 : (live.boardScrollsOhneNeues ?? 2);
  const gefunden = new Map(); // pin_id -> pin (normalisiert)
  let neueImLetztenSchritt = 0;
  const aufnehmen = (roh) => {
    const id = String(roh.id);
    if (gefunden.has(id)) return;
    const pin = pinNormalisieren(roh, 'board', null, null, null);
    if (!pin || pin.ist_promoted) return;
    gefunden.set(id, pin);
    if (!istSchonBekanntFn(id)) neueImLetztenSchritt++;
  };
  const { browser, page } = await browserStarten();
  try {
    page.on('response', async (response) => {
      try {
        const u = response.url();
        if (!u.includes('/resource/') || !u.includes('/get/')) return;
        if (!(response.headers()['content-type'] || '').includes('json')) return;
        const json = await response.json().catch(() => null);
        if (json) for (const roh of boardPinsAusJson(json, boardPfad, u.includes('BoardFeedResource'))) aufnehmen(roh);
      } catch (_) { /* einzelne Antwort unlesbar - egal */ }
    });
    await geheZuUndPruefen(page, url, { conn, einstellungen: boardEinst, timeout: 30000 });
    // Die ersten Pins stecken im HTML (Server-Rendering), nicht in einer XHR.
    const eingebettet = await page.evaluate(() => {
      const raus = [];
      for (const el of document.querySelectorAll('script[type="application/json"]')) {
        if (!/^__PWS/.test(el.id || '')) continue;
        try { raus.push(JSON.parse(el.textContent)); } catch (_) {}
      }
      return raus;
    }).catch(() => []);
    for (const json of eingebettet) for (const roh of boardPinsAusJson(json, boardPfad, false)) aufnehmen(roh);

    let ohneNeues = 0;
    let ohneZuwachs = 0;
    let limitErreicht = false;
    for (let i = 0; i < maxScrolls && ohneNeues < stoppNach && ohneZuwachs < 4; i++) {
      neueImLetztenSchritt = 0;
      const vorher = gefunden.size;
      try {
        scrollSchrittZaehlen(conn, boardEinst);
      } catch (e) {
        if (!(e instanceof TageslimitErreichtError)) throw e;
        limitErreicht = true; // bis hierher gelesene Pins behalten, komplettes Lesen bleibt faellig
        break;
      }
      await page.mouse.wheel(0, 1800 + Math.random() * 800);
      await warte(zufaelligeWartezeit(live.scrollPauseMinMs ?? 2500, live.scrollPauseMaxMs ?? 4500));
      ohneNeues = neueImLetztenSchritt ? 0 : ohneNeues + 1;
      ohneZuwachs = gefunden.size > vorher ? 0 : ohneZuwachs + 1; // Ende des Boards
    }
    if (vollLesen && gefunden.size && !limitErreicht) dbMod.boardVollGelesenSetzen(conn);
    log(`[board-import] Board angemeldet gelesen (${vollLesen ? 'komplett' : 'nur Neuestes'}): ${gefunden.size} Pin(s).`);
    return { pins: [...gefunden.values()], vollLesen, limitErreicht };
  } finally {
    await browser.close().catch(() => {});
  }
}

// EIN Durchlauf: RSS-Feed lesen, pro neuem Pin die groesste erreichbare
// Bild-Aufloesung aufloesen, dieselbe batchVerarbeiten()-Pipeline wie jede
// andere Quelle fuer Download+Dedupe (Herzen/Text-Filter werden darin fuer
// quelle='board' bewusst uebersprungen, siehe pipeline.js/endbewertung.js/
// vision.js). KEIN Playwright/Browser in diesem gesamten Pfad - nur
// RSS-Feed (pinterest.com) + Bild-CDN (i.pinimg.com), siehe Kommentar oben.
// Setzt den Zeitstempel IMMER am Ende (auch bei einem Fehler) - siehe
// boardImportSchleife fuer den Grund (Punkt 6: nicht im Minutentakt gegen
// ein dauerhaft nicht erreichbares Board haemmern).
async function boardImportDurchfuehren(conn, live) {
  const url = live.boardUrl;
  if (!url) {
    log('[board-import] config/einstellungen.json: boardUrl ist noch nicht gesetzt - uebersprungen.');
    dbMod.boardImportStatusSetzen(conn, 'fehler: keine Board-Adresse eingestellt');
    dbMod.boardImportZeitpunktSetzen(conn);
    return;
  }
  einstellungen = live; // siehe Kommentar oben bei "let einstellungen" - batchVerarbeiten/pinHerunterladenUndFinalisieren lesen diesen Modul-Bezeichner
  // 2026-12-22: zuerst angemeldet das ganze Board lesen, RSS-Feed nur noch
  // als Ergaenzung/Rueckfall (siehe boardMitBrowserLesen).
  let browserPins = [];
  let browserHinweis = '';
  if (live.boardMitLoginLesen !== false) {
    try {
      const r = await boardMitBrowserLesen(conn, live, url, (id) => dbMod.pinExistiert(conn, id));
      browserPins = r.pins;
      if (r.limitErreicht) browserHinweis = ' (Tageslimit erreicht - Board nur teilweise gelesen)';
    } catch (e) {
      if (e instanceof PinterestGesperrtError) {
        const stunden = live.sperrstundenBeiVerdacht ?? 24;
        dbMod.pinterestSperren(conn, stunden * 60, e.message);
        fehler(`[board-import] Sperrverdacht: ${e.message} - Pinterest-Zugriff ${stunden} h pausiert, Import nur ueber RSS.`);
        browserHinweis = ' (Pinterest-Sperrverdacht - nur RSS gelesen)';
      } else if (e instanceof TageslimitErreichtError) {
        browserHinweis = ' (Tageslimit erreicht - nur die neuesten ~25 gelesen)';
      } else if (/Anmeldeseite|Cookies/i.test(e.message)) {
        browserHinweis = ' (Cookies abgelaufen - nur die neuesten ~25 gelesen)';
      } else {
        browserHinweis = ` (Board-Seite nicht lesbar: ${e.message} - nur die neuesten ~25 gelesen)`;
      }
      fehler(`[board-import] Angemeldetes Lesen fehlgeschlagen: ${e.message}`);
    }
  }
  let items = [];
  try {
    items = await boardRssLaden(url, log);
  } catch (e) {
    if (!browserPins.length) {
      fehler(`[board-import] RSS-Feed fehlgeschlagen: ${e.message}`);
      dbMod.boardImportStatusSetzen(conn, `fehler: Board nicht erreichbar (${e.message})${browserHinweis}`);
      dbMod.boardImportZeitpunktSetzen(conn);
      return;
    }
    log(`[board-import] RSS-Feed fehlgeschlagen (${e.message}) - reicht, Board wurde angemeldet gelesen.`);
  }
  const ausBrowser = new Set(browserPins.map((p) => p.pin_id));
  const rssNurDort = items.filter((it) => !ausBrowser.has(String(it.pinId)));
  const gesamtGesehen = browserPins.length + rssNurDort.length;

  let uebernommen = 0;
  let wiederaufgenommen = 0;
  let schonBenutzt = 0;
  const laufId = neueLaufId('board', null);
  let laufAngelegt = false;
  const laufSicherstellen = () => {
    if (laufAngelegt) return;
    dbMod.laufAnlegen(conn, {
      lauf_id: laufId, quelle: 'board', suchbegriff: null, sprache: null, thema: null,
      ursprung_beschreibung: url, ziel_anzahl: gesamtGesehen,
    });
    laufAngelegt = true;
  };
  // Ein Pin aufnehmen: neu -> einfuegen; bekannt -> neue Regel
  // (dbMod.boardPinBekanntBehandeln: verworfene kommen wieder, benutzte nicht).
  const aufnehmen = (pin) => {
    if (!dbMod.pinExistiert(conn, pin.pin_id)) {
      laufSicherstellen();
      if (dbMod.pinEinfuegenFallsNeu(conn, { ...pin, lauf_id: laufId })) uebernommen++;
      return;
    }
    laufSicherstellen();
    const ergebnis = dbMod.boardPinBekanntBehandeln(conn, { ...pin, lauf_id: laufId });
    if (ergebnis === 'neu') wiederaufgenommen++;
    else if (ergebnis === 'benutzt') schonBenutzt++;
  };
  try {
    for (const pin of browserPins) {
      pruefeAbbruch(conn);
      if (pin.ist_video) continue;
      aufnehmen({ ...pin, quelle: 'board', suchbegriff: null, sprache_begriff: null, ist_promoted: 0 });
    }
    for (const eintrag of rssNurDort) {
      pruefeAbbruch(conn);
      // Bekannter Pin, der nicht wieder aufgenommen wird: kein Bild aufloesen,
      // nur ggf. als "von dir" markieren.
      if (dbMod.pinExistiert(conn, eintrag.pinId) && !dbMod.boardPinWuerdeWiederaufgenommen(conn, String(eintrag.pinId))) {
        const erg = dbMod.boardPinBekanntBehandeln(conn, { pin_id: String(eintrag.pinId), lauf_id: laufId });
        if (erg === 'benutzt') schonBenutzt++;
        continue;
      }
      const bildUrl = await boardBildUrlAufloesen(eintrag.thumbUrl, log);
      aufnehmen({
        pin_id: String(eintrag.pinId), quelle: 'board', suchbegriff: null, sprache_begriff: null,
        bild_url: bildUrl, breite: null, hoehe: null, saves: null, repins: null,
        herzen: null, beschreibung: null, ist_video: 0, ist_promoted: 0,
      });
    }
    if (!uebernommen && !wiederaufgenommen) {
      if (laufAngelegt) dbMod.laufAbschliessen(conn, laufId, 'fertig');
      log(`[board-import] ${gesamtGesehen} Pin(s) gesehen, nichts Neues (${schonBenutzt} schon benutzt).`);
      dbMod.boardImportStatusSetzen(conn, `fertig: nichts Neues (${gesamtGesehen} Pins gelesen, ${schonBenutzt} schon benutzt)${browserHinweis}`);
      return;
    }
    log(`[board-import] ${uebernommen} neue + ${wiederaufgenommen} wieder aufgenommene Pin(s) (${gesamtGesehen} gelesen).`);
    // page:null - fuer quelle='board' NIE dereferenziert (siehe pipeline.js:
    // herzenSicherstellen, ueberspringt die Einzelabfrage fuer board-Pins
    // VOR jedem page-Zugriff), batchVerarbeiten braucht hier also keinen
    // echten Browser.
    const ergebnis = await batchVerarbeiten({ conn, page: null, laufId, ebene: 'board' });
    dbMod.laufAbschliessen(conn, laufId, 'fertig');
    log(
      `[board-import] Fertig: ${uebernommen} neue Pin(s) uebernommen, ` +
      `${ergebnis.heruntergeladenAnzahl} heruntergeladen (${ergebnis.doppeltAnzahl} Duplikate).`
    );
    dbMod.boardImportStatusSetzen(conn, `fertig: ${gesamtGesehen} Pins gelesen, ${ergebnis.heruntergeladenAnzahl} neu geholt${wiederaufgenommen ? ` (davon bis zu ${wiederaufgenommen} frueher verworfene)` : ''}, ${ergebnis.doppeltAnzahl} Duplikat(e) - Bilderkennung laeuft, danach unter "Von dir"${browserHinweis}`);
  } catch (e) {
    if (laufAngelegt) { try { dbMod.laufAbschliessen(conn, laufId, 'fehler'); } catch (_) {} }
    // Punkt 6 (Auftrag): klare Fehlermeldung, kein Absturz des Prozesses -
    // der naechste Versuch kommt planmaessig beim naechsten Intervall.
    fehler(`[board-import] Fehlgeschlagen: ${e.message} - naechster Versuch erst wieder in ${live.boardImportIntervallMinuten ?? 30} Minuten (kein sofortiger Retry).`);
    dbMod.boardImportStatusSetzen(conn, `fehler: ${e.message}`);
  } finally {
    // IMMER setzen, auch bei Fehler - verhindert, dass ein dauerhaft nicht
    // erreichbares Board (falsche URL, Pinterest blockt) im Minutentakt
    // erneut versucht wird (Punkt 6: "nicht in einer Schleife haemmern").
    dbMod.boardImportZeitpunktSetzen(conn);
  }
}

// Eigene Endlos-Schleife, UNABHAENGIG von haupt() - eigene DB-Verbindung
// (gleiches Muster wie vision.js: ein eigener Prozess waere hier
// uebertrieben, ein eigener async-Loop im selben Prozess reicht; da
// Node/better-sqlite3 synchron zwischen den awaits laeuft, kollidieren
// beide Schleifen nicht). Pruefung nur einmal pro Minute (billig, kein
// Browser dabei) - der eigentliche ~30-Minuten-Rhythmus kommt aus dem in
// der DB gespeicherten Zeitstempel (siehe boardImportDurchfuehren), nicht
// aus dem Schleifen-Intervall selbst - ueberlebt dadurch auch einen
// pm2-Neustart, ohne gleich wieder sofort loszulaufen.
async function boardImportSchleife() {
  const conn = dbMod.oeffneDatenbank();
  log('[board-import] Hintergrund-Job gestartet (eigener, von Suche/Kette unabhaengiger Rhythmus).');
  // Ein beim letzten Prozessende haengengebliebenes "laeuft" wuerde den Knopf
  // sonst dauerhaft sperren (409 "laeuft bereits").
  if (dbMod.boardImportStatus(conn).status === 'laeuft') dbMod.boardImportStatusSetzen(conn, 'fehler: unterbrochen (Neustart) - bitte nochmal klicken');
  let letzteAutoPruefung = 0;
  while (true) {
    // 2026-12-22: alle 5s nach einem Knopfdruck schauen (billiger DB-Lesezugriff),
    // die Automatik selbst wird weiterhin nur einmal pro Minute geprueft.
    await warte(5000);
    try {
      const live = liveEinstellungen();
      // Knopf "Board jetzt abholen" (Nutzer-Vorgabe 2026-12-22): laeuft sofort,
      // unabhaengig vom Intervall und vom Schleifenwaechter. Seit dem Abend
      // des 22.12. oeffnet er dabei EINEN Browser (Board angemeldet lesen,
      // siehe boardMitBrowserLesen) - Tageslimit/Sperre gelten dort wie
      // ueberall. Eine aktive Pinterest-Sperre verhindert den Start.
      // Bereich "Duplikate": "Trotzdem in die Durchsicht" geklickt (2026-12-22)
      // - nur Bild-CDN, kein Seitenaufruf.
      for (const pin of dbMod.pinsDuplikatIgnorierenOffen(conn)) {
        if (dbMod.pinterestSperrStatus(conn).gesperrt) break;
        const erg = await pinHerunterladenUndFinalisieren(conn, pin, [], log);
        if (!erg.ok) break; // Download klappt gerade nicht - naechste Runde
        log(`[duplikate] Pin ${pin.pin_id} trotz Duplikat in die Durchsicht geholt.`);
      }
      if (dbMod.boardImportAnforderungAbholen(conn)) {
        if (dbMod.pinterestSperrStatus(conn).gesperrt) {
          dbMod.boardImportStatusSetzen(conn, 'nicht gestartet: Pinterest-Zugriff ist gesperrt');
          continue;
        }
        dbMod.boardImportStatusSetzen(conn, 'laeuft');
        await boardImportDurchfuehren(conn, live);
        continue;
      }
      if (Date.now() - letzteAutoPruefung < 60000) continue;
      letzteAutoPruefung = Date.now();
      // Automatik nur noch, wenn ausdruecklich eingeschaltet (Nutzer-Vorgabe
      // 2026-12-22: "nur noch ueber den Knopf") - Standard aus.
      if (live.boardImportAutomatisch !== true) continue;
      if (live.boardImportAktiv === false) continue;
      // Dieselbe Notbremse wie der normale Sammler, defensiv auch hier
      // beachtet - obwohl dieser Pfad selbst keinen einzigen
      // page.goto()/Seitenaufruf gegen die Pinterest-Web-App macht (siehe
      // boardImportDurchfuehren: nur RSS-Feed + Bild-CDN), zaehlt ein
      // ausgeloester Waechter/eine aktive Sperre als genereller
      // "im Zweifel nichts automatisiert tun"-Hinweis.
      if (dbMod.waechterStatus(conn).ausgeloest) continue;
      if (dbMod.pinterestSperrStatus(conn).gesperrt) continue;
      const intervallMs = (live.boardImportIntervallMinuten ?? 30) * 60000;
      const zuletzt = dbMod.letzterBoardImportAm(conn);
      if (zuletzt && (Date.now() - new Date(zuletzt).getTime()) < intervallMs) continue;
      await boardImportDurchfuehren(conn, live);
    } catch (e) {
      // Ein Bug hier soll NICHT den ganzen Sammler (haupt()) mitreissen -
      // siehe Aufruf ganz unten: bewusst kein process.exit(1).
      fehler(`[board-import] Unerwarteter Fehler im Hintergrund-Job: ${e.message} - naechster Versuch beim naechsten planmaessigen Check.`);
    }
  }
}

async function haupt() {
  log('PinScout startet...');
  const conn = dbMod.oeffneDatenbank();
  log(`Datenbank geoeffnet: ${dbMod.DB_PFAD}`);
  dbMod.abbruchZuruecksetzen(conn); // sauberer Start - ein evtl. von einem harten Absturz noch offener Abbruch-Wunsch verfaellt
  // Karteileichen-Fix (2026-12-22): seit Stunden "laufende" Laeufe schliessen.
  try {
    const n = dbMod.verwaisteLaeufeAbschliessen(conn, 6);
    if (n) log(`[start] ${n} verwaiste Durchlauf-Eintraege (seit >6h auf 'laeuft') als 'fehler'/verwaist abgeschlossen.`);
  } catch (e) { fehler(`[start] Verwaiste Laeufe konnten nicht abgeschlossen werden: ${e.message}`); }

  // Schritt 1.2: kein dauerhaft offener Browser mehr. Stattdessen alle ~30s
  // pruefen, ob einer von drei Trigger-Faellen vorliegt (Warteschlange,
  // manueller Knopf, Tagesplan) - nur DANN einen Browser oeffnen, den Lauf
  // fahren und ihn danach wieder KOMPLETT schliessen (Nutzer-Vorgabe). Im
  // Leerlauf (die meiste Zeit des Tages) verbraucht der Prozess so praktisch
  // keine Ressourcen.
  let fehlerHintereinander = 0;
  let unterbrocheneDownloadsErledigt = false;
  let sperrGemeldet = false;
  let waechterGemeldet = false;
  let tageslimitGemeldet = false; // Auftrag 2026-11-22
  while (true) {
    // Punkt 5 (2026-10-13, nach dem DRITTEN unkontrollierten Loop-Vorfall):
    // UNBEDINGTE Mindestpause in JEDER Runde, vor jeder Bedingung - egal
    // welcher Zweig gleich genommen wird. Verhindert, dass eine KUENFTIGE
    // Logik-Luecke (wie der Vorfall mit istHeutigerSammlerLaufSchonGestartet()
    // oben) jemals zu einer Pause von 0ms zwischen zwei Runden fuehren kann.
    await warte(liveEinstellungen().mindestSchleifenpauseMs ?? 3000);

    // Waechter bereits ausgeloest (zu viele Browser-Starts/Laeufe/Fehler)?
    // Dauerhafter Stillstand, DB-gestuetzt (ueberlebt pm2-Neustart) - kein
    // automatisches Wiederanlaufen, nur explizit per Oberflaeche.
    const waechter = dbMod.waechterStatus(conn);
    if (waechter.ausgeloest) {
      if (!waechterGemeldet) {
        fehler(`[waechter] Sammler angehalten (${waechter.zeitpunkt}): ${waechter.grund} Kein automatischer Neustart - erst in der Oberflaeche zuruecksetzen.`);
        waechterGemeldet = true;
      }
      continue;
    }
    waechterGemeldet = false;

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

    // Auftrag 2026-11-22: VOR jedem Browser-Start pruefen, ob das
    // Seitenaufruf-Tageslimit schon erreicht ist - sonst wird (frueher
    // live reproduziert, 22.11. ab 11:32 Uhr) jeder wartende
    // Warteschlangen-Eintrag im Minutentakt angefasst, obwohl von
    // vornherein feststeht, dass er sofort wieder abbricht. Reiner
    // Lesezugriff (seitenaufrufeHeute(), zaehlt nicht mit) - kein Browser,
    // keine Pinterest-Anfrage, der wartende Eintrag bleibt dabei
    // UNVERAENDERT in der Warteschlange stehen (Punkt 3: wird NICHT als
    // abgebrochen verbucht). Loest sich von selbst an der naechsten
    // Kalendertag-Grenze (seitenaufrufeHeute() resettet dort automatisch).
    const tageslimitEinst = liveEinstellungen();
    const boardReserve = dbMod.boardReserveOffen(conn, tageslimitEinst); // bleibt fuer "Board jetzt abholen" frei
    const tageslimitMax = (tageslimitEinst.sammlerMaxSeitenaufrufeProTag ?? 300) - boardReserve;
    const tageslimitStand = dbMod.seitenaufrufeHeute(conn);
    if (tageslimitStand >= tageslimitMax) {
      if (!tageslimitGemeldet) {
        log(`[notbremse] Seitenaufruf-Tageslimit erreicht (${tageslimitStand}/${tageslimitMax}, zusaetzlich ${boardReserve} fuers Board reserviert) - keine weiteren Seitenaufrufe heute, Sammler pausiert bis zum naechsten Kalendertag. Wartende Warteschlangen-Eintraege bleiben erhalten.`);
        tageslimitGemeldet = true;
      }
      await warte(30000);
      continue;
    }
    if (tageslimitGemeldet) {
      log('[notbremse] Wieder Seitenaufrufe frei (neuer Tag oder Board-Reserve nicht mehr noetig), Sammler nimmt den Betrieb wieder auf.');
      tageslimitGemeldet = false;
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
    // Schritt 5: schreibt den frischen Stand in die Modul-Variable zurueck -
    // ab hier (bis zum naechsten Durchlauf dieser Schleife, spaetestens nach
    // mindestSchleifenpauseMs) sehen ALLE Code-Stellen, die "einstellungen"
    // lesen, diesen aktuellen Stand, nicht nur die paar, die "live" selbst
    // als Parameter bekommen.
    einstellungen = live;
    const wartenderEintrag = dbMod.warteschlangeNaechsterWartenderEintrag(conn);
    const manuellAngefordert = dbMod.istManuellerStartAngefordert(conn);
    // Notbremse 2d: "max. 1 (grosser) Tageslauf pro Tag (+ manuelle Starts
    // zaehlen mit)". Ein einzelner wartender Warteschlangen-Eintrag ist
    // davon AUSGENOMMEN (wie schon vor Schritt 4) - loest IMMER sofort einen
    // Lauf aus, aber NUR fuer die Warteschlange, OHNE danach in die
    // Suchbegriff-Liste weiterzugehen (siehe taeglichenLaufDurchfuehren:
    // nurWarteschlange), sonst waere die Warteschlange an Tagen mit bereits
    // gelaufenem Tagesplan nutzlos.
    const heuteSchonGelaufen = dbMod.istHeutigerSammlerLaufSchonGestartet(conn);
    if (manuellAngefordert && heuteSchonGelaufen) {
      dbMod.manuellenStartZuruecksetzen(conn);
      log('[start] Manueller Start ignoriert - heute ist bereits ein Lauf gelaufen (max. 1 pro Tag, siehe Notbremse 2d).');
    }
    const grosserLaufTrigger = !heuteSchonGelaufen
      && (manuellAngefordert || (live.automatikBetrieb !== false && zeitplanErreicht(live.sammlerStartUhrzeit)));

    if (!wartenderEintrag && !grosserLaufTrigger) {
      await warte(30000); // Leerlauf - kein Browser offen
      continue;
    }

    // Manuellen Knopf SOFORT zuruecksetzen (vor dem eigentlichen Lauf) -
    // genau ein Lauf pro Klick, ein zweiter Klick waehrend des Laufs wird
    // dadurch nicht ignoriert, loest aber auch keinen dritten Lauf aus.
    if (manuellAngefordert) dbMod.manuellenStartZuruecksetzen(conn);
    // Marker SOFORT setzen (vor browserStarten/dem eigentlichen Lauf) -
    // echter Vorfall 2026-10-13: ohne diesen Marker (bzw. mit der alten,
    // kaputten quelle='startseite'-Ableitung) loeste dieser Trigger sich
    // nach dem Leerlaufen von Warteschlange+Liste SOFORT erneut aus (kein
    // 30s-Leerlauf-Pfad, da grosserLaufTrigger genommen wurde) - ein
    // Hochfrequenz-Browser-Start/Stop-Loop ohne jede Pause.
    if (grosserLaufTrigger) dbMod.grosserLaufHeuteSetzen(conn);

    const grund = grosserLaufTrigger
      ? (manuellAngefordert ? 'manueller Start ueber die Web-UI' : `Tagesplan (${live.sammlerStartUhrzeit})`)
      : `Warteschlangen-Eintrag "${wartenderEintrag.suchbegriff}"`;
    log(`[start] Trigger: ${grund} - oeffne Browser.`);

    let harterStopp = false;
    let browser = null;
    try {
      // Punkt 5: Browser-Start-Waechter PRO Trigger-Zweig genau einmal
      // zaehlen, VOR dem eigentlichen browserStarten() - verhindert den
      // (N+1)-ten Start, sobald das Stunden-Limit ueberschritten ist.
      const browserStarts = dbMod.browserStartsZaehlen(conn);
      if (browserStarts > (live.waechterMaxBrowserStartsProStunde ?? 10)) {
        throw new WaechterError(`Mehr als ${live.waechterMaxBrowserStartsProStunde ?? 10} Browser-Starts in der letzten Stunde (${browserStarts}) - moeglicher unkontrollierter Loop.`);
      }
      // Notbremse-Vorfall 2026-10-08: ein PinterestGesperrtError aus
      // browserStarten() selbst muss GENAUSO behandelt werden wie einer aus
      // dem eigentlichen Lauf danach, deshalb im selben try/catch (vorher
      // ausserhalb - der Fehler blieb unabgefangen, der Prozess stuerzte ab,
      // OHNE dass die 24h-Sperre gesetzt wurde). Schritt 2 (2026-10-13):
      // browserStarten() navigiert selbst nirgendwo mehr hin (keine
      // Startseite mehr) - der erste echte Seitenaufruf (Login-Check
      // inklusive) ist jetzt der erste echte Suchlauf-Aufruf in
      // taeglichenLaufDurchfuehren().
      const gestartet = await browserStarten();
      browser = gestartet.browser;
      const page = gestartet.page;
      await taeglichenLaufDurchfuehren({ conn, page, live, nurWarteschlange: !grosserLaufTrigger });
      fehlerHintereinander = 0;
    } catch (e) {
      if (e instanceof WaechterError) {
        // Punkt 5: dauerhafter, DB-gestuetzter Stopp - UNABHAENGIG von
        // fehlerHintereinander/maxFehlerHintereinander (das ist eine andere,
        // bereits bestehende Schutzschicht). Kein automatischer Neustart-
        // Versuch, auch nicht nach einem pm2-Neustart.
        dbMod.waechterAusloesen(conn, e.message);
        fehler(`[waechter] ${e.message} Sammler haelt dauerhaft an - Zuruecksetzen nur explizit in der Oberflaeche.`);
        harterStopp = true;
      } else if (e instanceof PinterestGesperrtError) {
        const stunden = live.sperrstundenBeiVerdacht ?? 24;
        dbMod.pinterestSperren(conn, stunden * 60, e.message);
        fehler(`[notbremse] Sperrverdacht erkannt: ${e.message} - Sammler pausiert jetzt ${stunden} Stunden, kein automatischer Versuch vor Ablauf.`);
        // Kein fehlerHintereinander-Zaehler/Hard-Stop hier - das ist keine
        // gewoehnliche Fehlerserie, die Sperre selbst ist die Reaktion.
      } else {
        fehlerHintereinander++;
        fehler(`[start] Lauf fehlgeschlagen (${fehlerHintereinander}/${einstellungen.maxFehlerHintereinander} hintereinander): ${e.message}`);
        try { fehlerWaechterPruefen(conn, live); } catch (werr) {
          dbMod.waechterAusloesen(conn, werr.message);
          fehler(`[waechter] ${werr.message} Sammler haelt dauerhaft an - Zuruecksetzen nur explizit in der Oberflaeche.`);
          harterStopp = true;
        }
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

// Board-Import (2026-12-15): eigener, unabhaengiger Hintergrund-Job im
// selben Prozess (siehe Kommentar an boardImportSchleife) - bewusst OHNE
// process.exit(1) im Fehlerfall, ein Bug hier soll nicht den ganzen Sammler
// mitreissen.
boardImportSchleife().catch((e) => {
  fehler(`[board-import] Hintergrund-Job unerwartet beendet: ${e.message}\n${e.stack}`);
});

