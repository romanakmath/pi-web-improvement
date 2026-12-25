#!/bin/bash
# Render launch/com.agegr.pi-web.plist or systemd/pi-web.service using values
# from gitignored local.env (env vars override local.env; falls back to current
# $USER / $HOME defaults). Prints rendered output to stdout.
#
# Usage:
#   bin/render-service.sh launchd   > ~/Library/LaunchAgents/com.agegr.pi-web.plist
#   bin/render-service.sh systemd   | sudo tee /etc/systemd/system/pi-web.service >/dev/null
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-}"
CONFIG_FILE="${PI_WEB_LOCAL_CONFIG:-$REPO/local.env}"

if [[ -f "$CONFIG_FILE" ]]; then
  while IFS='=' read -r k v; do
    [[ -z "$k" || "$k" =~ ^[[:space:]]*# ]] && continue
    k="${k//[[:space:]]/}"
    [[ -z "${!k+x}" ]] && export "$k=$v"
  done < "$CONFIG_FILE"
fi

PI_USER="${PI_USER:-$(id -un)}"
PI_HOME="${PI_HOME:-${HOME:?HOME must be set}}"
PI_AGENT_DIR="${PI_AGENT_DIR:-${PI_HOME}/.pi/agent}"
PI_WEB_BIN_DIR="${PI_WEB_BIN_DIR:-${PI_AGENT_DIR}/bin}"
PI_WEB_ALLOWED_HOSTS="${PI_WEB_ALLOWED_HOSTS:-example.ts.net}"

case "$TARGET" in
  launchd) SRC="$REPO/launch/com.agegr.pi-web.plist" ;;
  systemd) SRC="$REPO/systemd/pi-web.service" ;;
  *) echo "usage: $0 {launchd|systemd}" >&2; exit 2 ;;
esac

sed \
  -e "s|__USER__|${PI_USER}|g" \
  -e "s|__HOME__|${PI_HOME}|g" \
  -e "s|__AGENT_DIR__|${PI_AGENT_DIR}|g" \
  -e "s|__PI_WEB_BIN__|${PI_WEB_BIN_DIR}|g" \
  -e "s|__ALLOWED_HOSTS__|${PI_WEB_ALLOWED_HOSTS}|g" \
  "$SRC"
