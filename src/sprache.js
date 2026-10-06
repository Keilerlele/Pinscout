// sprache.js - Schritt B1: deterministische Spracherkennung statt der
// KI-eigenen Einschaetzung. Die Bilderkennung (klassifizierung.js) liefert
// den Bildtext woertlich (tags.original_text, schon vorher vorhanden) -
// hier wird NUR noch dieser Text an eine feste, nicht-KI-basierte
// Bibliothek (franc, n-Gramm-basiert) uebergeben.
//
// Warum nicht franc() unrestricted (alle ~400 Sprachen) benutzen: echt
// getestet an 10 realistischen kurzen englischen Meme-Saetzen - nur 4/10
// korrekt als "eng" erkannt, der Rest faelschlich als "sco" (Schottisch),
// "ewe" (westafrikanisch) oder "src" (Sardisch), weil bei kurzem Text viele
// der ~400 Sprachen ähnliche Trigramm-Haeufigkeiten haben. Eingeschraenkt
// auf eine Handvoll bei Pinterest-Memes plausibler Sprachen (siehe
// KANDIDATEN) stieg die Trefferquote auf denselben Testsaetzen auf 12/14
// (inkl. 2 korrekter de-Saetze, 2 korrekter andere-Sprachen-Saetze).
//
// Die beiden verbleibenden Fehltreffer im Test (beide sehr kurze, 4-Woerter-
// Saetze mit umgangssprachlichem/Eigennamen-Inhalt wie "Honey, I am home")
// liessen sich NICHT zuverlaessig per Konfidenz-Abstand (bester vs.
// zweitbester Kandidat) von echten, aber ebenso knappen KORREKTEN Treffern
// unterscheiden - die Abstaende ueberlappten sich in der Stichprobe. Deshalb
// bewusst KEIN zusaetzlicher Konfidenz-Schwellenwert - stattdessen die vom
// Nutzer vorgegebene Wortzahl-Schwelle (< minWoerter -> "unklar") als
// Sicherheitsnetz, plus der Sprach-Korrektur-Button in der Oberflaeche fuer
// die wenigen verbleibenden Grenzfaelle (bewusster Trade-off, siehe
// CLAUDE.md).
const franc = require('franc');

// Sprachen, die bei Pinterest-Memes realistisch vorkommen koennen (ISO
// 639-3). Bewusst NICHT die vollen ~400 franc-Sprachen - das vermischt bei
// kurzem Text (siehe Kommentar oben).
const KANDIDATEN = ['eng', 'deu', 'spa', 'fra', 'ita', 'por', 'nld', 'pol', 'rus', 'tur', 'swe', 'dan', 'nob', 'ces', 'ron'];

// text: der woertliche Bildtext (tags.original_text aus der Bilderkennung).
// minWoerter: Schwelle aus einstellungen.json (Default 3, siehe Auftrag
// "weniger als ca. 3 Woerter ... unklar").
// Rueckgabe: { sprache: 'de'|'en'|'andere'|'unklar', grund?, erkannt? }
function spracheAusTextErmitteln(text, minWoerter = 3) {
  const bereinigt = (text || '').trim();
  const woerter = bereinigt.split(/\s+/).filter(Boolean);
  if (woerter.length < minWoerter) {
    return { sprache: 'unklar', grund: `zu wenig Text (${woerter.length} Wort(e), Minimum ${minWoerter})` };
  }
  const rang = franc(bereinigt, { only: KANDIDATEN });
  if (rang === 'und') {
    return { sprache: 'unklar', grund: 'franc konnte die Sprache nicht bestimmen' };
  }
  if (rang === 'deu') return { sprache: 'de' };
  if (rang === 'eng') return { sprache: 'en' };
  return { sprache: 'andere', erkannt: rang };
}

module.exports = { spracheAusTextErmitteln, KANDIDATEN };
