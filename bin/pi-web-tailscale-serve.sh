#!/bin/bash
# Idempotent: publish localhost:30141 on the tailnet via Tailscale Serve (HTTPS).
set -euo pipefail
export PATH="/Applications/Tailscale.app/Contents/MacOS:/opt/homebrew/bin:/usr/sbin:/usr/bin:/bin"

if ! tailscale status >/dev/null 2>&1; then
  echo "Tailscale is not logged in. Open the Tailscale menu bar app and log in, then re-run:" >&2
  echo "  $0" >&2
  exit 1
fi

backend=30141
if ! lsof -nP -iTCP:${backend} -sTCP:LISTEN >/dev/null 2>&1; then
  echo "pi-web is not listening on 127.0.0.1:${backend}" >&2
  echo "  launchctl kickstart -k gui/$(id -u)/com.agegr.pi-web" >&2
  exit 1
fi

# HTTPS on the machine's MagicDNS name, proxy to local pi-web.
# Persists in Tailscale state across restarts.
tailscale serve --bg "${backend}"

dns_name="$(tailscale status --json | /usr/bin/python3 -c 'import json,sys
d=json.load(sys.stdin)
print(((d.get("Self") or {}).get("DNSName") or "").strip().strip("."))
')"
echo "Serve status:"
tailscale serve status || true
echo
echo "URL: https://${dns_name}/"
echo "Password file: ${HOME}/.pi/agent/pi-web.env"
echo "Restarting pi-web so PI_WEB_ALLOWED_HOSTS picks up ${dns_name}"
launchctl kickstart -k "gui/$(id -u)/com.agegr.pi-web"
