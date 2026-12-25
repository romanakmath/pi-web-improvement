/**
 * Absolute context-token display for the installed pi-web.
 *
 * Stock footer shows only "5% / 1.0M" (percent of a rounded window) and on
 * the mobile toolbar just "5%". The absolute used-token count — the number
 * that matters — is sent by the server (`contextUsage.tokens`) but never
 * rendered, and when the window is unknown the indicator disappears.
 *
 * This overlay makes the footer ALWAYS show, as its first item,
 *
 *     42,808 / 1,000,000 · 4.3%        (used / available · percent)
 *
 * in exact, fully grouped tokens. Unknown states stay visible:
 *     "? / 1,000,000"  used count unknown until the next model response
 *     "? / ?"          no model / no context window configured
 *     "… / …"          waiting for the first state response
 *
 * Data: the page polls GET /api/agent/<id>?systemPrompt=0 → {running,state:{contextUsage}}
 * (side-effect free; returns {running:false} instead of starting a session).
 * We capture those responses and additionally poll every 2.5 s ourselves for
 * the session the page's EventSource is attached to. Rendering never depends
 * on React's text.
 *
 * DOM: the footer is <button aria-label="Session info"> (desktop, and a
 * mobile variant with data-mobile-toolbar-stats="true"). We insert our own
 * <span> as the button's FIRST child (React tolerates foreign nodes as long as
 * its own stay in order) and hide the stock context span with a CSS class —
 * React-owned nodes are never moved or removed.
 *
 * Loaded by pi-web-apply-context-tokens-overlay.sh. Same pattern as the
 * dictate, directory-picker and copy-tex overlays.
 */
(() => {
  if (window.__piWebContextTokens) return;
  window.__piWebContextTokens = true;

  const STYLE_ID = "pi-web-context-tokens-style";
  const MARK = "data-pi-web-context-tokens";   // on our own element
  const HIDE = "pwct-hide-stock";              // on React's stock context span
  const HOST = "pwct-host";                    // on the footer button
  const ROW = "pwct-row";                      // desktop footer row
  const COMPACT = "pwct-compact";              // row state: control buttons are icon-only
  const TINY = "pwct-tiny";                  // on the footer button while the pair uses the small font
  const TIGHT = "pwct-tight";                  // low-priority stock stat hidden because it does not fit next to the pair
  const POLL_MS = 2500;

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);

  // ------------------------------------------------------------------ state --
  /** contextUsage of the active session: {tokens, contextWindow, percent} or null (= none). */
  let usage = null;
  /** true once a state response arrived for the active session. */
  let loaded = false;
  /** session id of the EventSource the page is attached to. */
  let activeId = null;
  const bySession = new Map();

  function sameUsage(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.tokens === b.tokens && a.contextWindow === b.contextWindow && a.percent === b.percent;
  }

  function ingest(id, json) {
    if (!id || !json || typeof json !== "object" || json.running === false) return;
    const st = json.state;
    const cu = st && typeof st === "object" && "contextUsage" in st ? st.contextUsage : json.contextUsage;
    if (cu === undefined) return;
    bySession.set(id, cu || null);
    if (!activeId) activeId = id;
    if (id !== activeId) return;
    const next = cu || null;
    if (loaded && sameUsage(usage, next)) return;
    usage = next;
    loaded = true;
    schedule();
  }

  function onSession(id) {
    if (!id || id === activeId) return;
    activeId = id;
    loaded = bySession.has(id);
    usage = loaded ? bySession.get(id) : null;
    schedule();
    poll(); // fresh value right away
  }

  // ------------------------------------------------- transport interception --
  const origFetch = window.fetch.bind(window);
  const STATE_URL = /^\/api\/agent\/([^/?]+)(\?|$)/;

  window.fetch = function (input, init) {
    const res = origFetch(input, init);
    try {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const m = url && url.match(STATE_URL);
      if (m) {
        const id = decodeURIComponent(m[1]);
        res.then((r) => {
          if (!r.ok) return;
          r.clone().json().then((j) => ingest(id, j)).catch(() => {});
        }).catch(() => {});
      }
    } catch { /* never interfere with the app's own fetch */ }
    return res;
  };

  const OrigES = window.EventSource;
  if (typeof OrigES === "function") {
    const WrappedES = function (url, init) {
      const es = new OrigES(url, init);
      try {
        const m = String(url).match(/\/api\/agent\/([^/?]+)\/events/);
        if (m) onSession(decodeURIComponent(m[1]));
      } catch { /* ignore */ }
      return es;
    };
    WrappedES.prototype = OrigES.prototype;
    for (const k of ["CONNECTING", "OPEN", "CLOSED"]) WrappedES[k] = OrigES[k];
    window.EventSource = WrappedES;
  }

  // Fallback poll: the page itself only polls on connect and after each
  // assistant message, so this covers script-loaded-later and missed polls.
  let polling = false;
  async function poll() {
    if (polling || !activeId || document.hidden) return;
    polling = true;
    const id = activeId;
    try {
      const r = await origFetch(`/api/agent/${encodeURIComponent(id)}?systemPrompt=0`, { cache: "no-store" });
      if (r.ok) ingest(id, await r.json());
    } catch { /* transient */ } finally {
      polling = false;
    }
  }
  setInterval(poll, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

  // ------------------------------------------------------------- formatting --
  const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const fmtAbs = (n) => (isNum(n) ? nf.format(n) : "?");
  const fmtPct = (u) => (u && isNum(u.percent) ? `${u.percent < 10 ? u.percent.toFixed(1) : u.percent.toFixed(0)}%` : null);

  function level(u) {
    if (!u || !isNum(u.percent)) return "";
    if (u.percent > 90) return "danger";
    if (u.percent > 70) return "warn";
    return "";
  }

  function parts(u) {
    // [usedText, windowText, tooltip]
    if (!loaded) return ["…", "…", "Context: waiting for session state…"];
    if (!u) return ["?", "?", "Context: no model selected, or the model has no context window configured (models.json → contextWindow)."];
    const win = isNum(u.contextWindow) && u.contextWindow > 0 ? nf.format(u.contextWindow) : "?";
    const used = fmtAbs(u.tokens);
    const lines = [`Context: ${used} / ${win} tokens`];
    if (isNum(u.percent)) lines.push(`${u.percent.toFixed(1)}% of the context window used`);
    else lines.push("Used tokens unknown until the next model response");
    if (isNum(u.tokens) && isNum(u.contextWindow)) lines.push(`Free: ${nf.format(Math.max(0, u.contextWindow - u.tokens))} tokens`);
    return [used, win, lines.join("\n")];
  }

  // ----------------------------------------------------------------- styles --
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = `
      .${HIDE} { display: none !important; }
      .${HOST} { position: relative; }
      button.${HOST}.${TINY} { padding-left: 4px !important; padding-right: 4px !important; }
      .${ROW}.${COMPACT} > div > button:not(.${HOST}) { padding-left: 6px !important; padding-right: 6px !important; }
      .${ROW}.${COMPACT} > div > button:not(.${HOST}) > span { display: none !important; }
      .${HOST} > span:not([${MARK}]):not(.${HIDE}) { flex-shrink: 1; min-width: 0; overflow: hidden; }
      .${TIGHT} { position: absolute !important; visibility: hidden !important; pointer-events: none !important; }
      [${MARK}] { display: inline-flex; align-items: center; flex-shrink: 0; white-space: nowrap;
                  font-size: 11px; line-height: 1; font-variant-numeric: tabular-nums;
                  color: var(--text); font-weight: 600; letter-spacing: 0.01em; }
      [${MARK}] .pwct-pct { color: var(--text-dim); font-weight: 400; margin-left: 4px; }
      [${MARK}].warn { color: var(--warning); }
      [${MARK}].danger { color: var(--danger); }
      [${MARK}].warn .pwct-pct, [${MARK}].danger .pwct-pct { color: inherit; opacity: 0.8; }
      [${MARK}].unknown { color: var(--text-dim); font-weight: 500; }
      [${MARK}].tiny { font-size: 9.5px; }
      .mobile-session-stats.${HOST} > [${MARK}] { font-size: 10.5px; }
      .mobile-session-stats.${HOST} > [${MARK}].tiny { font-size: 9px; letter-spacing: 0; }
      button.mobile-session-stats.${HOST}.${TINY} { padding-left: 2px !important; padding-right: 2px !important; }
    `;
    document.head.appendChild(st);
  }

  // -------------------------------------------------------------- rendering --
  const STOCK_DESKTOP = /^(?:\?|\d+(?:\.\d+)?%)\s*\/\s*[\d.,]+\s*[kM]?$/; // "5% / 1.0M", "? / 480k"
  const STOCK_MOBILE = /^\d+(?:\.\d+)?%$/;                                // "11%"
  // Stock tooltip line "Context: 5.3% / 1,000,000" / "Context: ? / 480,000", or ours
  // "Context: 42,808 / 1,000,000 tokens (4.3%)". Other lines have no " / ".
  const STOCK_TITLE_LINE = /: (?:\?|[\d.,\s\u00a0\u202f]+)%?\s*\/\s*(?:\?|[\d.,\s\u00a0\u202f]+)(?: tokens(?: \([^)]*\))?)?$/;

  function hideStock(btn, mobile) {
    const re = mobile ? STOCK_MOBILE : STOCK_DESKTOP;
    for (const el of btn.children) {
      if (el.tagName !== "SPAN" || el.hasAttribute(MARK) || el.classList.contains(HIDE)) continue;
      // Desktop stock span = svg + text; mobile = bare percent span.
      if ((!mobile && el.querySelector("svg")) || mobile) {
        if (re.test((el.textContent || "").trim())) el.classList.add(HIDE);
      }
    }
  }

  function ensureOwn(btn) {
    let own = btn.querySelector(`:scope > [${MARK}]`);
    if (!own) {
      own = document.createElement("span");
      own.setAttribute(MARK, "v2");
      btn.insertBefore(own, btn.firstChild); // first: the pair is never what gets clipped
    }
    return own;
  }

  function renderOwn(own, u, mobile) {
    const [used, win, tip] = parts(u);
    const pct = fmtPct(u);
    const key = `${mobile ? "m" : "d"}|${used}|${win}|${pct}|${tip}`;
    if (own.__key === key) return;
    own.__key = key;
    own.className = level(u) || (!loaded || !u ? "unknown" : "");
    own.title = tip;
    own.textContent = "";
    const abs = document.createElement("span");
    abs.className = "pwct-abs";
    abs.textContent = `${used} / ${win}`;
    own.appendChild(abs);
    if (pct) {
      const p = document.createElement("span");
      p.className = "pwct-pct";
      p.textContent = mobile ? ` ${pct}` : ` · ${pct}`;
      own.appendChild(p);
    }
  }

  // Tooltip of the whole button: swap the stock "Context: 5.3% / 1,000,000"
  // line for the absolute form. React rewrites `title` when its value changes;
  // the periodic pass restores ours.
  function patchTitle(btn, u) {
    if (!loaded || !u || !isNum(u.contextWindow) || u.contextWindow <= 0) return;
    const t = btn.getAttribute("title") || "";
    const lines = t.split("  |  ");
    const i = lines.findIndex((l) => STOCK_TITLE_LINE.test(l));
    if (i < 0) return; // no context line at all: nothing to replace
    const line = `Context: ${fmtAbs(u.tokens)} / ${nf.format(u.contextWindow)} tokens${fmtPct(u) ? ` (${fmtPct(u)})` : ""}`;
    if (lines[i] === line) return; // already ours and current
    lines[i] = line;
    btn.setAttribute("title", lines.join("  |  "));
  }

  // ---- fitting: the pair must fit completely, whatever the width -------------
  // Stock stats that do not fit next to it are hidden as whole elements
  // (TIGHT: absolute + invisible, so they stay measurable and React-safe); they
  // remain one tap away in the Session panel. Decisions never depend on the
  // button's current width or on our own toggles (no feedback loop), and the
  // font step compares at the normal size (no flip-flop). The fit forces
  // layouts, so it runs only when something relevant changed (see patchButton).
  // Exact width of our element (never squeezed: flex-shrink 0), normalised to the normal font size.
  function ownWidth(own, normalPx, tinyPx) {
    const w = own.getBoundingClientRect().width;
    return own.classList.contains("tiny") ? (w * normalPx) / tinyPx : w;
  }
  const setTiny = (btn, own, on) => { own.classList.toggle("tiny", on); btn.classList.toggle(TINY, on); };
  const setMinWidth = (btn, px) => { const v = `${Math.round(px)}px`; if (btn.style.minWidth !== v) btn.style.minWidth = v; };
  const pads = (btn) => { const cs = getComputedStyle(btn); return (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0); };

  // Stock stats grouped by priority (DOM order); same class = one unit (the ↑/↓ pair).
  function stockGroups(btn, own, gap) {
    const groups = new Map();
    for (const el of btn.children) {
      if (el.tagName !== "SPAN" || el === own || el.classList.contains(HIDE)) continue;
      const key = el.className.split(/\s+/).filter((c) => c && c !== TIGHT).join(" ") || `#${groups.size}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(el);
    }
    // Natural width: an in-flow stat may be squeezed by our safety-net CSS
    // (flex-shrink 1), so read the content width, not the box width.
    const natural = (el) => Math.max(el.scrollWidth, el.getBoundingClientRect().width);
    return [...groups].map(([key, els]) => ({ key, els, w: els.reduce((s, el) => s + natural(el), 0) + gap * els.length }));
  }

  // Hide, from the lowest priority upwards, what does not fit in `avail` next to the pair.
  function fitStock(btn, own, ownFit, avail) {
    const groups = stockGroups(btn, own, parseFloat(getComputedStyle(btn).columnGap) || 0);
    let used = 0;
    const tight = new Set();
    for (const g of groups) {
      if (!tight.size && used + ownFit + g.w <= avail + 0.5) used += g.w; else tight.add(g.key);
    }
    for (const g of groups) for (const el of g.els) el.classList.toggle(TIGHT, tight.has(g.key));
  }

  // Mobile toolbar: the button is `flex: 1` (its width does not depend on its
  // content) and the stock stats carry inline `flex-shrink: 0`, so without us
  // nothing gives way.
  // return false = not laid out yet, try again on the next pass
  function fitMobile(btn, own) {
    const abs = own.querySelector(".pwct-abs");
    const pct = own.querySelector(".pwct-pct");
    if (!abs || btn.clientWidth <= 0) return false;
    const isTiny = own.classList.contains("tiny");
    const availNormal = btn.clientWidth - pads(btn);
    const scale = isTiny ? 10.5 / 9 : 1;
    const absNormalW = abs.getBoundingClientRect().width * scale;
    const pctNormalW = pct ? (pct.getBoundingClientRect().width + 4) * scale : 0;
    const fullNormalW = absNormalW + pctNormalW;
    const wantTiny = fullNormalW > availNormal;
    setTiny(btn, own, wantTiny);
    const avail = wantTiny ? btn.clientWidth - 4 : availNormal;
    const fullTinyW = wantTiny ? fullNormalW * (9 / 10.5) : fullNormalW;
    // pi-web 0.25+ adds "Open contents" to the mobile bar, leaving ~100px at 320px.
    // Hide the redundant % (keeping it measurable via TIGHT) so absolute tokens fit unclipped.
    const hidePct = !!pct && wantTiny && fullTinyW > avail;
    if (pct) pct.classList.toggle(TIGHT, hidePct);
    const shownFit = hidePct ? absNormalW * (9 / 10.5) : fullTinyW;
    fitStock(btn, own, shownFit, avail);
  }

  // Desktop toolbar: the session button is the ONLY row item with min-width 0,
  // so when the row is tight pi-web starves it to its padding (the stock
  // indicator disappears — "sometimes not shown at all"). Three remedies:
  //  1. the button keeps min-width = the pair's width (stock stats hide first);
  //  2. if that would still not fit, the labelled control buttons in the row's
  //     <div> collapse to icon-only (as on phones; tooltips stay), freeing room;
  //  3. a slightly smaller font only for the last ~20 px before pi-web's own
  //     mobile toolbar takes over.
  function fitDesktop(btn, own) {
    own.querySelector(".pwct-pct")?.classList.remove(TIGHT);
    const row = btn.parentElement;
    if (!row || !row.isConnected || row.clientWidth <= 0) return false;
    if (!row.classList.contains(ROW)) row.classList.add(ROW);
    if (!row.__observed) { row.__observed = true; observeRow(row); }
    const kids = [...row.children].filter((el) => el !== btn);
    const isDiv = (el) => el.tagName === "DIV";
    const sum = (sel) => kids.filter(sel).reduce((s, el) => s + el.getBoundingClientRect().width, 0);
    if (!row.classList.contains(COMPACT)) {
      // Natural widths of the other row items (only valid while not compact).
      row.__nat = { div: sum(isDiv), other: sum((el) => !isDiv(el)) };
    }
    const nat = row.__nat || { div: 0, other: 0 };
    const normalW = ownWidth(own, 11, 9.5);
    // 2. Compact the controls unless the pair fits beside them with their labels.
    const wantCompact = row.clientWidth - nat.other - nat.div < normalW + 24;
    row.classList.toggle(COMPACT, wantCompact);
    const room = row.clientWidth - sum(isDiv) - sum((el) => !isDiv(el)); // width the row can give the button
    const wantTiny = room < normalW + 24;
    setTiny(btn, own, wantTiny);
    const ownFit = wantTiny ? normalW * (9.5 / 11) : normalW;
    const pad = wantTiny ? 8 : 24;
    // 1. Never below the pair; never push the row's other buttons out.
    setMinWidth(btn, Math.max(0, Math.min(room, ownFit + pad)));
    // 3. Space for stock stats = what the row has left, capped at their natural size.
    const stockW = stockGroups(btn, own, parseFloat(getComputedStyle(btn).columnGap) || 0).reduce((s, g) => s + g.w, 0);
    fitStock(btn, own, ownFit, Math.max(ownFit, Math.min(room - pad, ownFit + stockW)));
  }

  // ---- when to fit ----------------------------------------------------------------------
  let fitDue = true; // consumed by the next pass
  function observeRow(row) {
    // The footer row's width changes with the window, the sidebar and panels.
    if (typeof ResizeObserver === "function") new ResizeObserver(() => { fitDue = true; schedule(); }).observe(row);
  }
  window.addEventListener("resize", () => { fitDue = true; schedule(); });
  const stockSig = (btn, own) => [...btn.children].filter((el) => el !== own && !el.classList.contains(HIDE)).map((el) => el.textContent).join("\u0001");

  function patchButton(btn, due) {
    const mobile = btn.getAttribute("data-mobile-toolbar-stats") === "true";
    if (!btn.classList.contains(HOST)) btn.classList.add(HOST);
    if (mobile) btn.closest(`.${ROW}`)?.classList.remove(COMPACT); // React reuses the row; the mobile toolbar must not inherit the desktop state
    hideStock(btn, mobile);
    const own = ensureOwn(btn);
    renderOwn(own, usage, mobile);
    patchTitle(btn, usage);
    const sig = `${mobile ? "m" : "d"}\u0002${stockSig(btn, own)}`;
    if (due || btn.__fitSig !== sig || btn.__fitUsage !== usage) {
      const ok = mobile ? fitMobile(btn, own) : fitDesktop(btn, own);
      if (ok !== false) { btn.__fitSig = sig; btn.__fitUsage = usage; }
    }
  }

  // The URL is the second source for the active session: the app links sessions
  // as ?session=<id>. Covers the case where React created its EventSource
  // before this script ran (deferred script after an already-cached chunk).
  let lastHref = "";
  function trackLocation() {
    const href = location.href;
    if (href === lastHref) return;
    lastHref = href;
    const m = location.search.match(/[?&]session=([^&]+)/);
    if (!m) return;
    try { onSession(decodeURIComponent(m[1])); } catch { /* ignore */ }
  }

  function patchAll() {
    if (!document.body) return;
    ensureStyle();
    trackLocation();
    const due = fitDue; // one flag per pass, not per button
    fitDue = false;
    for (const btn of findButtons()) {
      try { patchButton(btn, due); } catch { /* keep the app running */ }
    }
  }

  // The footer button rarely changes: cache it and skip the document-wide query
  // (the observer fires on every mutation batch while streaming).
  let hostBtn = null;
  function findButtons() {
    if (hostBtn && hostBtn.isConnected) {
      // Scoped to the footer row (a handful of nodes): catches a second variant
      // (desktop ↔ mobile) appearing next to the cached one on a live resize.
      return hostBtn.parentElement ? hostBtn.parentElement.querySelectorAll('button[aria-label="Session info"]') : [hostBtn];
    }
    const all = document.querySelectorAll('button[aria-label="Session info"]');
    hostBtn = all.length === 1 ? all[0] : null; // only cache when unambiguous
    return all;
  }

  // ------------------------------------------------------------- scheduling --
  let raf = 0;
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; patchAll(); });
  }

  function start() {
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    patchAll();
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);

  setInterval(patchAll, 1500); // safety net + tooltip restore; write-free in steady state
})();
