#!/bin/bash
# Deploy this repo into ~/.pi/agent/bin, where the LaunchAgent
# (com.agegr.pi-web) and the launch script expect the files by name.
#
# Safe to run while pi-web is running: it only copies files and never
# restarts anything. HTML/script changes take effect at the next pi-web
# start; a changed public/*.js is picked up on the next page reload.
#
#   bin/install.sh            deploy
#   bin/install.sh --check    report drift only, change nothing (exit 1 on drift)
#
# The abort-chord file (pi-web-abort-key.txt) is user configuration: it is
# deployed only if absent, never overwritten, so a chord set on the machine
# survives a re-install.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_FILE="${PI_WEB_LOCAL_CONFIG:-$REPO/local.env}"
if [[ -f "$CONFIG_FILE" ]]; then
  while IFS='=' read -r k v; do
    [[ -z "$k" || "$k" =~ ^[[:space:]]*# ]] && continue
    k="${k//[[:space:]]/}"
    [[ -z "${!k+x}" ]] && export "$k=$v"
  done < "$CONFIG_FILE"
fi
PI_HOME="${PI_HOME:-${HOME:?HOME must be set}}"
DEST="${PI_WEB_BIN_DIR:-${PI_AGENT_DIR:-${PI_HOME}/.pi/agent}/bin}"
CHECK=0
[[ "${1:-}" == "--check" ]] && CHECK=1

# Source of truth: every file the runtime needs, by its deployed name.
# pi-web-abort-key.txt and pi-web-model-hotkeys.txt are handled separately
# (user config, see below).
files=(
  "launch/pi-web-launch.sh"
  "launch/pi-web-apply-overlays-linux.sh"
  "bin/pi-web-tailscale-serve.sh"
  "overlays/context-tokens/pi-web-context-tokens.js"
  "overlays/context-tokens/pi-web-apply-context-tokens-overlay.sh"
  "overlays/context-tokens/pi-web-verify-context-tokens.mjs"
  "overlays/copy-tex/pi-web-copy-tex.js"
  "overlays/copy-tex/pi-web-apply-copy-tex-overlay.sh"
  "overlays/dictate/pi-web-dictate.js"
  "overlays/dictate/pi-web-apply-dictate-overlay.sh"
  "overlays/dictate/pi-web-apply-dictate-overlay-linux.sh"
  "overlays/dirpicker-enhance/pi-web-dirpicker-enhance.js"
  "overlays/dirpicker-enhance/pi-web-apply-dirpicker-overlay.sh"
  "overlays/model-hotkeys/pi-web-model-hotkeys.js"
  "overlays/model-hotkeys/pi-web-apply-model-hotkeys-overlay.sh"
  "overlays/model-hotkeys/pi-web-verify-model-hotkeys.mjs"
  "overlays/no-esc-abort/pi-web-no-esc-abort.js"
  "overlays/no-esc-abort/pi-web-apply-no-esc-abort-overlay.sh"
  "overlays/no-esc-abort/pi-web-verify-no-esc-abort.mjs"
  "overlays/notes-drawer/pi-web-notes-drawer.js"
  "overlays/notes-drawer/pi-web-apply-notes-drawer-overlay.sh"
  "overlays/notes-drawer/pi-web-verify-notes-drawer.mjs"
  "overlays/notes-drawer/pi-web-verify-notes-links.mjs"
)
# The launch script execs the installers directly (not via `bash`), so they
# must carry the executable bit or launchd silently skips them (|| true).
exec_files=(
  pi-web-launch.sh pi-web-apply-overlays-linux.sh pi-web-tailscale-serve.sh
  pi-web-apply-context-tokens-overlay.sh pi-web-apply-copy-tex-overlay.sh
  pi-web-apply-dictate-overlay.sh pi-web-apply-dictate-overlay-linux.sh
  pi-web-apply-dirpicker-overlay.sh pi-web-apply-no-esc-abort-overlay.sh
  pi-web-apply-model-hotkeys-overlay.sh pi-web-apply-notes-drawer-overlay.sh
)

drift=0
is_exec() { case " ${exec_files[*]} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
for rel in "${files[@]}"; do
  src="$REPO/$rel"
  name="$(basename "$rel")"
  dst="$DEST/$name"
  [[ -f "$src" ]] || { echo "missing in repo: $rel" >&2; exit 2; }
  want_exec=0; is_exec "$name" && want_exec=1
  if [[ -f "$dst" ]] && cmp -s "$src" "$dst"; then
    # Content is current; make sure the mode is too (launchd execs these directly).
    has_exec=0; [[ -x "$dst" ]] && has_exec=1
    if [[ "$has_exec" == "$want_exec" ]]; then continue; fi
    if (( CHECK )); then echo "wrong mode: $name"; drift=1; continue; fi
    (( want_exec )) && chmod 755 "$dst" || chmod 644 "$dst"
    echo "re-chmod: $name"
    continue
  fi
  if (( CHECK )); then
    echo "differs: $name"
    drift=1
    continue
  fi
  cp "$src" "$dst"
  (( want_exec )) && chmod 755 "$dst" || chmod 644 "$dst"
  echo "deployed: $name"
done

# User config: the abort chord and model hotkeys. Deploy defaults only once
# so machine-local bindings (e.g. a server without Meridian) survive re-installs.
for cfg_rel in \
  "overlays/no-esc-abort/pi-web-abort-key.txt" \
  "overlays/model-hotkeys/pi-web-model-hotkeys.txt"; do
  cfg_src="$REPO/$cfg_rel"
  cfg_name="$(basename "$cfg_rel")"
  cfg_dst="$DEST/$cfg_name"
  if [[ ! -f "$cfg_dst" ]]; then
    if (( CHECK )); then
      echo "missing: $cfg_name"
      drift=1
    else
      cp "$cfg_src" "$cfg_dst"; chmod 644 "$cfg_dst"
      echo "deployed: $cfg_name (default)"
    fi
  fi
done

if (( CHECK )); then
  (( drift )) && { echo "drift detected — run bin/install.sh to deploy"; exit 1; }
  echo "up to date: $DEST"
  exit 0
fi

# The launch script must be executable no matter what (launchd runs it).
chmod 755 "$DEST/pi-web-launch.sh"
echo "done — files are live on the next pi-web start / page reload"
