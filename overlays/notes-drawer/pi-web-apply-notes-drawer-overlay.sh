#!/bin/bash
# Thin notes-drawer overlay for the installed pi-web: adds a toggle button and
# resizable <iframe> pointing to the independent pi-web-notes companion server.
# Follows the context-tokens / no-esc-abort pattern: patches BOTH
# .next/server/app/index.html and every Next.js 16 route-cache copy.
# Idempotent; reapplied at every launch (also heals pi-web updates).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
JS="${HERE}/pi-web-notes-drawer.js"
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
[[ -n "$WEB_ROOT" && -f "$JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$JS" "$WEB_ROOT/public/pi-web-notes-drawer.js"
chmod 644 "$WEB_ROOT/public/pi-web-notes-drawer.js"

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-notes-drawer.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or "pi-web-notes-drawer.js" in t:
        print(f"ok      {name}")
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
    print(f"patched {name}")
PY
