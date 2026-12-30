/**
 * Thin notes-drawer overlay for pi-web.
 *
 * Embeds the independent `pi-web-notes` companion server in a resizable
 * right-side drawer <iframe> (or full-screen sheet on narrow screens), keeping
 * zero coupling between pi-web releases and the Vditor editor.
 *
 * URL selection:
 *   - On 127.0.0.1 / localhost -> http://127.0.0.1:30142/
 *   - On any remote host (e.g. Tailscale MagicDNS) -> <origin>/notes/
 *
 * Bridges postMessage with the iframe origin:
 *   - iframe -> parent: { type: "pi-notes:ready", vaultRoot }
 *   - iframe -> parent: { type: "pi-notes:insert", text, mode: "append" | "replace" }
 *   - iframe -> parent: { type: "pi-notes:close" }
 *   - iframe -> parent: { type: "pi-notes:active-note", path, relPath }
 *   - iframe -> parent: { type: "pi-notes:open-result", requestId, ok, relPath, status, ... }
 *   - parent -> iframe: { type: "pi-notes:open", requestId, relPath, lines? }
 *
 * Vault-note link routing:
 *   - Single owner: loads vaultRoot, excluded, and noteExtensions from
 *     GET <NOTES_URL>api/config (never duplicates vault rules; fails open to
 *     pi-web's built-in preview when pi-web-notes is unreachable).
 *   - Plain click opens in the drawer (URL boot on first load, postMessage when live).
 *   - Cmd/Ctrl-click and middle-click open pi-web-notes in a new tab.
 *   - Never reads React fiber internals: file:// links carry absolute paths;
 *     relative links use cached GET /api/sessions metadata (chat) or
 *     .file-viewer-path[title] (FileViewer preview).
 *
 * Escape only closes the drawer when the drawer is open and focused; it never
 * dispatches Escape to pi-web's composer (respects no-esc-abort).
 */
(() => {
  "use strict";
  if (window.__piWebNotesDrawer) return;
  if (location.protocol !== "http:" && location.protocol !== "https:") return;

  const isLocal = location.hostname === "127.0.0.1" || location.hostname === "localhost" || location.hostname === "[::1]";
  const NOTES_URL = isLocal ? "http://127.0.0.1:30142/" : `${location.origin}/notes/`;
  const NOTES_ORIGIN = new URL(NOTES_URL).origin;
  const KEY_OPEN = "pi-web-notes:open";
  const KEY_WIDTH = "pi-web-notes:width";
  const KEY_PIN = "pi-web-notes:pin";
  const MIN_W = 360;
  const MAX_W = 1100;

  let open = localStorage.getItem(KEY_OPEN) === "1";
  let pinned = localStorage.getItem(KEY_PIN) !== "0";
  let width = Math.max(MIN_W, Math.min(MAX_W, Number(localStorage.getItem(KEY_WIDTH)) || 620));
  let loaded = false;
  let lastActiveNote = null;
  let notesConfig = null;
  let iframeReady = false;
  let reqSeq = 0;
  const pendingOpen = new Map();
  const readyWaiters = new Set();
  const sessionCwdCache = new Map();
  let sessionsFetchedAt = 0;
  let sessionsFetchInFlight = null;

  async function fetchNotesConfig() {
    try {
      const res = await fetch(`${NOTES_URL}api/config`, { cache: "no-store" });
      if (!res.ok) return null;
      const cfg = await res.json();
      if (cfg && typeof cfg.vaultRoot === "string" && cfg.vaultRoot) {
        const vaultRoot = cfg.vaultRoot.replace(/\/+$/, "");
        notesConfig = {
          vaultRoot,
          roots:
            Array.isArray(cfg.roots) && cfg.roots.length > 0
              ? cfg.roots
                  .map((r) => ({ id: r?.id ?? null, root: String(r?.root ?? "").replace(/\/+$/, "") }))
                  .filter((r) => r.root)
              : [{ id: null, root: vaultRoot }],
          excluded: Array.isArray(cfg.excluded) ? cfg.excluded : [],
          noteExtensions: Array.isArray(cfg.noteExtensions)
            ? cfg.noteExtensions.map((e) => String(e).toLowerCase())
            : [".md", ".markdown", ".txt"],
        };
        return notesConfig;
      }
    } catch {
      // pi-web-notes unreachable — leave pi-web links untouched.
    }
    return null;
  }

  const configReady = fetchNotesConfig();

  function activeSessionId() {
    try {
      return new URLSearchParams(location.search).get("session") || null;
    } catch {
      return null;
    }
  }

  function refreshSessionsCache(force = false) {
    if (sessionsFetchInFlight) return sessionsFetchInFlight;
    if (!force && Date.now() - sessionsFetchedAt < 30000) return Promise.resolve();
    sessionsFetchInFlight = fetch("/api/sessions", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.sessions)) {
          for (const s of data.sessions) {
            if (s && s.id && typeof s.cwd === "string") sessionCwdCache.set(s.id, s.cwd);
          }
          sessionsFetchedAt = Date.now();
        }
      })
      .catch(() => {})
      .finally(() => { sessionsFetchInFlight = null; });
    return sessionsFetchInFlight;
  }

  function normalizePosixPath(path) {
    const isAbs = path.startsWith("/");
    const parts = [];
    for (const seg of path.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
        else if (!isAbs) parts.push("..");
      } else {
        parts.push(seg);
      }
    }
    return (isAbs ? "/" : "") + parts.join("/");
  }

  function dirnameOf(absPath) {
    const norm = normalizePosixPath(absPath);
    const i = norm.lastIndexOf("/");
    return i > 0 ? norm.slice(0, i) : "/";
  }

  function parseLineSuffix(str) {
    const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(String(str || "").trim());
    if (!m) return null;
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (!Number.isSafeInteger(start) || start < 1) return null;
    return { start, end: Number.isSafeInteger(end) && end >= start ? end : start };
  }

  function safeDecode(str) {
    try {
      return decodeURIComponent(str);
    } catch {
      return str;
    }
  }

  function extOf(rel) {
    const slash = rel.lastIndexOf("/");
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot).toLowerCase() : "";
  }

  function resolveVaultNote(href, baseDir = null) {
    if (!notesConfig || !href || typeof href !== "string") return null;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?")) return null;

    const hashIdx = trimmed.indexOf("#");
    const hash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    const noHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const qIdx = noHash.indexOf("?");
    const rawPath = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).trim();
    if (!rawPath) return null;

    const lower = rawPath.toLowerCase();
    if (lower.startsWith("/api/") || lower.startsWith("/_next/") || rawPath.startsWith("//")) return null;

    let lines = parseLineSuffix(hash);
    let absPath = null;

    if (lower.startsWith("file:")) {
      try {
        const u = new URL(rawPath);
        if (u.protocol !== "file:" || u.hostname) return null;
        absPath = safeDecode(u.pathname);
      } catch {
        return null;
      }
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
      return null;
    } else {
      const decoded = safeDecode(rawPath);
      if (decoded.startsWith("/")) {
        absPath = decoded;
      } else if (baseDir) {
        absPath = `${baseDir.replace(/\/+$/, "")}/${decoded}`;
      } else {
        return null;
      }
    }

    const colonLines = /:(\d+)(?:[:-](\d+))?$/.exec(absPath);
    if (colonLines) {
      absPath = absPath.slice(0, colonLines.index);
      if (!lines) lines = parseLineSuffix(colonLines[2] ? `${colonLines[1]}-${colonLines[2]}` : colonLines[1]);
    }

    absPath = normalizePosixPath(absPath);
    const roots = notesConfig.roots || [{ id: null, root: notesConfig.vaultRoot }];
    const match = roots.find((r) => absPath.startsWith(`${r.root}/`));
    if (!match) return null;
    const rest = absPath.slice(match.root.length + 1);
    const relPath = match.id ? `${match.id}/${rest}` : rest;
    if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return null;

    const segs = relPath.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || notesConfig.excluded.includes(s))) return null;
    if (!notesConfig.noteExtensions.includes(extOf(relPath))) return null;

    return { absPath, relPath, lines };
  }

  function buildNoteUrl(relPath, lines = null) {
    const u = new URL(NOTES_URL);
    u.searchParams.set("note", relPath);
    if (lines && Number.isSafeInteger(lines.start) && lines.start >= 1) {
      const end = Number.isSafeInteger(lines.end) && lines.end >= lines.start ? lines.end : lines.start;
      u.searchParams.set("lines", end === lines.start ? String(lines.start) : `${lines.start}-${end}`);
    }
    return u.toString();
  }

  function resolveLinkBaseDir(anchor) {
    const fv = anchor.closest(".file-viewer-shell");
    if (fv) {
      const pathEl = fv.querySelector(".file-viewer-path");
      const title = pathEl?.getAttribute("title");
      if (title && title.startsWith("/")) return dirnameOf(title);
      return null;
    }
    const sid = activeSessionId();
    return sid ? (sessionCwdCache.get(sid) || null) : null;
  }

  function openNote({ relPath = null, absPath = null, lines = null } = {}) {
    let rel = relPath;
    if (!rel && absPath && notesConfig && absPath.startsWith(`${notesConfig.vaultRoot}/`)) {
      rel = absPath.slice(notesConfig.vaultRoot.length + 1);
    }
    if (!rel) return Promise.resolve({ ok: false, error: "invalid note path" });

    const noteUrl = buildNoteUrl(rel, lines);
    open = true;
    localStorage.setItem(KEY_OPEN, "1");

    if (!loaded) {
      iframeReady = false;
      frame.src = noteUrl;
      loaded = true;
      applyLayout();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          readyWaiters.delete(onDone);
          resolve({ ok: false, relPath: rel, error: "timeout" });
        }, 12000);
        const onDone = (data) => {
          clearTimeout(timer);
          resolve(data);
        };
        readyWaiters.add(onDone);
      });
    }

    applyLayout();
    const requestId = `pwnd-${++reqSeq}-${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingOpen.delete(requestId);
        resolve({ ok: false, relPath: rel, error: "timeout" });
      }, 10000);
      pendingOpen.set(requestId, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      frame.contentWindow?.postMessage({ type: "pi-notes:open", requestId, relPath: rel, lines }, NOTES_ORIGIN);
    });
  }

  function handleLinkClick(e) {
    if (e.defaultPrevented || e.shiftKey || e.altKey) return;
    if (e.type === "click" && e.button !== 0) return;
    if (e.type === "auxclick" && e.button !== 1) return;
    const anchor = e.target?.closest?.("a[href]");
    if (!anchor) return;
    if (!anchor.closest(".markdown-body, .file-viewer-shell")) return;

    const target = resolveVaultNote(anchor.getAttribute("href"), resolveLinkBaseDir(anchor));
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();

    if (e.type === "auxclick" || e.metaKey || e.ctrlKey) {
      window.open(buildNoteUrl(target.relPath, target.lines), "_blank", "noopener");
      return;
    }
    openNote(target);
  }

  const style = document.createElement("style");
  style.textContent = `
    #pwnd-toggle {
      position: fixed;
      top: 10px;
      right: 14px;
      z-index: 950;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border, #d0d7de);
      border-color: color-mix(in srgb, var(--text, #1a1a1a) 22%, var(--border, #d0d7de));
      background: var(--bg-panel, #f5f5f5);
      color: var(--text, #1a1a1a);
      font: 500 12px/1.3 system-ui, -apple-system, sans-serif;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(0,0,0,.12);
    }
    #pwnd-toggle:hover { background: var(--bg-hover, #e8e8e8); }
    #pwnd-drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      z-index: 960;
      display: none;
      flex-direction: column;
      background: var(--bg, #ffffff);
      border-left: 1px solid var(--border, #d0d7de);
      box-shadow: -8px 0 28px rgba(0,0,0,.2);
      max-width: 100vw;
    }
    #pwnd-drawer.is-open { display: flex; }
    #pwnd-resizer {
      position: absolute;
      left: -3px;
      top: 0;
      bottom: 0;
      width: 6px;
      cursor: col-resize;
      z-index: 2;
    }
    #pwnd-bar {
      height: 30px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 8px 0 10px;
      border-bottom: 1px solid var(--border, #d0d7de);
      background: var(--bg-panel, #f5f5f5);
      color: var(--text, #1a1a1a);
      font: 500 11.5px/1 system-ui, -apple-system, sans-serif;
      user-select: none;
    }
    #pwnd-bar .pwnd-btns { display: inline-flex; gap: 4px; align-items: center; }
    #pwnd-bar button, #pwnd-bar a {
      border: 1px solid transparent;
      background: transparent;
      color: inherit;
      border-radius: 4px;
      padding: 2px 6px;
      font: inherit;
      cursor: pointer;
      text-decoration: none;
    }
    #pwnd-bar button:hover, #pwnd-bar a:hover { background: rgba(128,128,128,.2); }
    #pwnd-frame {
      flex: 1;
      width: 100%;
      border: none;
      background: transparent;
    }
    @media (max-width: 959px) {
      #pwnd-drawer { width: 100vw !important; left: 0; border-left: none; }
      #pwnd-resizer { display: none; }
      #pwnd-pin { display: none; }
    }
  `;

  function applyLayout() {
    if (!document.body) return;
    drawer.style.width = `${width}px`;
    drawer.classList.toggle("is-open", open);
    toggle.style.display = open ? "none" : "inline-flex";
    pinBtn.textContent = pinned ? "Docked" : "Overlay";
    // Gracefully push page content on desktop when docked; fall back cleanly if mobile or overlay.
    if (open && pinned && window.innerWidth >= 960) {
      document.documentElement.style.paddingRight = `${width}px`;
      document.documentElement.style.boxSizing = "border-box";
    } else {
      document.documentElement.style.paddingRight = "";
    }
    if (open && !loaded) {
      frame.src = NOTES_URL;
      loaded = true;
    }
  }

  function setOpen(next) {
    open = !!next;
    localStorage.setItem(KEY_OPEN, open ? "1" : "0");
    applyLayout();
  }

  function pickComposer() {
    const exact = document.querySelector("textarea.chat-input-textarea");
    if (exact) return exact;
    const list = Array.from(document.querySelectorAll("textarea"));
    let best = null;
    for (const ta of list) {
      const r = ta.getBoundingClientRect();
      if (r.width < 40 || r.height < 16) continue;
      if (!best || r.height > best.getBoundingClientRect().height) best = ta;
    }
    return best;
  }

  function insertIntoComposer(text, mode = "append") {
    const ta = pickComposer();
    if (!ta) {
      console.warn("[pi-web-notes-drawer] no composer textarea found");
      return false;
    }
    const current = ta.value ?? "";
    const next = mode === "replace"
      ? String(text)
      : current ? `${current}${/\s$/.test(current) ? "" : "\n\n"}${text}` : String(text);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(ta, next);
    else ta.value = next;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
    return true;
  }

  const toggle = document.createElement("button");
  toggle.id = "pwnd-toggle";
  toggle.type = "button";
  toggle.textContent = "Notes";
  toggle.title = "Toggle pi-web-notes drawer";
  toggle.addEventListener("click", () => setOpen(true));

  const drawer = document.createElement("aside");
  drawer.id = "pwnd-drawer";
  drawer.setAttribute("aria-label", "Notes drawer");

  const resizer = document.createElement("div");
  resizer.id = "pwnd-resizer";

  const bar = document.createElement("div");
  bar.id = "pwnd-bar";
  const label = document.createElement("span");
  label.textContent = "Notes";
  const btns = document.createElement("div");
  btns.className = "pwnd-btns";
  const pinBtn = document.createElement("button");
  pinBtn.id = "pwnd-pin";
  pinBtn.type = "button";
  pinBtn.title = "Toggle docked vs overlay mode";
  pinBtn.addEventListener("click", () => {
    pinned = !pinned;
    localStorage.setItem(KEY_PIN, pinned ? "1" : "0");
    applyLayout();
  });
  const popout = document.createElement("a");
  popout.href = NOTES_URL;
  popout.target = "_blank";
  popout.rel = "noopener";
  popout.textContent = "↗";
  popout.title = "Open pi-web-notes in a new tab";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "×";
  closeBtn.title = "Close notes drawer";
  closeBtn.addEventListener("click", () => setOpen(false));
  btns.append(pinBtn, popout, closeBtn);
  bar.append(label, btns);

  const frame = document.createElement("iframe");
  frame.id = "pwnd-frame";
  frame.title = "pi-web-notes";
  frame.allow = "clipboard-read; clipboard-write; microphone";

  drawer.append(resizer, bar, frame);

  // Drag resize
  resizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    frame.style.pointerEvents = "none";
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev) => {
      width = Math.max(MIN_W, Math.min(MAX_W, startW + (startX - ev.clientX)));
      applyLayout();
    };
    const onUp = () => {
      frame.style.pointerEvents = "";
      localStorage.setItem(KEY_WIDTH, String(width));
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || e.origin !== NOTES_ORIGIN) return;
    const msg = e.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "pi-notes:ready") {
      iframeReady = true;
      if (!notesConfig) fetchNotesConfig();
      else if (typeof msg.vaultRoot === "string" && msg.vaultRoot) {
        notesConfig.vaultRoot = msg.vaultRoot.replace(/\/+$/, "");
      }
      for (const fn of readyWaiters) fn({ ok: true, ready: true, vaultRoot: msg.vaultRoot || null });
      readyWaiters.clear();
    } else if (msg.type === "pi-notes:open-result" && msg.requestId && pendingOpen.has(msg.requestId)) {
      const fn = pendingOpen.get(msg.requestId);
      pendingOpen.delete(msg.requestId);
      fn(msg);
    } else if (msg.type === "pi-notes:insert" && typeof msg.text === "string") {
      insertIntoComposer(msg.text, msg.mode === "replace" ? "replace" : "append");
    } else if (msg.type === "pi-notes:close") {
      setOpen(false);
    } else if (msg.type === "pi-notes:active-note" && typeof msg.path === "string") {
      lastActiveNote = { path: msg.path, relPath: msg.relPath || null };
      window.__piWebNotesDrawer.lastActiveNote = lastActiveNote;
    }
  });

  window.addEventListener("click", handleLinkClick, true);
  window.addEventListener("auxclick", handleLinkClick, true);
  window.addEventListener("pointerover", (e) => {
    const anchor = e.target?.closest?.(".markdown-body a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") || "";
    if (/^(file:|https?:|mailto:|#|\?)/i.test(href)) return;
    const sid = activeSessionId();
    if (sid && !sessionCwdCache.has(sid)) refreshSessionsCache(true);
  }, { passive: true, capture: true });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && open && drawer.contains(document.activeElement)) {
      e.stopPropagation();
      setOpen(false);
    }
  }, true);

  window.addEventListener("resize", applyLayout);

  function mount() {
    if (document.getElementById("pwnd-drawer")) return;
    document.head.appendChild(style);
    document.body.append(toggle, drawer);
    applyLayout();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }

  if (activeSessionId()) refreshSessionsCache(false);

  window.__piWebNotesDrawer = {
    url: NOTES_URL,
    origin: NOTES_ORIGIN,
    configReady,
    getVaultRoot: () => notesConfig?.vaultRoot || null,
    isOpen: () => open,
    isIframeReady: () => iframeReady,
    setOpen,
    openNote,
    resolveHref: (href, baseDir = null) => resolveVaultNote(href, baseDir),
    buildNoteUrl,
    insertIntoComposer,
    lastActiveNote,
  };
})();
