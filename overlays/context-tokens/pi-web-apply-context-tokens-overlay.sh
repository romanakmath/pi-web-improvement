#!/bin/bash
# Context-tokens overlay for the installed pi-web: the footer always shows
# absolute "<used> / <window>" tokens (e.g. 42,808 / 1,000,000 · 4.3%) instead of
# the stock "5% / 1.0M" (desktop) or bare "5%" (mobile toolbar).
# Follows the same pattern as pi-web-apply-copy-tex-overlay.sh: copy the client
# script into public/ and inject the tag into the prerendered index.html.
# Idempotent; reapplied at every launch (also heals pi-web updates, which
# replace both files).
#
# Next.js 16 does NOT serve .next/server/app/index.html. It serves the copy in
# .next/server/route-cache/APP_PAGE/<hash>$/index.html, which is generated once
# (first boot after an install/update) from the former and then reused forever.
# A tag added to server/app/index.html later never reaches the browser unless
# every route-cache copy is patched too. The tag only takes effect after the
# next pi-web start (the entry is held in memory by the running process).
set -euo pipefail
CTX_JS="$(cd "$(dirname "$0")" && pwd)/pi-web-context-tokens.js"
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
[[ -n "$WEB_ROOT" && -f "$CTX_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$CTX_JS" "$WEB_ROOT/public/pi-web-context-tokens.js"
chmod 644 "$WEB_ROOT/public/pi-web-context-tokens.js"

HTMLS=("$WEB_ROOT/.next/server/app/index.html")
shopt -s nullglob
HTMLS+=("$WEB_ROOT"/.next/server/route-cache/APP_PAGE/*/'$'/index.html)
shopt -u nullglob
((${#HTMLS[@]})) || exit 0

"${PYTHON:-python3}" - "${HTMLS[@]}" <<'PY'
from pathlib import Path
import sys
tag = '<script src="/pi-web-context-tokens.js" defer></script>'
for name in sys.argv[1:]:
    html = Path(name)
    if not html.is_file():
        continue
    t = html.read_text()
    if tag in t or 'pi-web-context-tokens.js' in t:
        print(f"ok      {name}")
        continue
    i = t.rfind("</body></html>")
    if i < 0:
        print(f"SKIP    {name}: no </body></html>", file=sys.stderr)
        continue
    html.write_text(t[:i] + tag + t[i:])
    print(f"patched {name}")
PY
