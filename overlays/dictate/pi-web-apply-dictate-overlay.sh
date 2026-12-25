#!/bin/bash
# Copy Deepgram overlay into the installed pi-web and inject the script tag.
set -euo pipefail
HOME_DIR="${HOME:?HOME must be set}"
DICTATE_JS="$(cd "$(dirname "$0")" && pwd)/pi-web-dictate.js"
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
[[ -n "$WEB_ROOT" && -f "$DICTATE_JS" && -d "$WEB_ROOT/public" ]] || exit 0
cp "$DICTATE_JS" "$WEB_ROOT/public/pi-web-dictate.js"

# Deepgram key for browser-side dictation (page is localhost + tailnet only).
# Source: ~/.pi/agent/deepgram.key first, else DEEPGRAM_API_KEY exported in a
# shell rc (the launchd context never loads those, so we scrape it here).
KEY_SRC="${PI_AGENT_DIR:-${HOME_DIR}/.pi/agent}/deepgram.key"
KEY_VALUE=""
if [[ -s "$KEY_SRC" ]]; then
  KEY_VALUE="$(head -n 1 "$KEY_SRC" | tr -d '[:space:]')"
fi
if [[ -z "$KEY_VALUE" ]]; then
  KEY_LINE="$(grep -h '^[[:space:]]*export[[:space:]][[:space:]]*DEEPGRAM_API_KEY=' \
    "${HOME_DIR}/.zshrc" "${HOME_DIR}/.zprofile" "${HOME_DIR}/.zshenv" \
    "${HOME_DIR}/.bashrc" "${HOME_DIR}/.bash_profile" 2>/dev/null | head -n 1)"
  if [[ -n "$KEY_LINE" ]]; then
    KEY_VALUE="${KEY_LINE#*=}"                  # drop 'export DEEPGRAM_API_KEY='
    KEY_VALUE="${KEY_VALUE%%$'\r'}"             # strip CR
    KEY_VALUE="${KEY_VALUE%%[[:space:]]*}"      # strip trailing spaces/comments gap
    KEY_VALUE="${KEY_VALUE%\"}"                # strip optional quotes
    KEY_VALUE="${KEY_VALUE#\"}"
    KEY_VALUE="${KEY_VALUE%\'}"
    KEY_VALUE="${KEY_VALUE#\'}"
  fi
fi
if [[ -n "$KEY_VALUE" ]]; then
  printf '%s\n' "$KEY_VALUE" > "$WEB_ROOT/public/pi-web-dictate-key.txt"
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
