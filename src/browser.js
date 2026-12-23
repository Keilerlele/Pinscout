// browser.js - startet Playwright/Chromium, setzt die umgerechneten Cookies,
// stellt sicher, dass wir wirklich angemeldet sind (bzw. es bleiben), UND
// (seit der Notbremse vom 2026-10-06, siehe CLAUDE.md) schuetzt JEDEN
// Seitenaufruf gegen Drosselung/Sperre: echter Vorfall war ein HTTP 429 von
// Pinterest, ausgeloest durch einen Bug im Tagesplan-Loop (index.js), der
// bei 0 gefundenen Pins ohne jede Pause sofort den naechsten Durchlauf
// gestartet hat - 26 Seitenaufrufe in 16 Minuten. geheZuUndPruefen() ist
// seither die EINZIGE Stelle im ganzen Projekt, die page.goto() aufruft
// (mitschnitt.js/pipeline.js/hier wurden alle umgestellt) - so wirkt die
// Notbremse garantiert ueberall, nicht nur an einzelnen Stellen.

const path = require('path');
const { chromium } = require('playwright');
const { cookiesLadenUndUmrechnen } = require('./cookies');
const dbMod = require('./db');

const COOKIES_PFAD = path.join(__dirname, '..', 'cookies.json');

// Pinterest verlangt bei eigenen Resource-Anfragen (z.B. die Einzelabfrage in
// pipeline.js) einen "x-app-version"-Header - ein Build-Hash, der sich bei
// jedem Pinterest-Deploy aendert. Fest einprogrammiert waere das nach kurzer
// Zeit wieder falsch. Wird deshalb hier laufend aus ECHTEN, von der Seite
// selbst gestellten Anfragen mitgelesen (siehe browserStarten) und von
// pipeline.js/board.js ausgelesen.
const laufzeitInfo = { appVersion: null };

function appVersionMitlesen(page) {
  page.on('request', (req) => {
    if (laufzeitInfo.appVersion) return;
    const v = req.headers()['x-app-version'];
    if (v) laufzeitInfo.appVersion = v;
  });
}

// Notbremse (2b): eigene Fehlerklasse fuer "Pinterest drosselt/sperrt
// gerade" (HTTP 429 ODER eine praktisch leere/kaputte Seite trotz HTTP 200 -
// echt beobachtet am 2026-10-06: 429 lieferte 39 Byte HTML, komplett leere
// Seite). index.js faengt GENAU diese Klasse gesondert ab und setzt die
// 24h-Sperre (dbMod.pinterestSperren) - andere Fehler loesen das NICHT aus.
class PinterestGesperrtError extends Error {}

// Notbremse (2d): eigene Fehlerklasse fuers harte Tageslimit. Kein
// Sperrverdacht (die Grenze selbst ist unverdaechtig), deshalb KEINE
// 24h-Sperre - der Lauf endet nur sauber fuer heute, wie ein Zeitlimit.
class TageslimitErreichtError extends Error {}

// Wird auf die Anmeldeseite umgeleitet, statt eine normale Pinterest-Seite
// zu sehen? Playwright dedupt diese Pruefung auf einen Blick, ohne auf
// einen bestimmten Text zu warten: die Login-Seite hat immer ein
// Passwort-Feld, egal in welcher Sprache Pinterest gerade angezeigt wird.
async function pruefeAngemeldet(page) {
  const url = page.url();
  const hatPasswortFeld = await page.locator('input[type="password"]').count() > 0;
  if (url.includes('/login') || hatPasswortFeld) {
    throw new Error(
      'Pinterest hat auf die Anmeldeseite umgeleitet - die Cookies sind abgelaufen oder ungueltig. ' +
      'Bitte auf pinterest.com neu einloggen, mit der Chrome-Erweiterung "Cookie-Editor" erneut ' +
      `als JSON exportieren und die Datei ${COOKIES_PFAD} per WinSCP ersetzen. Danach: pm2 restart pinscout.`
    );
  }
}

// Notbremse (2b): nach jedem Seitenaufruf pruefen, ob die Antwort nach
// Drosselung/Sperre aussieht - HTTP-Status ODER (falls 200, aber die Seite
// trotzdem leer ist) praktisch leerer sichtbarer Text. Kurze Wartezeit vor
// der Textmessung, damit eine normal ladende Seite (React braucht nach
// domcontentloaded noch etwas Zeit) nicht faelschlich als "leer" gilt.
async function seiteNachLadenPruefen(page, response, url) {
  const status = response ? response.status() : null;
  if (status === 429) {
    throw new PinterestGesperrtError(`HTTP 429 (Too Many Requests) bei ${url} - Pinterest drosselt/sperrt gerade.`);
  }
  if (status != null && status >= 500) {
    throw new Error(`Pinterest antwortet mit Server-Fehler HTTP ${status} bei ${url}.`);
  }
  await pruefeAngemeldet(page);
  await page.waitForTimeout(1500);
  const textLaenge = await page.evaluate(() => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
  if (textLaenge < 20) {
    throw new PinterestGesperrtError(`Seite bei ${url} praktisch leer (${textLaenge} Zeichen sichtbarer Text) - Verdacht auf Drosselung/Sperre.`);
  }
}

// Notbremse (2d): Mindestabstand zwischen zwei Seitenaufrufen, UNABHAENGIG
// davon, wie schnell der Aufrufer nacheinander ruft - modulweiter Zeitstempel
// statt pro-Aufrufer-Timer, weil genau das Fehlen eines SOLCHEN globalen
// Abstands am 2026-10-06 zum Vorfall fuehrte (ein leerer Durchlauf loeste
// SOFORT den naechsten page.goto aus, kein Aufrufer haette das selbst
// verhindert). Default lose genug fuer normales Scrollen (seiteMitschneiden
// braucht nur EINEN goto pro Durchlauf), konfigurierbar fuer bewusste
// Verschaerfung nach dem naechsten echten Testlauf.
let letzterSeitenaufrufMs = 0;
const MINDESTABSTAND_MS_DEFAULT = 8000;

// Board-Reserve (2026-12-23): die Suche darf nur bis Tageslimit minus noch
// offene Board-Reserve gehen. Board-Import ('board') und Stern-Knopf
// ('nutzer') duerfen das volle Tageslimit nutzen - das harte Limit selbst
// gilt weiter fuer alle.
function tageslimitFuer(conn, einstellungen) {
  const max = einstellungen?.sammlerMaxSeitenaufrufeProTag ?? 300;
  if (einstellungen?.zugriffFuer) return max;
  return max - dbMod.boardReserveOffen(conn, einstellungen);
}

// Zentrale Stelle fuer JEDEN page.goto() im ganzen Projekt (Notbremse 2b-2d):
// prueft VOR dem Aufruf eine evtl. aktive Sperre + das Tageslimit, haelt den
// Mindestabstand ein, navigiert, und prueft DANACH auf Drosselung/Sperre.
// conn/einstellungen sind optional (Diagnose-/Testaufrufe ohne DB koennen
// sie weglassen - dann greifen nur Mindestabstand+Nachher-Pruefung, keine
// Sperre/kein Tageslimit, da beide in der DB stehen).
async function geheZuUndPruefen(page, url, { conn, einstellungen, timeout } = {}) {
  // Kurz-ID aus dem Board-RSS-Feed: Seite waere immer leer und wuerde
  // faelschlich als Sperre gelten - gar nicht erst aufrufen (2026-12-23).
  if (/\/pin\/e1_/.test(url)) {
    throw new Error('Dieser Pin kommt aus dem Board-Feed und hat keine aufrufbare Pinterest-Seite.');
  }
  if (conn) {
    const sperrStatus = dbMod.pinterestSperrStatus(conn);
    if (sperrStatus.gesperrt) {
      throw new PinterestGesperrtError(`Pinterest-Zugriff gesperrt bis ${sperrStatus.bis} (${sperrStatus.grund}).`);
    }
    // Auftrag 2026-11-22: VOR dem Seitenaufruf pruefen (reiner Lesezugriff,
    // seitenaufrufeHeute() zaehlt NICHT mit) statt wie vorher erst beim
    // Zaehlen selbst zu bemerken, dass das Limit schon ueberschritten ist -
    // das zaehlte naemlich IMMER mit, auch wenn direkt danach abgebrochen
    // wurde (seitenaufrufZaehlen() erhoeht unbedingt), wodurch wiederholte,
    // sofort scheiternde Versuche den Zaehler immer weiter hochtrieben statt
    // ihn stehen zu lassen.
    const maxProTag = tageslimitFuer(conn, einstellungen);
    const heutigerStand = dbMod.seitenaufrufeHeute(conn);
    if (heutigerStand >= maxProTag) {
      throw new TageslimitErreichtError(`Hartes Tageslimit fuer Seitenaufrufe erreicht (${heutigerStand}/${maxProTag}).`);
    }
  }

  const mindestabstandMs = einstellungen?.mindestabstandSeitenaufrufMs ?? MINDESTABSTAND_MS_DEFAULT;
  const vergangenMs = Date.now() - letzterSeitenaufrufMs;
  if (vergangenMs < mindestabstandMs) {
    await new Promise((resolve) => setTimeout(resolve, mindestabstandMs - vergangenMs));
  }
  letzterSeitenaufrufMs = Date.now();

  if (conn && einstellungen?.zugriffFuer === 'board') dbMod.boardAufrufZaehlen(conn);
  if (conn) dbMod.seitenaufrufZaehlen(conn); // jetzt erst zaehlen, NACH der Vorab-Pruefung, direkt vor dem echten goto

  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeout ?? 30000 });
  await seiteNachLadenPruefen(page, response, url);
  return response;
}

// Notbremse (2d): auch Scroll-Schritte (page.mouse.wheel in mitschnitt.js)
// zaehlen gegen dasselbe Tageslimit wie Seitenaufrufe - beide loesen
// gleichermassen Pinterest-Anfragen aus (ein Scroll laedt per XHR nach).
function scrollSchrittZaehlen(conn, einstellungen) {
  if (!conn) return;
  // Auftrag 2026-11-22: gleiche Reihenfolge wie geheZuUndPruefen() oben -
  // erst pruefen (reiner Lesezugriff), dann erst zaehlen.
  const maxProTag = tageslimitFuer(conn, einstellungen);
  const heutigerStand = dbMod.seitenaufrufeHeute(conn);
  if (heutigerStand >= maxProTag) {
    throw new TageslimitErreichtError(`Hartes Tageslimit fuer Seitenaufrufe/Scrolls erreicht (${heutigerStand}/${maxProTag}).`);
  }
  if (einstellungen?.zugriffFuer === 'board') dbMod.boardAufrufZaehlen(conn);
  dbMod.seitenaufrufZaehlen(conn);
}

// Schritt 2 (2026-10-13, Nutzer-Entscheidung "Startseite bleibt komplett
// aus"): browserStarten() navigiert SELBST nirgendwo mehr hin - nur noch
// Browser/Context/Cookies aufsetzen. Vorher lud diese Funktion IMMER zuerst
// https://de.pinterest.com/ (als impliziter Login-Check) - genau das war
// die Startseite, die jetzt komplett vermieden werden soll, UND der Ort des
// Notbremse-Luecken-Bugs vom 2026-10-08 (siehe Feste Regeln #5: ein Fehler
// dort lag ausserhalb von haupt()s Notbremse-try/catch). Jeder Aufrufer
// navigiert jetzt explizit selbst zu seinem ECHTEN ersten Ziel (Suchseite
// fuer den Sammler, Pin-Detailseite fuer den Stern-Button in web.js) -
// dieser erste echte geheZuUndPruefen()-Aufruf dort erledigt Login-Check
// UND App-Version-Mitlesen gleich mit, keine eigene Anfrage mehr dafuer.
async function browserStarten() {
  const cookies = cookiesLadenUndUmrechnen(COOKIES_PFAD);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      viewport: { width: 1400, height: 1000 },
    });
    // de.pinterest.com statt www.pinterest.com: der csrftoken-Cookie in
    // cookies.json ist hostOnly auf "de.pinterest.com" gesetzt (so war die
    // echte Session beim Export) - auf www.pinterest.com waere er fuer JS
    // unsichtbar (document.cookie leer), obwohl die httpOnly-Session-Cookies
    // (Domain .pinterest.com) dort trotzdem den Login durchgehen liessen. Ein
    // echter Testlauf hat genau das gezeigt. Gilt weiterhin, auch wenn der
    // erste echte Aufruf jetzt beim Aufrufer passiert, nicht mehr hier.
    await context.addCookies(cookies);

    const page = await context.newPage();
    appVersionMitlesen(page);

    return { browser, context, page };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

module.exports = {
  browserStarten,
  pruefeAngemeldet,
  geheZuUndPruefen,
  scrollSchrittZaehlen,
  PinterestGesperrtError,
  TageslimitErreichtError,
  COOKIES_PFAD,
  laufzeitInfo,
};
