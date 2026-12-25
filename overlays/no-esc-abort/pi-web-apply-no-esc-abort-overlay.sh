#!/bin/bash
# No keyboard cancel of a running prompt. Copies the client script and the
# (usually empty) abort-chord file into public/, and injects the script tag.
# Idempotent; reapplied at every launch, which also heals pi-web updates.
#
# Next.js 16 serves .next/server/route-cache/APP_PAGE/<hash>$/index.html, not
# .next/server/app/index.html. The tag only takes effect after the next
# pi-web start.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NOESC_JS="${HERE}/pi-web-no-esc-abort.js"
KEY_FILE="${HERE}/pi-web-abort-key.txt"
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
[[ -n "$WEB_ROOT" && -f "$NOESC_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$NOESC_JS" "$WEB_ROOT/public/pi-web-no-esc-abort.js"
chmod 644 "$WEB_ROOT/public/pi-web-no-esc-abort.js"
if [[ -f "$KEY_FILE" ]]; then
  cp "$KEY_FILE" "$WEB_ROOT/public/pi-web-abort-key.txt"
  chmod 644 "$WEB_ROOT/public/pi-web-abort-key.txt"
fi

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-no-esc-abort.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or "pi-web-no-esc-abort.js" in t:
        print(f"ok      {name}")
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
    print(f"patched {name}")
PY
