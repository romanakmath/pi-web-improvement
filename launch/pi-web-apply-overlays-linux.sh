#!/bin/bash
# Apply every pi-web overlay on a Linux systemd host (ExecStartPre=+).
# Never starts, restarts, or stops pi-web itself.
set -euo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"
BIN_DIR="${PI_WEB_BIN_DIR:-$(cd "$(dirname "$0")" && pwd)}"
export PI_AGENT_DIR="${PI_AGENT_DIR:-${HOME}/.pi/agent}"

for script in \
  pi-web-apply-dictate-overlay-linux.sh \
  pi-web-apply-dirpicker-overlay.sh \
  pi-web-apply-copy-tex-overlay.sh \
  pi-web-apply-context-tokens-overlay.sh \
  pi-web-apply-no-esc-abort-overlay.sh \
  pi-web-apply-model-hotkeys-overlay.sh \
  pi-web-apply-notes-drawer-overlay.sh; do
  if [[ -x "${BIN_DIR}/${script}" ]]; then
    "${BIN_DIR}/${script}" || echo "warning: ${script} failed" >&2
  else
    echo "warning: missing executable ${BIN_DIR}/${script}" >&2
  fi
done
