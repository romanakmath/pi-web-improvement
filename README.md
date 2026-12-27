# pi-web-improvement

Tweaks for the installed [`@agegr/pi-web`](https://github.com/agegr/pi-web) package, kept
outside it so `npm` updates never clobber them. No source fork: every overlay is a small
client script injected into the page at start.

## How it is wired

```
LaunchAgent com.agegr.pi-web ─▶ ~/.pi/agent/bin/pi-web-launch.sh ─▶ apply every overlay ─▶ exec pi-web
```

This repo is the **source of truth**. `~/.pi/agent/bin/` is a deployed copy — the LaunchAgent
and the launch script address files there by name, so that path is fixed.

```bash
bin/install.sh            # deploy into ~/.pi/agent/bin (safe while pi-web runs)
bin/install.sh --check    # report drift only
```

An overlay = client JS in `overlays/<name>/` + `pi-web-apply-<name>-overlay.sh`, which copies
the JS into `<pi-web>/public/` and injects a `<script defer>` into the prerendered
`index.html`. Re-applied at every start, so pi-web updates (which replace `.next/` and
`public/`) heal themselves.

## Overlays

| dir | what |
|---|---|
| `context-tokens` | footer always shows `<used> / <window> · <p>%` in absolute tokens, as its first, never-clipped item (unknown states stay visible: `? / 480,000`, `? / ?`) |
| `copy-tex` | Cmd+C copies KaTeX as LaTeX |
| `dictate` | Deepgram dictation (`pi-web-apply-dictate-overlay-linux.sh` for a systemd host) |
| `dirpicker-enhance` | directory picker: fetch timeout + path autocomplete |
| `no-esc-abort` | no key cancels a running prompt unless a chord is set in `pi-web-abort-key.txt` (empty now); the Stop button is unchanged; Escape still closes menus and dialogs |
| `model-hotkeys` | keyboard model switching, e.g. `cmd+1` → Helium xhigh, `cmd+2` → GLM 5.4 max, `cmd+3` → GLM 5.3 Flash max, `cmd+4` → Neon xhigh; bindings in `pi-web-model-hotkeys.txt` (`<key> = <provider>/<model> [@ <level>]`, one per line) |
| `notes-drawer` | toggle button + resizable `<iframe>` drawer embedding the independent `pi-web-notes` server (`127.0.0.1:30142` locally, `/notes/` on Tailscale) + `postMessage` composer-insert & vault-note link routing (plain click → drawer, Cmd/Ctrl/middle-click → new tab; config fetched from `/api/config`; never hijacks non-notes or when `pi-web-notes` is down) |

## Design invariant (single owner)

Each component owns the one thing it actually knows — never duplicate rules or re-derive state via heuristics when an authoritative layer already owns it:

- **`~/Dropbox/Code/lute`** owns Markdown parsing and Markdown-to-DOM line numbers (opt-in `SetHashtag`, `SetDate`, `SetSourceLine`).
- **`pi-web-notes`** owns vault boundaries (`vaultRoot`, `excluded`, `noteExtensions`, `parentOrigins`) and serves them at `GET /api/config`.
- **`notes-drawer`** is only a thin router from `pi-web` links into `pi-web-notes` — it fetches `/api/config` instead of hardcoding vault rules, resolves relative links from cached `/api/sessions` metadata (chat) or `.file-viewer-path[title]` (FileViewer preview) without React fiber reading, and passes everything else through untouched.

## Rules learned the hard way

- **Never restart pi-web from an agent session** — it kills running sessions. HTML changes
  take effect only at the next start: apply, verify read-only, then ask for a manual restart.
- **Next.js 16 serves `.next/server/route-cache/APP_PAGE/<hash>$/index.html`, not
  `.next/server/app/index.html`.** That copy is generated once (first start after an
  install/update) and reused forever, so a tag added later must be patched into every copy —
  `pi-web-apply-context-tokens-overlay.sh` and `pi-web-apply-no-esc-abort-overlay.sh` do; the
  other three installers only patch `server/app/index.html` (fine after an update, when the
  copy is regenerated from it).
- **model-hotkeys never switches a model behind the app's back.** pi-web switches in one place,
  the composer's `onModelChange` / `onThinkingLevelChange` props (what the toolbar picker calls).
  The overlay reaches them through the React fiber of `textarea.chat-input-textarea` and then takes
  the composer props as ground truth — a mismatch is a red toast, not a claimed success. The chord is
  consumed in the capture phase, so the app never sees it. Two timing rules learned the hard way:
  an **existing** session needs `set_model` → app reload → *then* `set_thinking_level` (too early and
  the reload drops the level; after a *failed* switch the app keeps `modelSwitching` up for ~10 s, so
  never key on that flag), while an **unsaved** session (`draftKey` `new:<uuid>:<cwd>`) needs both calls
  in one synchronous turn (a level set after the model state committed is dropped). If pi-web renames
  those props, the verify script is the first to say so.
- **Inside VS Code (Simple Browser) `cmd+1/2/3` never reach the page until VS Code lets go of
  them**: `workbench.action.focusFirst/Second/ThirdEditorGroup` are bound to `cmd+1/2/3` with no
  `when` clause, and a webview forwards keydown to the workbench first. Remove them once in
  `keybindings.json` (`-workbench.action.focusFirstEditorGroup` etc., keys `cmd+1`, `cmd+2`, `cmd+3`)
  or via Keyboard Shortcuts → search `cmd+1` → right-click → Remove Keybinding.
- `public/` files are read from disk per request (a JS fix goes live on reload — but a *new*
  file is only listed after a restart); the file list and the HTML are snapshotted at start.
- The page's state poll is `GET /api/agent/<id>?systemPrompt=0` → `{running, state:{contextUsage}}`,
  side-effect free (`{running:false}` instead of starting a session).
- **Cancelling a prompt is exactly one request**: `POST /api/agent/<id>` with
  `{type:"abort"}` or `{type:"abort_bash"}`. Escape and the Stop button both end there.
  `no-esc-abort` gates that request instead of guessing from key events or DOM.
- Desktop toolbar: the session button is the only row item with `min-width: 0`, so pi-web
  starves it to nothing on narrow rows — the context-tokens overlay gives it a min-width.

## Verify (read-only — every non-GET request is blocked)

```bash
node ~/.pi/agent/bin/pi-web-verify-context-tokens.mjs            # what pi-web serves
node ~/.pi/agent/bin/pi-web-verify-context-tokens.mjs --inject   # local JS, before a restart
node ~/.pi/agent/bin/pi-web-verify-no-esc-abort.mjs [--inject]
node ~/.pi/agent/bin/pi-web-verify-model-hotkeys.mjs [--inject]
```

They drive a headless Edge with a throwaway profile against a *running* session and never
send a prompt, lease, or abort. The model-hotkeys verifier points one chord at a provider that
does not exist, presses it as a trusted key, and proves the app's own `set_model` POST was
reached — and blocked at the gate, so the session keeps its model.

### A change is NOT live until pi-web has been restarted

The overlay tag is snapshotted into the running server's HTML at start, and new `public/`
files are only listed after a start. After `bin/install.sh` the fix is on disk but **not in
the browser** until you restart pi-web. Without `--inject`, the verifier reports exactly that:

```
FAIL  served HTML includes the overlay  — needs a pi-web start
```

`--inject` only proves the *script* works by loading it into a fresh test page; it says nothing
about what your browser is running. Do not mistake a green `--inject` run for a live fix.

The same goes double for an `npm i -g @agegr/pi-web` **update while pi-web runs**: the old process
keeps serving the HTML it snapshotted at start, but the update replaced `.next/`, so 11 of its 18
chunks are gone (500) and every fresh page load is blank until the next start. The start is not
optional after an update.

### End-to-end test (sends a real prompt and a real abort)

`overlays/no-esc-abort/e2e-test.mjs` starts a second pi-web on port 30199, starts a prompt,
presses Escape three times as a trusted key event on the focused composer, then clicks Stop.
It refuses to run against port 30141. Use it to prove the whole chain before asking for a
restart of the main server:

```bash
PI_WEB_IDLE_TIMEOUT_MS=3600000 /opt/homebrew/bin/pi-web --hostname 127.0.0.1 --port 30199 --no-open &
PI_WEB_URL=http://127.0.0.1:30199 node overlays/no-esc-abort/e2e-test.mjs
PI_WEB_URL=http://127.0.0.1:30199 node overlays/model-hotkeys/e2e-test.mjs   # one tiny prompt to glm-5.3-flash, then cmd+1/2/3; deletes its /tmp sessions
```

## Files outside this repo

Never committed: `~/.pi/agent/pi-web.env` (idle timeout, optional `PI_WEB_PASSWORD`),
`~/.pi/agent/deepgram.key` (read by the dictate installer at launch and copied into
`public/pi-web-dictate-key.txt` — localhost/tailnet only).

## Install on a new machine

1. `npm i -g @agegr/pi-web`.
2. Copy `local.env.example` to `local.env` (gitignored) and fill in your user,
   home path, agent/bin dirs, and Tailscale host (optional for `bin/install.sh`,
   used by `bin/render-service.sh` and `pi-web-verify-notes-links.mjs`).
3. Run `bin/install.sh`.
4. Render the LaunchAgent: `bin/render-service.sh launchd > ~/Library/LaunchAgents/com.agegr.pi-web.plist`,
   then `launchctl load` it. Create `~/.pi/agent/pi-web.env` (see the comments in
   the tail of `pi-web.env` for the password trade-off).
5. To expose it on the tailnet: `~/.pi/agent/bin/pi-web-tailscale-serve.sh` (restarts
   pi-web — run it yourself, not from an agent).

## Install on a systemd host (Linux)

1. `npm i -g @agegr/pi-web` (pin to the same version as your desktop). On 0.25.0+,
   `pi-web` rotates `.next/server/preview-props.json` at startup, so make `.next`
   and `public` writable by the service user:
   `sudo chown -R <user>:<user> <pi-web-pkg>/.next <pi-web-pkg>/public`.
2. Clone or copy this repo to the server, copy `local.env.example` to `local.env`
   (gitignored), fill in your paths and `PI_WEB_ALLOWED_HOSTS` (include `:port` if
   Tailscale Serve uses a non-443 port), then run `bin/install.sh` (deploys to
   `~/.pi/agent/bin`; `pi-web-abort-key.txt` and `pi-web-model-hotkeys.txt` are only
   written if absent so machine-local bindings survive re-installs).
3. Render and install the unit:
   `bin/render-service.sh systemd | sudo tee /etc/systemd/system/pi-web.service >/dev/null`
   then `sudo systemctl daemon-reload`.
4. In a quiet window (no running sessions), restart manually:
   `sudo systemctl restart pi-web`. Every overlay installer resolves the package root
   from `PI_WEB_ROOT`, Homebrew, or `readlink -f "$(command -v pi-web)"`.

