// browser.js - startet Playwright/Chromium, setzt die umgerechneten Cookies
// und stellt sicher, dass wir wirklich angemeldet sind (bzw. es bleiben).

const path = require('path');
const { chromium } = require('playwright');
const { cookiesLadenUndUmrechnen } = require('./cookies');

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

async function browserStarten() {
  const cookies = cookiesLadenUndUmrechnen(COOKIES_PFAD);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    viewport: { width: 1400, height: 1000 },
  });
  await context.addCookies(cookies);

  const page = await context.newPage();
  appVersionMitlesen(page);
  // de.pinterest.com statt www.pinterest.com: der csrftoken-Cookie in
  // cookies.json ist hostOnly auf "de.pinterest.com" gesetzt (so war die
  // echte Session beim Export) - auf www.pinterest.com waere er fuer JS
  // unsichtbar (document.cookie leer), obwohl die httpOnly-Session-Cookies
  // (Domain .pinterest.com) dort trotzdem den Login durchgehen liessen. Ein
  // echter Testlauf hat genau das gezeigt.
  await page.goto('https://de.pinterest.com/', { waitUntil: 'domcontentloaded' });
  await pruefeAngemeldet(page);
  console.log('[browser] Anmeldung per Cookies erfolgreich, Pinterest-Startseite geladen.');

  return { browser, context, page };
}

module.exports = { browserStarten, pruefeAngemeldet, COOKIES_PFAD, laufzeitInfo };
