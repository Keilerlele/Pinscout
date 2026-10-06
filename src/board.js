// board.js - merken()/entfernen() fuer das geheime Pinterest-Board.
//
// WICHTIG: diese Funktionen werden NIRGENDS im Sammler selbst aufgerufen.
// Sie sind nur vorbereitet, damit die spaetere Oberflaeche (Schritt 3) sie
// bei einem Stern-Klick direkt importieren und benutzen kann, ohne dass
// dafuer nochmal in die Pinterest-API eingetaucht werden muss.
//
// Pinterest-Board-Operationen laufen intern ueber BoardSectionPinResource /
// BoardPinResource - die genauen FELDER (options/context-Struktur) sind
// (noch) nicht nachgemessen, deshalb hier bewusst nur ein duenner Rahmen.
// Der HEADER-Satz dagegen ist echt getestet (siehe pipeline.js): ein reiner
// CSRF-Header reicht bei Pinterest NICHT, es braucht den kompletten Satz
// inkl. x-app-version (Build-Hash, wird laufend aus echten Anfragen der
// Seite mitgelesen, siehe browser.js). Vor dem ersten echten Einsatz in
// Schritt 3 trotzdem gegen die echte Pinterest-Seite verifizieren
// (Netzwerk-Tab beim manuellen Merken/Entfernen beobachten) - die
// options/context-Feldnamen fuer BoardPinResource sind eine Annahme.

const { laufzeitInfo } = require('./browser');

function boardIdPruefen(einstellungen) {
  if (!einstellungen.geheimesBoardId || einstellungen.geheimesBoardId === 'HIER-DEINE-BOARD-ID-EINTRAGEN') {
    throw new Error(
      'config/einstellungen.json: geheimesBoardId ist noch nicht gesetzt. ' +
      'Board-ID aus der URL deines geheimen Pinterest-Boards eintragen, bevor merken()/entfernen() benutzt werden.'
    );
  }
}

// Kompletter, echt getesteter Header-Satz (siehe pipeline.js) statt nur
// CSRF - Pinterest lehnt sonst mit HTTP 403 "Invalid Resource Request" ab.
async function mitEchtenHeadern(page, url, method, body) {
  if (!laufzeitInfo.appVersion) {
    throw new Error('x-app-version wurde noch nicht aus echten Pinterest-Anfragen mitgelesen - zu frueh im Programmablauf aufgerufen?');
  }
  return page.evaluate(async ({ url, method, body, appVersion }) => {
    const csrfToken = document.cookie.split('; ').find((c) => c.startsWith('csrftoken='))?.split('=')[1];
    const antwort = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-requested-with': 'XMLHttpRequest',
        accept: 'application/json, text/javascript, */*, q=0.01',
        'x-pinterest-appstate': 'active',
        'x-pinterest-pws-handler': 'www/pin/[id].js',
        'x-app-version': appVersion,
        ...(csrfToken ? { 'X-CSRFToken': csrfToken } : {}),
      },
      body,
    });
    return { ok: antwort.ok, status: antwort.status };
  }, { url, method, body, appVersion: laufzeitInfo.appVersion });
}

// Legt einen Pin auf das geheime Board. Wird spaeter von der Oberflaeche
// aufgerufen, wenn der Nutzer ein Meme mit einem Stern markiert.
async function merken(page, pinId, einstellungen) {
  boardIdPruefen(einstellungen);
  const body = 'data=' + encodeURIComponent(JSON.stringify({
    options: { pin_id: pinId, board_id: einstellungen.geheimesBoardId },
    context: {},
  }));
  const ergebnis = await mitEchtenHeadern(page, '/resource/BoardPinResource/create/', 'POST', body);
  if (!ergebnis.ok) {
    throw new Error(`Pin ${pinId} konnte nicht auf das Board gelegt werden (HTTP ${ergebnis.status}). Pruefen: Board-ID korrekt? Cookies noch gueltig?`);
  }
  return true;
}

// Entfernt einen Pin wieder vom geheimen Board.
async function entfernen(page, pinId, einstellungen) {
  boardIdPruefen(einstellungen);
  const body = 'data=' + encodeURIComponent(JSON.stringify({
    options: { pin_id: pinId, board_id: einstellungen.geheimesBoardId },
    context: {},
  }));
  const ergebnis = await mitEchtenHeadern(page, '/resource/BoardPinResource/delete/', 'POST', body);
  if (!ergebnis.ok) {
    throw new Error(`Pin ${pinId} konnte nicht vom Board entfernt werden (HTTP ${ergebnis.status}).`);
  }
  return true;
}

module.exports = { merken, entfernen };
