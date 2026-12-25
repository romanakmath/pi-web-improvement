/**
 * Model hotkeys: switch the current session's model and thinking level from the
 * keyboard, e.g. Cmd+1 → Helium xhigh, Cmd+2 → GLM 5.4 max.
 *
 * pi-web switches models in exactly one place: the composer's onModelChange /
 * onThinkingLevelChange props — the same functions the toolbar's model picker
 * calls. This overlay reaches those props through the React fiber of the composer
 * textarea and calls them, so the switch behaves like a pick from the menu: a new
 * session keeps its client-side choice, an existing session gets the RPC pair
 * (set_model, then set_thinking_level), and the toolbar updates at once. Nothing
 * is POSTed behind the app's back, so its own state can never disagree with the
 * agent about the current model.
 *
 * Bindings come from /pi-web-model-hotkeys.txt: one `<key> = <provider>/<model>`
 * per line, optionally `@ <thinkingLevel>`; `#` starts a comment. The file is read
 * at load and refreshed periodically, so an edit is live once the apply script has
 * copied it into public/ — no restart, at most a reload.
 *
 * Keys are matched on the physical key (e.code) as well as e.key, so the chord
 * works on every keyboard layout. The chord is consumed (preventDefault +
 * stopImmediatePropagation in the capture phase): the app never sees it.
 *
 * window.__piWebModelHotkeys exposes counters, the last verdict and a step trace
 * (also on failures), which the verifier reads.
 */
(() => {
  "use strict";
  if (window.__piWebModelHotkeys) return;

  const state = { bindings: [], ignored: [], switches: 0, failures: 0, last: null, lastError: null, trace: [] };
  window.__piWebModelHotkeys = state;

  // Last steps with timestamps, for the verifier and for debugging a pi-web change.
  const trace = (what) => {
    state.trace.push(`${Date.now() % 1000000} ${what}`);
    if (state.trace.length > 30) state.trace.shift();
  };

  const fetchOrig = window.fetch.bind(window);
  let queue = Promise.resolve();

  // --- chords -----------------------------------------------------------------
  const NAMED = { esc: "escape", return: "enter", spacebar: " ", space: " " };

  function parseChord(text) {
    const parts = String(text).toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;
    const chord = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
    for (const part of parts.slice(0, -1)) {
      if (part === "ctrl" || part === "control") chord.ctrl = true;
      else if (part === "alt" || part === "option") chord.alt = true;
      else if (part === "shift") chord.shift = true;
      else if (part === "meta" || part === "cmd" || part === "command" || part === "super") chord.meta = true;
      else return null;
    }
    const key = parts[parts.length - 1];
    chord.key = NAMED[key] || key;
    if (!chord.key || ["ctrl", "alt", "shift", "meta"].includes(chord.key)) return null;
    return chord;
  }

  function eventChord(e) {
    const code = String(e.code || "");
    return {
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
      key: e.key === " " ? " " : String(e.key).toLowerCase(),
      code: /^Digit[0-9]$/.test(code) ? code.slice(5) : /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : code.toLowerCase(),
    };
  }

  function chordMatches(binding, c) {
    if (c.ctrl !== binding.ctrl || c.alt !== binding.alt || c.shift !== binding.shift || c.meta !== binding.meta) return false;
    return c.key === binding.key || c.code === binding.key;
  }

  function lookup(chord) {
    return state.bindings.find((b) => chordMatches(b.chord, chord)) || null;
  }
  state.lookup = lookup;

  // --- bindings file ------------------------------------------------------------
  // cmd+1 = meridian-agy/gemini-helium @ xhigh
  const LINE = /^(\S+(?:\s*\+\s*\S+)*)\s*=\s*([\w.-]+)\/([\w.:-]+)(?:\s*@\s*([\w.-]+))?$/;

  function parseBindings(text) {
    const out = [];
    const ignored = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trim();
      if (!line) continue;
      const m = LINE.exec(line);
      const chord = m && parseChord(m[1]);
      if (!m || !chord) {
        ignored.push(raw.trim());
        continue;
      }
      out.push({ chord, provider: m[2], modelId: m[3], thinkingLevel: m[4] || null, label: m[3] + (m[4] ? " · " + m[4] : "") });
    }
    return { bindings: out, ignored };
  }

  async function loadBindings() {
    try {
      const res = await fetchOrig("/pi-web-model-hotkeys.txt", { cache: "no-store" });
      if (!res.ok) return;
      const parsed = parseBindings(await res.text());
      state.bindings = parsed.bindings;
      state.ignored = parsed.ignored;
      if (parsed.ignored.length) console.warn("[model-hotkeys] ignored lines in pi-web-model-hotkeys.txt:", parsed.ignored);
    } catch {
      /* the file is served only once the apply script has copied it (next start) */
    }
  }

  // --- the app's own switch path ------------------------------------------------
  function composerProps() {
    const ta = document.querySelector("textarea.chat-input-textarea");
    if (!ta) return null;
    const key = Object.keys(ta).find((k) => k.startsWith("__reactFiber$"));
    if (!key) return null;
    let fiber = ta[key];
    for (let hops = 0; fiber && hops < 100; hops++) {
      const p = fiber.memoizedProps;
      if (p && typeof p === "object" && typeof p.onModelChange === "function") return p;
      fiber = fiber.return;
    }
    return null;
  }

  const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.modelId === b.modelId;
  const shown = (p) => (p?.model ? `${p.model.provider}/${p.model.modelId}${p.thinkingLevel ? " · " + p.thinkingLevel : ""}` : "none");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // The toolbar is React state: it lags the RPCs by a render or two, and after a
  // failed switch the app keeps its own switch flag (modelSwitching) up for seconds.
  // So poll the composer props instead of reading them once, and judge by what the
  // toolbar shows, never by the flag.
  async function waitFor(pred, ms) {
    const t0 = Date.now();
    for (;;) {
      const p = composerProps();
      if (!p || pred(p) || Date.now() - t0 > ms) return p;
      await sleep(50);
    }
  }

  // Runs the two handlers the picker uses, in the order the app uses them, waiting
  // for each to settle, and then takes the toolbar (the composer props) as ground
  // truth instead of trusting the calls to have worked.
  async function apply(binding) {
    let p = await waitFor((p) => !p.modelSwitching, 5000);
    if (!p) throw new Error("no composer on this page");
    if (p.modelSwitching) throw new Error("another model switch is still in progress");
    if (binding.thinkingLevel && typeof p.onThinkingLevelChange !== "function") throw new Error("this page cannot set a thinking level");
    // An unsaved session (draft key "new:<uuid>:<cwd>") keeps the choice client-side
    // until the first prompt. There the two calls must go out back-to-back, in one
    // synchronous turn: a level set after the model state has committed is dropped by
    // the app. An existing session is the opposite — it runs the app's own switch +
    // reload first, and the level must wait for that or the reload overwrites it.
    const unsaved = String(p.draftKey ?? "").startsWith("new:");
    trace(`apply ${binding.label} unsaved=${unsaved} draft=${p.draftKey} before=${shown(p)}`);
    const levelShown = (p) => !binding.thinkingLevel || binding.thinkingLevel === "auto" || p.thinkingLevel === binding.thinkingLevel;
    if (unsaved) {
      const model = p.onModelChange(binding.provider, binding.modelId);
      const level = binding.thinkingLevel ? p.onThinkingLevelChange(binding.thinkingLevel) : null;
      await Promise.all([model, level]);
      trace(`unsaved calls resolved → ${shown(composerProps())}`);
      p = (await waitFor((p) => sameModel(p.model, binding) && levelShown(p), 1500)) || p;
    } else {
      await p.onModelChange(binding.provider, binding.modelId);
      trace(`onModelChange resolved → ${shown(composerProps())}`);
      // The call resolves after the app's own switch + reload (also when that failed:
      // the app reverts the toolbar, posts a notice and resolves, but keeps its switch
      // flag up for seconds). Judge by what the toolbar shows after a short settle,
      // not by the flag and not by the call having resolved.
      p = (await waitFor((p) => sameModel(p.model, binding) && !p.modelSwitching, 1500)) || p;
      const switched = sameModel(p.model, binding);
      trace(`after settle → ${shown(p)} switched=${switched}`);
      if (binding.thinkingLevel && switched) {
        await p.onThinkingLevelChange(binding.thinkingLevel);
        trace(`onThinkingLevelChange(${binding.thinkingLevel}) resolved → ${shown(composerProps())}`);
      }
      p = (await waitFor((p) => levelShown(p), 1500)) || p;
    }
    trace(`verdict → ${shown(p)}`);
    const modelOk = sameModel(p.model, binding);
    const levelOk = levelShown(p);
    return { modelOk, levelOk, shown: shown(p) };
  }

  function hotkey(binding) {
    queue = queue.then(async () => {
      try {
        const r = await apply(binding);
        state.last = { binding, ok: r.modelOk && r.levelOk, shown: r.shown };
        if (r.modelOk && r.levelOk) {
          state.switches += 1;
          toast("→ " + binding.label);
        } else {
          state.failures += 1;
          state.lastError = `toolbar shows ${r.shown}`;
          toast(`Requested ${binding.label} — toolbar shows ${r.shown}`, true);
        }
      } catch (e) {
        state.failures += 1;
        state.lastError = String(e?.message || e);
        toast(`Model hotkey failed: ${state.lastError}`, true);
        console.error("[model-hotkeys]", e);
      }
    });
  }

  // --- feedback -------------------------------------------------------------------
  let toastEl = null;
  let toastTimer = 0;
  function toast(text, isError) {
    if (toastEl) toastEl.remove();
    clearTimeout(toastTimer);
    toastEl = document.createElement("div");
    toastEl.className = "pi-web-model-hotkeys-toast";
    toastEl.textContent = text;
    toastEl.style.cssText =
      "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483647;" +
      "padding:6px 12px;border-radius:8px;border:1px solid var(--border);background:var(--bg);" +
      `color:${isError ? "var(--text-danger,#e5484d)" : "var(--text)"};font:13px/1.4 system-ui,sans-serif;` +
      "box-shadow:0 6px 20px rgba(0,0,0,.18);pointer-events:none;white-space:nowrap";
    document.body.appendChild(toastEl);
    toastTimer = setTimeout(() => {
      toastEl?.remove();
      toastEl = null;
    }, isError ? 4000 : 1800);
  }

  // --- wiring ----------------------------------------------------------------------
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.repeat || e.isComposing || e.defaultPrevented) return;
      const binding = lookup(eventChord(e));
      if (!binding) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      hotkey(binding);
    },
    true,
  );

  loadBindings();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadBindings();
  });
  setInterval(loadBindings, 5000);
})();
