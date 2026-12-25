#!/bin/bash
# Directory-picker overlay for the installed pi-web: fetch timeout + path
# autocomplete. Follows the same pattern as pi-web-apply-dictate-overlay.sh:
# copy the client script into public/ and inject the tag into the prerendered
# index.html. Idempotent; reapplied at every launch (also heals pi-web updates,
# which replace both files).
set -euo pipefail
ENHANCE_JS="$(cd "$(dirname "$0")" && pwd)/pi-web-dirpicker-enhance.js"
WEB_ROOT=""
if [[ -n "${PI_WEB_ROOT:-}" && -d "${PI_WEB_ROOT}" ]]; then
  WEB_ROOT="$PI_WEB_ROOT"
elif [[ -d "/opt/homebrew/lib/node_modules/@agegr/pi-web" ]]; then
  WEB_ROOT="/opt/homebrew/lib/node_modules/@agegr/pi-web"
else
  PIWEB_REAL="$(readlink -f "$(command -v pi-web 2>/dev/null || true)" 2>/dev/null || true)"
  case "$PIWEB_REAL" in
    *@agegr/pi-web/*) WEB_ROOT="${PIWEB_REAL%%@agegr/pi-web*}@agegr/pi-web" ;;
    *)
      if [[ -n "$PIWEB_REAL" ]]; then
        CAND="$(dirname "$(dirname "$PIWEB_REAL")")/lib/node_modules/@agegr/pi-web"
        [[ -d "$CAND" ]] && WEB_ROOT="$CAND"
      fi ;;
  esac
fi
[[ -n "$WEB_ROOT" && -f "$ENHANCE_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$ENHANCE_JS" "$WEB_ROOT/public/pi-web-dirpicker-enhance.js"
chmod 644 "$WEB_ROOT/public/pi-web-dirpicker-enhance.js"

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-dirpicker-enhance.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or "pi-web-dirpicker-enhance.js" in t:
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
PY
