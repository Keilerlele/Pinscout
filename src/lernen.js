// lernen.js - Schritt 3.2/3.3: lernt aus bisherigen Entscheidungen
// (verwendet/schon_verwendet = positiv, aussortiert = negativ), um Pins zu
// SORTIEREN - wirft NIE etwas raus (Nutzer-Vorgabe, siehe Auftrag).
//
// Bewusst ein einfaches, erklaerbares Modell statt einer Blackbox: pro
// Merkmalswert (z.B. thema='minecraft') wird aus der Trainingsmenge die
// geglaettete Trefferquote (Laplace-Glaettung) berechnet, die Pin-Bewertung
// ist der Mittelwert ueber alle Merkmale. Bei ~1000 Entscheidungen und
// teils duennen Kategorien ist das robuster gegen Overfitting als z.B. eine
// logistische Regression und fuer den Nutzer direkt nachvollziehbar (jeder
// Merkmalswert hat eine klar interpretierbare Quote).

const MERKMALE = ['thema', 'humor_typ', 'format', 'sprache_im_bild', 'quelle', 'herzenBucket'];
const GLAETTUNG = 2; // Laplace-alpha: ein Merkmalswert mit nur 1-2 Beobachtungen zieht so Richtung Durchschnitt, statt extrem (0% oder 100%) zu sein

function herzenBucket(herzen) {
  if (herzen == null) return 'unbekannt';
  if (herzen < 100) return '<100';
  if (herzen < 500) return '100-499';
  if (herzen < 1000) return '500-999';
  if (herzen < 5000) return '1000-4999';
  if (herzen < 20000) return '5000-19999';
  return '20000+';
}

// .toLowerCase(): die Bilderkennung haelt sich fast immer an die
// vorgegebenen Kleinschreib-Werte (siehe klassifizierung.js PROMPT), aber
// nicht ausnahmslos (echt gefunden: 3x "Familie" statt "familie") - ohne
// Normalisierung wuerden solche Ausreisser faelschlich als eigene,
// winzige Kategorie gezaehlt statt mit der echten zusammengefasst zu werden.
function merkmaleAusPin(pin) {
  let tags = {};
  try { tags = JSON.parse(pin.tags_json || '{}'); } catch (_) {}
  return {
    thema: tags.thema ? tags.thema.toLowerCase() : null,
    humor_typ: tags.humor_typ ? tags.humor_typ.toLowerCase() : null,
    format: tags.format ? tags.format.toLowerCase() : null,
    sprache_im_bild: pin.sprache_im_bild || null,
    quelle: pin.quelle || null,
    herzenBucket: herzenBucket(pin.herzen),
  };
}

function istPositiv(pin) { return !!(pin.verwendet || pin.schon_verwendet); }
function istNegativ(pin) { return !!pin.aussortiert; }

function gesamtQuote(entscheidungsPins) {
  let pos = 0, neg = 0;
  for (const pin of entscheidungsPins) {
    if (istPositiv(pin)) pos++; else if (istNegativ(pin)) neg++;
  }
  return pos + neg ? pos / (pos + neg) : 0.5;
}

// Trainiert aus einer Liste von Entscheidungs-Pins (jeweils istPositiv ODER
// istNegativ, alles andere wird ignoriert) eine Quoten-Tabelle.
function trainiere(entscheidungsPins) {
  const zaehler = {};
  for (const m of MERKMALE) zaehler[m] = {};
  for (const pin of entscheidungsPins) {
    const positiv = istPositiv(pin);
    if (!positiv && !istNegativ(pin)) continue;
    const merkmale = merkmaleAusPin(pin);
    for (const m of MERKMALE) {
      const wert = merkmale[m] ?? 'unbekannt';
      if (!zaehler[m][wert]) zaehler[m][wert] = { pos: 0, neg: 0 };
      if (positiv) zaehler[m][wert].pos++; else zaehler[m][wert].neg++;
    }
  }
  const quoten = {};
  for (const m of MERKMALE) {
    quoten[m] = {};
    for (const [wert, { pos, neg }] of Object.entries(zaehler[m])) {
      quoten[m][wert] = (pos + GLAETTUNG) / (pos + neg + 2 * GLAETTUNG);
    }
  }
  return { quoten, globalQuote: gesamtQuote(entscheidungsPins) };
}

// Bewertet EINEN Pin mit einem trainierten Modell - Mittelwert der
// geglaetteten Quoten ueber alle Merkmale. Ein in der Trainingsmenge nie
// gesehener Merkmalswert faellt auf die globale Durchschnittsquote zurueck
// (realistischer Default als pauschal 0.5, falls die Grundquote insgesamt
// deutlich darueber/darunter liegt).
function bewerte(pin, modell) {
  const merkmale = merkmaleAusPin(pin);
  let summe = 0, anzahl = 0;
  for (const m of MERKMALE) {
    const wert = merkmale[m] ?? 'unbekannt';
    const quote = modell.quoten[m][wert] ?? modell.globalQuote;
    summe += quote; anzahl++;
  }
  return anzahl ? summe / anzahl : modell.globalQuote;
}

module.exports = { merkmaleAusPin, istPositiv, istNegativ, trainiere, bewerte, gesamtQuote, herzenBucket, MERKMALE };
