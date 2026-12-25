#!/bin/bash
set -euo pipefail
export HOME="${HOME:?HOME must be set}"
export PATH="/Applications/Tailscale.app/Contents/MacOS:/opt/homebrew/bin:/usr/sbin:/usr/bin:/bin"
ENV_FILE="${HOME}/.pi/agent/pi-web.env"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "missing $ENV_FILE" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

# Tailscale Serve sends the MagicDNS Host header; Next.js rejects it unless allowed.
if command -v tailscale >/dev/null 2>&1; then
  dns_name="$(tailscale status --json 2>/dev/null | /usr/bin/python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  n=(d.get("Self") or {}).get("DNSName") or ""
  print(n.strip().strip("."))
except Exception:
  pass
' 2>/dev/null || true)"
  if [[ -n "${dns_name}" ]]; then
    if [[ -n "${PI_WEB_ALLOWED_HOSTS:-}" ]]; then
      export PI_WEB_ALLOWED_HOSTS="${PI_WEB_ALLOWED_HOSTS},${dns_name}"
    else
      export PI_WEB_ALLOWED_HOSTS="${dns_name}"
    fi
  fi
fi

"${HOME}/.pi/agent/bin/pi-web-apply-dictate-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-dirpicker-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-copy-tex-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-context-tokens-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-no-esc-abort-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-model-hotkeys-overlay.sh" || true
"${HOME}/.pi/agent/bin/pi-web-apply-notes-drawer-overlay.sh" || true
exec /opt/homebrew/bin/pi-web --hostname 127.0.0.1 --port 30141 --no-open
