/**
 * No keyboard cancel of a running prompt, unless a chord is set.
 *
 * pi-web cancels a prompt by POSTing {type:"abort"} or {type:"abort_bash"} to
 * /api/agent/<id>. Both the Escape key and the Stop button end there, and
 * nothing else does. This overlay lets that POST through only when the user
 * activated a button (the Stop button) or pressed the chord in
 * /pi-web-abort-key.txt. Every other Escape behavior — menus, dialogs, search,
 * the terminal — is untouched, because the key event is never swallowed.
 *
 * An empty key file means no chord. The chord, when set, dispatches the app's
 * own Escape-to-stop path with the gate open, so shell-vs-agent cancel stays
 * the app's decision.
 */
(() => {
  "use strict";
  if (window.__piWebNoEscAbort) return;

  const ABORT_TYPES = new Set(["abort", "abort_bash"]);
  const state = { blocked: 0, allowed: 0, chord: null };
  window.__piWebNoEscAbort = state;

  let allowNext = false;
  // Cleared on a timer, not a microtask: pi-web's click handling invokes the
  // Stop button's handler after microtasks, and before the next macrotask.
  // A later Escape is a new key event, which disarms on its own.
  function arm() {
    allowNext = true;
    setTimeout(() => {
      allowNext = false;
    }, 0);
  }

  function parseChord(text) {
    const line = String(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (!line) return null;
    const parts = line.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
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
    const named = { esc: "escape", return: "enter", spacebar: " ", space: " " };
    chord.key = named[key] || key;
    if (!chord.key || chord.key === "ctrl" || chord.key === "alt" || chord.key === "shift" || chord.key === "meta") return null;
    return chord;
  }

  function eventKey(e) {
    if (e.key === " ") return " ";
    return e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
  }

  function isChord(e) {
    const c = state.chord;
    if (!c || e.repeat) return false;
    return e.ctrlKey === c.ctrl && e.altKey === c.alt && e.shiftKey === c.shift && e.metaKey === c.meta && eventKey(e) === c.key;
  }

  function composerTextarea() {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && active.classList.contains("chat-input-textarea")) return active;
    return document.querySelector("textarea.chat-input-textarea");
  }

  // Open the gate and run the app's own stop path (Escape in the composer).
  function triggerAppAbort() {
    const ta = composerTextarea();
    if (!ta) return;
    arm();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    ev.__piWebAbortSynth = true;
    ta.dispatchEvent(ev);
  }

  function abortTypeOf(input, init) {
    try {
      const raw = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      const url = new URL(raw, location.origin);
      if (!/^\/api\/agent\/[^/]+$/.test(url.pathname)) return null;
      const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method !== "POST") return null;
      const body = init?.body;
      if (typeof body !== "string") return null;
      const type = JSON.parse(body).type;
      return ABORT_TYPES.has(type) ? type : null;
    } catch {
      return null;
    }
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    if (abortTypeOf(input, init)) {
      if (!allowNext) {
        state.blocked += 1;
        return Promise.resolve(new Response(JSON.stringify({ data: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      }
      state.allowed += 1;
      allowNext = false;
    }
    return origFetch(input, init);
  };

  // Arm only for a real button activation. The microtask clears it, so a click
  // cannot authorize a later Escape. Escape itself is not swallowed.
  document.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    if (e.target instanceof Element && e.target.closest("button")) arm();
  }, true);

  document.addEventListener("keydown", (e) => {
    if (e.__piWebAbortSynth) return;
    if (!e.isTrusted) return;
    allowNext = false;
    if (!isChord(e)) return;
    e.preventDefault();
    e.stopPropagation();
    triggerAppAbort();
  }, true);

  async function loadChord() {
    try {
      const res = await origFetch("/pi-web-abort-key.txt", { cache: "no-store" });
      if (!res.ok) return;
      const chord = parseChord(await res.text());
      if (chord) state.chord = chord;
      else state.chord = null;
    } catch {
      /* key file is optional until the next pi-web start serves it */
    }
  }
  loadChord();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadChord();
  });
  setInterval(loadChord, 5000);
})();
