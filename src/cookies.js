// cookies.js - wandelt den Export der Chrome-Erweiterung "Cookie-Editor"
// (JSON) in das Format um, das Playwright's context.addCookies() erwartet.
//
// Cookie-Editor liefert pro Cookie u.a.:
//   { domain, expirationDate, hostOnly, httpOnly, name, path, sameSite,
//     secure, session, storeId, value }
// Playwright braucht:
//   { name, value, domain, path, expires, httpOnly, secure, sameSite }
// mit sameSite in {'Strict','Lax','None'} und expires als Unix-Sekunden
// (oder -1 fuer ein Session-Cookie ohne Ablaufdatum).

const fs = require('fs');

const SAME_SITE_ABBILDUNG = {
  no_restriction: 'None',
  lax: 'Lax',
  strict: 'Strict',
  // "unspecified" gibt es im Cookie-Editor-Export, wenn der Browser beim
  // Setzen keinen SameSite-Wert kannte. Moderne Browser behandeln so ein
  // Cookie faktisch wie Lax - das ist die sicherste Annahme hier.
  unspecified: 'Lax',
};

function sameSiteUmrechnen(wert) {
  if (!wert) return 'Lax';
  const normalisiert = String(wert).toLowerCase();
  return SAME_SITE_ABBILDUNG[normalisiert] || 'Lax';
}

// Liest cookies.json ein und rechnet sie um. Unvollstaendige Cookies
// (fehlender Name, Wert oder Domain) werden uebersprungen statt das
// Programm abzubrechen - der Login klappt meist trotzdem, wenn die
// wichtigen Cookies (z.B. _pinterest_sess) vollstaendig sind.
function cookiesLadenUndUmrechnen(pfad) {
  if (!fs.existsSync(pfad)) {
    throw new Error(
      `Keine Cookie-Datei gefunden unter ${pfad}. ` +
      `So bekommst du sie: in Chrome bei pinterest.com angemeldet die Erweiterung ` +
      `"Cookie-Editor" oeffnen, auf "Export" -> "Export as JSON" klicken, den Inhalt ` +
      `in eine Datei ${pfad} speichern und per WinSCP hochladen.`
    );
  }

  let rohdaten;
  try {
    rohdaten = JSON.parse(fs.readFileSync(pfad, 'utf8'));
  } catch (e) {
    throw new Error(
      `Die Datei ${pfad} ist kein gueltiges JSON (${e.message}). ` +
      `Bitte den Export aus Cookie-Editor unveraendert hineinkopieren, nichts von Hand anpassen.`
    );
  }

  if (!Array.isArray(rohdaten)) {
    throw new Error(
      `${pfad} enthaelt kein Array von Cookies. ` +
      `Cookie-Editor -> "Export as JSON" exportiert eine Liste "[...]" - stell sicher, dass genau das in der Datei steht.`
    );
  }

  const playwrightCookies = [];
  let uebersprungen = 0;

  for (const c of rohdaten) {
    if (!c || !c.name || typeof c.value !== 'string' || !c.domain) {
      uebersprungen++;
      continue;
    }
    const sameSite = sameSiteUmrechnen(c.sameSite);
    // Chrome/Chromium verlangt bei SameSite=None zusaetzlich secure=true,
    // sonst wird das Cookie beim Setzen verworfen - lieber hier erzwingen,
    // als dass der Login spaeter mit einer unklaren Fehlermeldung scheitert.
    const secure = sameSite === 'None' ? true : !!c.secure;
    playwrightCookies.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      // Cookie-Editor liefert expirationDate in Sekunden (Unix-Zeit, mit
      // Nachkommastellen). Session-Cookies haben das Feld gar nicht -> -1.
      expires: typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate) : -1,
      httpOnly: !!c.httpOnly,
      secure,
      sameSite,
    });
  }

  if (uebersprungen > 0) {
    console.warn(`[cookies] ${uebersprungen} Cookie(s) ohne Name/Wert/Domain uebersprungen.`);
  }
  if (playwrightCookies.length === 0) {
    throw new Error(
      `Aus ${pfad} konnte kein einziges brauchbares Cookie gelesen werden. ` +
      `Export erneut aus Cookie-Editor erzeugen (auf pinterest.com angemeldet sein, dann exportieren).`
    );
  }

  return playwrightCookies;
}

module.exports = { cookiesLadenUndUmrechnen, sameSiteUmrechnen };
