// klassifizierung.js - Teil 1 (Bilderkennung) + Teil 2 (Aussortier-Regeln).
// Ein Aufruf an die Anthropic-API (guenstiges Haiku-Vision-Modell) pro Bild,
// liefert ausschliesslich JSON mit den in der Aufgabe vorgegebenen Feldern.

const fs = require('fs');
const path = require('path');

// Haiku-Klasse, aktuelle Version (Stand dieses Baus) - klein und guenstig,
// fuer eine einfache Bild-Klassifizierung voellig ausreichend.
const VISION_MODELL_ALT = 'claude-haiku-4-5-20251001';
// 2026-12-22 (Nutzer-Vorgabe): Umstellung auf Haiku 5.5 - Haiku 4.5 hat Bildtext
// oft uebersehen (Pins landeten faelschlich unter "Ohne Text"), Haiku 5.5 ist
// staerker UND ~10x guenstiger ($0.10/$0.50 statt $1/$5 pro Mio. Tokens).
// Haiku 4.5 bleibt als automatischer Rueckfall (siehe einzelnerApiAufruf), falls
// das neue Modell mit einem Modell-Fehler abgelehnt wird.
const VISION_MODELL = 'claude-haiku-5-5';

const PROMPT = `Du bekommst ein Bild von Pinterest, das als Meme fuer einen deutschsprachigen YouTube-Shorts-Kanal infrage kommt.

Antworte AUSSCHLIESSLICH mit einem einzigen validen JSON-Objekt, keine Erklaerung davor oder danach, keine Markdown-Codebloecke, exakt diese Felder:

{
  "ist_meme": true/false,
  "meme_sicherheit": 0.0 bis 1.0,
  "original_text": "kompletter sichtbarer Text im Bild, EXAKT wie abgebildet (keine Uebersetzung, keine Zusammenfassung) - leerer String, wenn kein Text im Bild zu sehen ist",
  "sprache_im_bild": "de" | "en" | "andere" | "keine",
  "wortanzahl_im_bild": <ganze Zahl, geschaetzte Anzahl Woerter im Bildtext>,
  "thema": "gaming" | "minecraft" | "marvel" | "familie" | "schule" | "tiere" | "beziehung" | "alltag" | "sonstiges",
  "format": "zweipanel" | "reaction" | "textbild" | "collage" | "sonstiges",
  "humor_typ": "relatable" | "absurd" | "wortwitz" | "referenz" | "schadenfreude" | "sonstiges",
  "witz_uebersetzbar": true/false (bleibt die Pointe erhalten, wenn man sie ins Deutsche uebersetzt?),
  "echte_personen": true/false (sind echte, fotografierte Menschen erkennbar - KEINE Zeichnungen/Comics/KI-Bilder),
  "anstoessig": true/false (Schimpfwoerter, sexuelle Inhalte, Gewaltdarstellung),
  "hat_wasserzeichen": true/false (ist ein Logo/Handle von TikTok, Instagram, Snapchat, YouTube oder aehnlichem im Bild zu sehen?),
  "wirkt_wie_videobild": true/false (sieht das Bild wie ein Standbild AUS einem Video aus - z.B. Abspielbalken/Fortschrittsanzeige, eingeblendete Untertitel, Bedienelemente einer App, unscharfer Bewegungsframe?),
  "kurzbeschreibung": "ein Satz auf Deutsch, worum es im Bild geht"
}`;

function mimeVonEndung(dateiPfad) {
  const endung = path.extname(dateiPfad).toLowerCase();
  if (endung === '.png') return 'image/png';
  if (endung === '.webp') return 'image/webp';
  if (endung === '.gif') return 'image/gif';
  return 'image/jpeg';
}

// Manche Modelle antworten trotz Anweisung mit ```json ... ``` drumherum -
// das hier abstreifen, bevor JSON.parse versucht wird.
function jsonAusAntwortZiehen(text) {
  const ohneFences = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(ohneFences);
  } catch (e) {
    // 2026-12-22: Rueckfall - erstes {...} aus der Antwort, falls das Modell
    // doch einen Satz davor/danach schreibt.
    const a = ohneFences.indexOf('{'), b = ohneFences.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(ohneFences.slice(a, b + 1));
    throw e;
  }
}

// Reiner Netzwerk-Aufruf, gibt den rohen Antworttext zurueck (noch nicht als
// JSON geparst). Ein HTTP-/Netzwerkfehler wirft SOFORT ohne lokale
// Wiederholung - dafuer ist die aeussere vision_versuche-Zaehlung da (max. 3
// komplette Versuche ueber mehrere Programmzyklen, siehe db.pinsFuerVision).
async function einzelnerApiAufruf(base64Bild, mimeType, apiKey) {
  try {
    return await einzelnerApiAufrufMitModell(base64Bild, mimeType, apiKey, VISION_MODELL, 4000);
  } catch (e) {
    // Nur bei einer Ablehnung, die nach Modell-Problem aussieht (unbekanntes
    // Modell/Parameter), einmal mit dem bisherigen Modell - Netzwerk-/
    // Ueberlast-Fehler werfen wie bisher sofort durch.
    if (e.status === 400 || e.status === 404) {
      console.error(`[vision] ${VISION_MODELL} abgelehnt (${e.message}) - Rueckfall auf ${VISION_MODELL_ALT}.`);
      return await einzelnerApiAufrufMitModell(base64Bild, mimeType, apiKey, VISION_MODELL_ALT, 500);
    }
    throw e;
  }
}

// max_tokens fuer Haiku 5.5 grosszuegig (4000): das Modell kann vor der
// Antwort nachdenken, das zaehlt gegen max_tokens - mit den alten 500 waere
// die JSON-Antwort sonst evtl. abgeschnitten.
async function einzelnerApiAufrufMitModell(base64Bild, mimeType, apiKey, modell, maxTokens) {
  const antwort = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: modell,
      max_tokens: maxTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Bild } },
          { type: 'text', text: PROMPT },
        ],
      }],
    }),
  });
  if (!antwort.ok) {
    const fehlertext = await antwort.text().catch(() => '');
    const err = new Error(`Anthropic-API HTTP ${antwort.status} (${modell}): ${fehlertext.slice(0, 200)}`);
    err.status = antwort.status;
    throw err;
  }
  const json = await antwort.json();
  // Nur Text-Bloecke (Denk-Bloecke haben kein .text) - unveraendert.
  return json.content?.map((c) => (c.type === 'text' || c.type == null ? (c.text || '') : '')).join('') || '';
}

// Ein Bild klassifizieren. Wiederholung gilt EXPLIZIT nur fuer "kein
// gueltiges JSON" (siehe Auftrag) - ein HTTP-/Netzwerkfehler beim
// API-Aufruf selbst wird NICHT hier wiederholt, sondern wirft sofort durch.
async function bildKlassifizieren(dateiPfad, apiKey) {
  const buffer = fs.readFileSync(dateiPfad);
  const base64Bild = buffer.toString('base64');
  const mimeType = mimeVonEndung(dateiPfad);

  const ersteAntwort = await einzelnerApiAufruf(base64Bild, mimeType, apiKey);
  try {
    return jsonAusAntwortZiehen(ersteAntwort);
  } catch (e) {
    // Ungueltiges JSON - genau EINE Wiederholung mit einem frischen
    // API-Aufruf, wie im Auftrag verlangt. Scheitert das JSON-Parsing auch
    // beim zweiten Versuch, wirft es jetzt regulaer nach oben durch.
    const zweiteAntwort = await einzelnerApiAufruf(base64Bild, mimeType, apiKey);
    return jsonAusAntwortZiehen(zweiteAntwort);
  }
}

// Teil 2 (Schritt 1.3 verschaerft, Nutzer-Vorgabe: "hart raus nur noch
// Werbung/kein Meme/eindeutig NSFW/exaktes Duplikat/bereits verwendet"):
// true = verwerfen (status=kein_meme), false = behalten. Werbung/Duplikat/
// bereits-verwendet werden an anderer Stelle geprueft (mitschnitt.js/db.js
// bzw. bild.js - Pins mit diesen Eigenschaften kommen hier gar nicht erst
// an). echte_personen und witz_uebersetzbar sind NICHT mehr hart - siehe
// weicheMarkierungen() unten.
function sollVerworfenWerden(tags, einstellungen) {
  if (!tags.ist_meme) return true;
  if (tags.meme_sicherheit < einstellungen.memeSicherheitSchwelle) return true;
  if (tags.anstoessig) return true;
  return false;
}

// Schritt 1.3 (Nutzer-Vorgabe): "Alles andere (echte Personen, Video-
// Standbild, nicht uebersetzbar, wenig Herzen) nur markieren und weiter
// hinten einsortieren" - wenig Herzen steckt bereits direkt in der
// Herzen-Stufe (siehe endbewertung.js), diese drei hier sind die
// zusaetzlichen weichen Markierungen. Funktioniert sowohl mit dem frischen
// Bilderkennungs-Objekt (vision.js, direkt nach dem API-Aufruf, Felder sind
// bool) als auch mit einer DB-Zeile (endbewertung.js, Felder sind 0/1) -
// beide sind hier gleich "falsy"/"truthy".
function weicheMarkierungen(tags) {
  const markierungen = [];
  if (tags.echte_personen) markierungen.push('echte_personen');
  if (!tags.witz_uebersetzbar) markierungen.push('nicht_uebersetzbar');
  if (tags.hat_wasserzeichen || tags.wirkt_wie_videobild) markierungen.push('videobild');
  return markierungen;
}

// Auftrag 2026-11-17 (Schritt 2, Text-Filter): zaehlt "echte" Woerter in
// original_text - Wasserzeichen/Plattform-Namen, @Benutzernamen, Links und
// einzelne Buchstaben/Ziffern zaehlen NICHT mit. Gleiche Heuristik wie in
// der vorangegangenen Diagnose (2026-11-16) verwendet, jetzt als echte,
// wiederverwendbare Funktion statt Einweg-Analyseskript.
const TEXTFILTER_PLATTFORM_WOERTER = new Set(['tiktok', 'instagram', 'facebook', 'pinterest', 'snapchat', 'youtube', 'twitter', 'reddit', 'shutterstock', 'gettyimages', 'imgur', 'ig', 'fb']);
function istEchtesWort(tokenRoh) {
  const token = tokenRoh.replace(/^[^\p{L}\p{N}@]+|[^\p{L}\p{N}]+$/gu, '');
  if (!token) return false;
  if (tokenRoh.startsWith('@')) return false; // Benutzername
  if (/^(https?:\/\/|www\.)/i.test(tokenRoh)) return false; // Link
  if (/^[a-z0-9-]+\.(com|net|org|de|co|io|tv|ly|me|to|gg|app)(\/|$)/i.test(tokenRoh)) return false; // Link ohne Protokoll
  if (TEXTFILTER_PLATTFORM_WOERTER.has(token.toLowerCase())) return false; // Wasserzeichen
  if (token.length <= 1) return false; // einzelner Buchstabe/Ziffer
  if (/^\d+$/.test(token)) return false; // reine Zahl (z.B. Jahreszahl im Wasserzeichen)
  return true;
}
function echteWortanzahl(text) {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(Boolean).filter(istEchtesWort).length;
}

// true = genug Text (laesst den Pin durch den Text-Filter). originalText
// === null/undefined (NICHT der normale Fall eines leeren Strings "" -
// das bedeutet "KI hat explizit keinen Text gesehen") gilt als technisches
// Fehlschlagen der Texterkennung - wird NICHT aussortiert, siehe Aufrufer
// (vision.js), der das zusaetzlich loggt.
function hatGenugText(originalText, einstellungen) {
  if (originalText == null) return true;
  return echteWortanzahl(originalText) >= (einstellungen.mindestWoerterText ?? 2);
}

// Teil 2 (Sprachfilter): nur de/en werden angenommen - der Kanal ist
// deutschsprachig, alles andere (z.B. spanisch, jetzt deterministisch per
// src/sprache.js erkannt als "andere") rutscht sonst unerkannt durch.
// Ausnahme "keine" (Bild ohne jeden Text, z.B. reines Foto-Meme): funktioniert
// in jeder Sprache, deshalb ueber einstellungen.spracheKeineErlaubt eigens
// abschaltbar (siehe Auftrag TEIL 2). Schritt B1: "unklar" (zu wenig Text/
// Erkennung unsicher) wird ABSICHTLICH NICHT hart ausgeschlossen - der Pin
// laeuft weiter, bekommt aber vorerst keine automatische Stufe (siehe
// endbewertung.js) und eine sprache_pruefen-Markierung bis zur manuellen
// Bestaetigung.
function spracheAkzeptiert(sprache, einstellungen) {
  if (sprache === 'de' || sprache === 'en' || sprache === 'unklar') return true;
  if (sprache === 'keine' && einstellungen.spracheKeineErlaubt) return true;
  return false;
}

// TEIL 1b, seit Schritt 1.3 UNBENUTZT: Video-Standbild ist kein harter
// Ausschluss mehr, sondern Teil von weicheMarkierungen() oben (dieselbe
// Bedingung: hat_wasserzeichen || wirkt_wie_videobild). Bleibt stehen, wird
// aber von vision.js nicht mehr aufgerufen - einstellungen.
// videobildErkennungAktiv bleibt deshalb ebenfalls nur zur Referenz stehen.
function istVideobild(tags, einstellungen) {
  if (einstellungen.videobildErkennungAktiv === false) return false;
  return !!(tags.hat_wasserzeichen || tags.wirkt_wie_videobild);
}

module.exports = {
  bildKlassifizieren, sollVerworfenWerden, spracheAkzeptiert, weicheMarkierungen, istVideobild, VISION_MODELL,
  echteWortanzahl, hatGenugText,
};
