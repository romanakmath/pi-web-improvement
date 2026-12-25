/*!
 * pi-web directory picker enhancements — local overlay (not part of @agegr/pi-web).
 * Reapplied at every launch by ~/.pi/agent/bin/pi-web-apply-dirpicker-overlay.sh.
 *
 * Client-side only:
 *  1. Bounded /api/cwd/browse fetches (8s ceiling). After a pi-web restart the
 *     browser can hold a dead keep-alive connection whose fetch() never settles,
 *     leaving the picker stuck on "Loading directories…" forever. It now shows
 *     "Directory list timed out — press Go to retry" instead of hanging.
 *  2. Path autocomplete for the picker's path field: type a partial path and a
 *     dropdown suggests the subdirectories of the parent directory that match
 *     the current segment (server-resolved, so ~ and relative roots work).
 *     ArrowDown/ArrowUp move, Tab completes, Enter completes + navigates,
 *     Escape dismisses, click accepts.
 */
(function () {
  "use strict";
  if (window.__piWebDirPickerEnhance) return;
  window.__piWebDirPickerEnhance = true;

  var BROWSE = "/api/cwd/browse";
  var BROWSE_TIMEOUT_MS = 8000;
  var DEBOUNCE_MS = 160;
  var MAX_ITEMS = 9;
  var CACHE_TTL_MS = 30000;

  /* ---------- 1. bounded fetch for the browse endpoint ---------- */

  var nativeFetch = window.fetch;

  function isBrowse(input) {
    try {
      var url = typeof input === "string" ? input : input && input.url;
      return typeof url === "string" && url.indexOf(BROWSE) !== -1;
    } catch (_) {
      return false;
    }
  }

  window.fetch = function (input, init) {
    if (!isBrowse(input)) return nativeFetch.apply(this, arguments);
    var controller = new AbortController();
    var callerSignal = init && init.signal;
    var signal =
      callerSignal && typeof AbortSignal === "function" && AbortSignal.any
        ? AbortSignal.any([callerSignal, controller.signal])
        : controller.signal;
    var timer = setTimeout(function () {
      controller.abort();
    }, BROWSE_TIMEOUT_MS);
    var merged = Object.assign({}, init || {}, { signal: signal });
    return nativeFetch
      .call(this, input, merged)
      .catch(function (err) {
        var callerAborted = callerSignal && callerSignal.aborted;
        if (
          !callerAborted &&
          controller.signal.aborted &&
          err &&
          (err.name === "AbortError" || err.name === "TimeoutError")
        ) {
          throw new Error("Directory list timed out — press Go to retry");
        }
        throw err;
      })
      .then(
        function (res) {
          clearTimeout(timer);
          return res;
        },
        function (err) {
          clearTimeout(timer);
          throw err;
        }
      );
  };

  /* ---------- 2. autocomplete for the path field ---------- */

  var cache = new Map(); // dir string -> { at: ms, entries: [{name, path}] }

  // "~" → whole home listing; "~/Dropbox/My_b" → parent "~/Dropbox/", prefix "My_b".
  // The tilde itself is never expanded client-side — the browse API resolves it.
  function parseInput(raw) {
    var v = (raw || "").trim();
    if (!v) return null;
    if (v === "~") return { dir: "~", prefix: "" };
    if (v.charAt(v.length - 1) === "/") return { dir: v, prefix: "" };
    var i = Math.max(v.lastIndexOf("/"), v.lastIndexOf("\\"));
    if (i < 0) return { dir: "~", prefix: v };
    return { dir: v.slice(0, i + 1) || "/", prefix: v.slice(i + 1) };
  }

  function filterEntries(entries, prefix) {
    var p = (prefix || "").toLowerCase();
    var starts = [];
    var contains = [];
    var skipDot = !p || p.charAt(0) !== ".";
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var name = String(e.name || "");
      var n = name.toLowerCase();
      if (skipDot && n.charAt(0) === ".") continue;
      if (!p || n.indexOf(p) === 0) starts.push(e);
      else if (p.length >= 2 && n.indexOf(p) !== -1) contains.push(e);
    }
    function byName(a, b) {
      return String(a.name).localeCompare(String(b.name));
    }
    starts.sort(byName);
    contains.sort(byName);
    return starts.concat(contains).slice(0, MAX_ITEMS);
  }

  function setNativeValue(input, value) {
    var desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function attach(input) {
    if (input.__piDirPickerEnhanced) return;
    input.__piDirPickerEnhanced = true;
    var st = { box: null, items: [], active: -1, timer: 0, reqId: 0, open: false };

    function ensureBox() {
      if (st.box && st.box.isConnected) return st.box;
      var box = document.createElement("div");
      box.className = "pi-dir-suggest";
      box.setAttribute("role", "listbox");
      box.setAttribute("aria-label", "Directory suggestions");
      box.style.cssText =
        "position:fixed;z-index:1200;display:none;flex-direction:column;" +
        "background:var(--bg-panel,#1b1b1f);border:1px solid var(--border,#3a3a42);" +
        "border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,.3);padding:4px;" +
        "max-height:264px;overflow-y:auto;" +
        "font-family:var(--font-mono,ui-monospace,monospace);font-size:12px;";
      document.body.appendChild(box);
      st.box = box;
      return box;
    }

    function positionBox() {
      if (!st.box) return;
      var r = input.getBoundingClientRect();
      st.box.style.left = Math.round(r.left) + "px";
      st.box.style.top = Math.round(r.bottom + 4) + "px";
      st.box.style.minWidth = Math.max(Math.round(r.width), 320) + "px";
      st.box.style.maxWidth = "min(640px, calc(100vw - 16px))";
    }

    function close() {
      st.open = false;
      st.active = -1;
      st.reqId++; // invalidate any in-flight suggestion fetch
      if (st.box) st.box.style.display = "none";
    }

    function setActive(idx) {
      if (!st.box || !st.items || !st.items.length) return;
      var n = st.items.length;
      st.active = ((idx % n) + n) % n;
      for (var i = 0; i < st.box.children.length; i++) {
        st.box.children[i].style.background =
          i === st.active ? "var(--bg-hover,#2a2a32)" : "none";
      }
      var el = st.box.children[st.active];
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
    }

    function accept(path, navigate) {
      if (!path) return;
      setNativeValue(input, path);
      close();
      if (!navigate) return;
      var form = input.closest("form");
      setTimeout(function () {
        if (!form || !form.isConnected) return;
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else
          form.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true })
          );
      }, 60);
    }

    function render(items) {
      var box = ensureBox();
      box.textContent = "";
      st.items = items;
      st.active = -1;
      for (var i = 0; i < items.length; i++) {
        (function (entry) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.setAttribute("role", "option");
          btn.textContent = entry.name;
          btn.title = entry.path || entry.name;
          btn.style.cssText =
            "display:block;width:100%;text-align:left;padding:6px 9px;border:0;" +
            "border-radius:5px;background:none;color:var(--text,#e8e8ea);" +
            "cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
          btn.addEventListener("pointerdown", function (e) {
            e.preventDefault(); // keep input focus so blur-close doesn't race the click
          });
          btn.addEventListener("click", function () {
            accept(entry.path, true);
          });
          box.appendChild(btn);
        })(items[i]);
      }
      positionBox();
      box.style.display = "flex";
      st.open = true;
    }

    function showEntries(entries, prefix) {
      var items = filterEntries(entries, prefix);
      if (!items.length) {
        close();
        return;
      }
      render(items);
    }

    function refresh() {
      var parsed = parseInput(input.value);
      if (!parsed) {
        close();
        return;
      }
      var id = ++st.reqId;
      var hit = cache.get(parsed.dir);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        if (id === st.reqId && input.isConnected) showEntries(hit.entries, parsed.prefix);
        return;
      }
      window
        .fetch(BROWSE + "?path=" + encodeURIComponent(parsed.dir), {
          headers: { accept: "application/json" },
        })
        .then(function (r) {
          return r.json();
        })
        .then(function (data) {
          if (id !== st.reqId || !input.isConnected) return;
          if (!data || data.error) {
            close();
            return;
          }
          var entries = Array.isArray(data.directories) ? data.directories : [];
          cache.set(parsed.dir, { at: Date.now(), entries: entries });
          showEntries(entries, parsed.prefix);
        })
        .catch(function () {
          if (id === st.reqId) close();
        });
    }

    input.addEventListener("input", function () {
      clearTimeout(st.timer);
      st.timer = setTimeout(refresh, DEBOUNCE_MS);
    });
    input.addEventListener("focus", function () {
      if (input.value.trim()) refresh();
    });
    input.addEventListener("blur", function () {
      setTimeout(function () {
        if (input.isConnected) close();
      }, 150);
    });
    input.addEventListener("keydown", function (e) {
      if (!st.open) return;
      var k = e.key;
      if (k === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setActive(st.active + 1);
      } else if (k === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setActive(st.active - 1);
      } else if (k === "Enter") {
        if (st.active >= 0 && st.items[st.active]) {
          e.preventDefault();
          e.stopPropagation();
          accept(st.items[st.active].path, true);
        }
        // no active item → native implicit submission navigates to typed path
      } else if (k === "Tab") {
        if (st.active >= 0 && st.items[st.active]) {
          e.preventDefault();
          e.stopPropagation();
          accept(st.items[st.active].path, false);
        }
      } else if (k === "Escape") {
        e.preventDefault();
        e.stopPropagation(); // dismiss suggestions, keep the picker dialog open
        close();
      }
    });
    window.addEventListener(
      "resize",
      function () {
        if (st.open) positionBox();
      },
      { passive: true }
    );
  }

  function scan() {
    if (!document.querySelector("input.directory-picker-path")) return;
    var inputs = document.querySelectorAll("input.directory-picker-path");
    for (var i = 0; i < inputs.length; i++) attach(inputs[i]);
  }

  scan();
  var scheduled = false;
  var mo = new MutationObserver(function () {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      scan();
    });
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
})();
