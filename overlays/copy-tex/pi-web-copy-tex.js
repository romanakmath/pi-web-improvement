/**
 * Cmd+C / Ctrl+C in pi-web copies KaTeX's drawing, not the formula.
 * Browsers then paste unicode soup (often the glyphs glued to the TeX
 * annotation: "t≥τt \ge \tau"). FSNotes MathJax never sees a delimiter, so
 * the formula does not render.
 *
 * The session already has the source. This rewrites the clipboard, only when
 * the selection actually contains a rendered formula, to `$...$` / `$$...$$`
 * (or `\(...\)` / `\[...\]` if the source itself contains `$`).
 *
 * Loaded by pi-web-apply-copy-tex-overlay.sh. Same pattern as the dictate
 * and directory-picker overlays.
 */
(() => {
  if (window.__piWebCopyTex) return;
  window.__piWebCopyTex = true;

  const BLOCK = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT",
    "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "HR", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL",
  ]);

  function elementOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  function inNativeEditor(node) {
    const el = elementOf(node);
    return !!(el && el.closest("textarea, input, select, .xterm"));
  }

  // Whole formula, so a selection that starts mid-glyph still copies the source.
  // Display math is the outer .katex-display, otherwise the inline .katex.
  function formulaRoot(node) {
    const el = elementOf(node);
    if (!el) return null;
    const katex = el.closest(".katex");
    if (!katex) return null;
    return katex.closest(".katex-display") || katex;
  }

  function texOf(katex) {
    const ann = katex.querySelector('annotation[encoding="application/x-tex"]')
      || katex.querySelector("annotation");
    return ann ? ann.textContent || "" : "";
  }

  function wrapTex(tex, display) {
    const body = tex.replace(/^\s+|\s+$/g, "");
    if (!body) return "";
    const hasDollar = body.includes("$");
    if (display) {
      return hasDollar ? `\n\\[\n${body}\n\\]\n` : `\n$$\n${body}\n$$\n`;
    }
    return hasDollar ? `\\(${body}\\)` : `$${body}$`;
  }

  function replaceFormulas(fragment) {
    let replaced = 0;
    // querySelectorAll is static. Replacing a display wrapper removes its .katex
    // from the fragment; skip those. Do not use isConnected: a cloned fragment
    // is not in the document, so every node would look disconnected.
    const katexs = Array.from(fragment.querySelectorAll(".katex"));
    for (const katex of katexs) {
      if (!fragment.contains(katex)) continue;
      const tex = texOf(katex);
      if (!tex.trim()) continue;
      const display = !!katex.closest(".katex-display");
      const root = display ? katex.closest(".katex-display") : katex;
      root.replaceWith(document.createTextNode(wrapTex(tex, display)));
      replaced += 1;
    }
    // A failed render is a .katex-error whose text is the source, no annotation.
    for (const err of Array.from(fragment.querySelectorAll(".katex-error"))) {
      if (!fragment.contains(err) || err.closest(".katex")) continue;
      const tex = err.textContent || "";
      if (!tex.trim()) continue;
      err.replaceWith(document.createTextNode(wrapTex(tex, false)));
      replaced += 1;
    }
    // If a formula had no annotation, drop the hidden MathML so it is not
    // glued onto the glyphs ("t≥τt \\ge \\tau").
    for (const hidden of Array.from(fragment.querySelectorAll(".katex-mathml"))) {
      hidden.remove();
    }
    return replaced;
  }

  function textOf(node) {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) {
        out += n.textContent || "";
        return;
      }
      if (n.nodeType !== 1) {
        if (n.childNodes) Array.from(n.childNodes).forEach(walk);
        return;
      }
      const tag = n.tagName;
      if (tag === "SCRIPT" || tag === "STYLE") return;
      if (tag === "BR") {
        if (!out.endsWith("\n")) out += "\n";
        return;
      }
      const block = BLOCK.has(tag);
      if (block && out && !out.endsWith("\n")) out += "\n";
      Array.from(n.childNodes).forEach(walk);
      if (block && out && !out.endsWith("\n")) out += "\n";
    };
    walk(node);
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
  }

  function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  document.addEventListener("copy", (event) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount || !event.clipboardData) return;

    const raw = selection.getRangeAt(0);
    if (inNativeEditor(raw.startContainer) || inNativeEditor(raw.endContainer)) return;

    const range = raw.cloneRange();
    try {
      const start = formulaRoot(range.startContainer);
      const end = formulaRoot(range.endContainer);
      if (start) range.setStartBefore(start);
      if (end) range.setEndAfter(end);
    } catch {
      return;
    }

    const fragment = range.cloneContents();
    if (!fragment.querySelector(".katex, .katex-error")) return;

    const replaced = replaceFormulas(fragment);
    if (!replaced) return;

    const text = textOf(fragment);
    if (!text) return;

    try {
      event.clipboardData.setData("text/plain", text);
      // Same characters as plain text. FSNotes reads the plain type; this stops
      // an HTML-preferring paste from taking the KaTeX drawing instead.
      event.clipboardData.setData("text/html", `<div>${escapeHtml(text).replace(/\n/g, "<br>")}</div>`);
      event.preventDefault();
    } catch {
      // Leave the browser's copy alone.
    }
  }, true);
})();
