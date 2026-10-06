// ecosystem.config.js - pm2-Konfiguration fuer den Sammler (`pinscout`).
//
// Ersetzt den bisherigen rohen "pm2 start index.js --name pinscout" (ohne
// jede Neustart-Bremse) - ein Bug, der den Prozess sofort nach dem Start
// abstuerzen liess (leere begriffe.json, siehe CLAUDE.md "Offene Punkte"
// vor diesem Fix), hat pm2 dadurch ~1x/Sekunde neu starten lassen
// (385.000+ Restarts gemessen), bis der Prozess manuell gestoppt wurde.
//
// Der Sammler bleibt (wie vorher) ein dauerhaft laufender pm2-Prozess -
// die Tagesplanung (Schritt 1.2: taeglich zu sammlerStartUhrzeit, Ende bei
// Ziel-Anzahl/Zeitlimit, Browser danach komplett schliessen) passiert
// INNERHALB von index.js selbst (liest sammlerStartUhrzeit live aus
// einstellungen.json, genau wie automatikBetrieb/quelleStartseiteAktiv) -
// bewusst NICHT ueber pm2s cron_restart, weil das eine feste, nur per
// Code-Deploy aenderbare Uhrzeit waere (Nutzer-Vorgabe: "in
// einstellungen.json aenderbar").
//
//   - autorestart + max_restarts + exp_backoff_restart_delay + min_uptime:
//     faengt einen ECHTEN, unerwarteten Absturz ab (Netzwerkfehler, Bug) -
//     bis zu 10 Versuche mit steigendem Abstand (5s, 10s, 20s, ...
//     pm2-Maximum 15min), dann gibt pm2 bewusst auf (Prozess bleibt im
//     Zustand "errored" stehen, siehe Web-UI-Warnung dafuer in web.js)
//     statt endlos zu haemmern. min_uptime: ein Start zaehlt nur als
//     "stabil", wenn der Prozess mindestens 60s lief - ein Sofort-Crash
//     (wie der alte Bug) zaehlt also sofort als Fehlversuch Richtung
//     max_restarts, statt den Zaehler nie zu erreichen.
module.exports = {
  apps: [
    {
      name: 'pinscout',
      script: 'index.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '60s',
      exp_backoff_restart_delay: 5000,
    },
  ],
};
