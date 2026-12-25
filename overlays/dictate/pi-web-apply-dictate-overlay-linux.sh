#!/bin/bash
# Copy Deepgram overlay into the installed pi-web and inject the script tag.
# Linux version. Resolves the package root from the pi-web binary itself;
# handles both npm layouts:
#   - real path already inside the package:  .../@agegr/pi-web/bin/pi-web.js
#   - plain prefix layout:                   <prefix>/bin/pi-web → <prefix>/lib/node_modules/@agegr/pi-web
# Designed to run as a systemd ExecStartPre=+ (root). Idempotent. Exits 0
# quietly when pi-web is not where we expect.
set -euo pipefail
DICTATE_JS="$(cd "$(dirname "$0")" && pwd)/pi-web-dictate.js"

WEB_ROOT=""
if [[ -n "${PI_WEB_ROOT:-}" && -d "${PI_WEB_ROOT}" ]]; then
  WEB_ROOT="$PI_WEB_ROOT"
else
  PIWEB_REAL="$(readlink -f "$(command -v pi-web 2>/dev/null || true)" 2>/dev/null || true)"
  [[ -n "$PIWEB_REAL" ]] || exit 0
  case "$PIWEB_REAL" in
    *@agegr/pi-web/*)
      WEB_ROOT="${PIWEB_REAL%%@agegr/pi-web*}@agegr/pi-web" ;;
    *)
      PREFIX="$(dirname "$(dirname "$PIWEB_REAL")")"
      CAND="${PREFIX}/lib/node_modules/@agegr/pi-web"
      [[ -d "$CAND" ]] && WEB_ROOT="$CAND" ;;
  esac
fi
[[ -n "$WEB_ROOT" ]] || exit 0

[[ -f "$DICTATE_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$DICTATE_JS" "$WEB_ROOT/public/pi-web-dictate.js"

# Deepgram key for browser-side dictation (page is tailnet-only).
KEY_SRC="${PI_AGENT_DIR:-${HOME}/.pi/agent}/deepgram.key"
if [[ -f "$KEY_SRC" ]]; then
  cp "$KEY_SRC" "$WEB_ROOT/public/pi-web-dictate-key.txt"
  chmod 644 "$WEB_ROOT/public/pi-web-dictate-key.txt"
fi

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-dictate.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or "pi-web-dictate.js" in t:
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
PY
