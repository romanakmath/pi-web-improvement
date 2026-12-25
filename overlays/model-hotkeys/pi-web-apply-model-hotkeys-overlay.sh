#!/bin/bash
# Model hotkeys (Cmd+1/2/3 → model + thinking level). Copies the client script and
# the bindings file into public/, and injects the script tag. Idempotent; reapplied
# at every launch, which also heals pi-web updates.
#
# Next.js 16 serves .next/server/route-cache/APP_PAGE/<hash>$/index.html, not
# .next/server/app/index.html. The tag only takes effect after the next pi-web start;
# a changed script or bindings file is live on the next page reload.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HOTKEYS_JS="${HERE}/pi-web-model-hotkeys.js"
HOTKEYS_TXT="${HERE}/pi-web-model-hotkeys.txt"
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
[[ -n "$WEB_ROOT" && -f "$HOTKEYS_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$HOTKEYS_JS" "$WEB_ROOT/public/pi-web-model-hotkeys.js"
chmod 644 "$WEB_ROOT/public/pi-web-model-hotkeys.js"
if [[ -f "$HOTKEYS_TXT" ]]; then
  cp "$HOTKEYS_TXT" "$WEB_ROOT/public/pi-web-model-hotkeys.txt"
  chmod 644 "$WEB_ROOT/public/pi-web-model-hotkeys.txt"
fi

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-model-hotkeys.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or "pi-web-model-hotkeys.js" in t:
        print(f"ok      {name}")
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
    print(f"patched {name}")
PY
