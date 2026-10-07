// Ermittelt die AKTUELLE oeffentliche Adresse des Memecutter-Tunnels
// (pm2-Prozess mc-tunnel, cloudflared Quick Tunnel) fuer den Zuordnen-
// Erfolgshinweis ("im Memecutter öffnen"). Quick Tunnels haben KEINE feste
// Adresse - sie bekommen bei jedem Neustart eine neue zufaellige
// trycloudflare.com-URL und stehen nirgends fest konfiguriert, nur im
// pm2-Log (siehe /root/tunnel-urls.sh, dieselbe Methode). Deshalb wird die
// Adresse hier bei JEDEM Aufruf frisch aus dem Log gelesen, statt sie
// einmalig in .env einzutragen - eine Aenderung (Tunnel-Neustart) wirkt
// sich dadurch sofort aus, ohne pinscout-web neu zu starten.
const fs = require('fs');

const LOG_PATH = '/root/.pm2/logs/mc-tunnel-error.log';
const URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/g;

function memecutterTunnelUrlErmitteln() {
  let inhalt;
  try {
    inhalt = fs.readFileSync(LOG_PATH, 'utf8');
  } catch (_) {
    return null;
  }
  const treffer = inhalt.match(URL_REGEX);
  if (!treffer || !treffer.length) return null;
  return treffer[treffer.length - 1];
}

module.exports = { memecutterTunnelUrlErmitteln };
