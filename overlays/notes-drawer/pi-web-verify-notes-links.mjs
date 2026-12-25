#!/usr/bin/env node
/**
 * Read-only verifier for vault-note link routing from pi-web -> pi-web-notes.
 * Blocks every non-GET request across all origins (never mutates sessions or notes).
 *
 * Usage:
 *   node overlays/notes-drawer/pi-web-verify-notes-links.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function loadLocalEnv() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const envPath = process.env.PI_WEB_LOCAL_CONFIG || join(repoRoot, "local.env");
  const out = {};
  if (!existsSync(envPath)) return out;
  for (const raw of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

const LOCAL = loadLocalEnv();
const BASE = (process.env.PI_WEB_URL || "http://127.0.0.1:30141").replace(/\/+$/, "");
const NOTES_URL = (process.env.PI_WEB_NOTES_URL || "http://127.0.0.1:30142").replace(/\/+$/, "");
const VAULT_ROOT = process.env.PI_WEB_VAULT_ROOT || LOCAL.PI_WEB_VAULT_ROOT || join(homedir(), "Notes");
const CODE_ROOT = process.env.PI_WEB_CODE_ROOT || LOCAL.PI_WEB_CODE_ROOT || join(homedir(), "code");
const SESSION = process.env.PI_WEB_TEST_SESSION || LOCAL.PI_WEB_TEST_SESSION || "";
assert.ok(SESSION, "Set PI_WEB_TEST_SESSION in env or local.env");
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const PORT = 9397;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "piweb-links-verify-"));
const edge = spawn(
  EDGE,
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--window-size=1440,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);
const die = () => {
  try { edge.kill("SIGKILL"); } catch {}
  spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(250);
    try {
      page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === "page");
    } catch {}
  }
  assert.ok(page, "headless Edge started");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  const defaultContextByFrame = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method === "Runtime.executionContextCreated") {
      const ctx = m.params.context;
      if (ctx?.auxData?.isDefault && ctx.auxData.frameId) {
        defaultContextByFrame.set(ctx.auxData.frameId, ctx.id);
      }
    } else if (m.method === "Runtime.executionContextDestroyed") {
      for (const [fid, cid] of defaultContextByFrame) {
        if (cid === m.params.executionContextId) defaultContextByFrame.delete(fid);
      }
    } else if (m.method === "Fetch.requestPaused") {
      if (m.params.request.method !== "GET") {
        ws.send(JSON.stringify({ id: ++seq, method: "Fetch.failRequest", params: { requestId: m.params.requestId, errorReason: "BlockedByClient" } }));
      } else {
        ws.send(JSON.stringify({ id: ++seq, method: "Fetch.continueRequest", params: { requestId: m.params.requestId } }));
      }
    } else if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const evalIn = async (expression, contextId = undefined) => {
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (contextId !== undefined) params.contextId = contextId;
    const r = await cdp("Runtime.evaluate", params);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const evalInNotesMainWorld = async (expression) => {
    const tree = await cdp("Page.getFrameTree");
    const child = (tree.frameTree.childFrames || []).find((c) => c.frame.url.startsWith(NOTES_URL));
    if (!child) return null;
    const ctxId = defaultContextByFrame.get(child.frame.id);
    if (ctxId === undefined) return null;
    return evalIn(expression, ctxId);
  };

  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  await cdp("Page.navigate", { url: `${BASE}/?session=${encodeURIComponent(SESSION)}` });

  for (let i = 0; i < 60; i++) {
    const ready = await evalIn("Boolean(window.__piWebNotesDrawer && document.querySelector('a[href*=\"Digital%20tools.md#L42-L83\"]'))");
    if (ready) break;
    await sleep(200);
  }
  const cfg = await evalIn("(async () => { await window.__piWebNotesDrawer.configReady; return window.__piWebNotesDrawer.getVaultRoot(); })()");
  assert.equal(cfg, VAULT_ROOT, "loaded vaultRoot from /api/config");
  console.log("PASS  config loaded from /api/config:", cfg);

  // 1. Plain click on Digital tools.md#L42-L83 -> opens drawer, highlights lines 42..83, no FileViewer.
  await evalIn("document.querySelector('a[href*=\"Digital%20tools.md#L42-L83\"]').click()");
  let hiCheck = null;
  for (let i = 0; i < 60; i++) {
    hiCheck = await evalInNotesMainWorld("window.__piWebNotes ? ({ state: window.__piWebNotes.getState(), hi: [...document.querySelectorAll('#editor .pwn-line-highlight')].map(el => ({ s: Number(el.dataset.lineStart), e: Number(el.dataset.lineEnd) })) }) : null").catch(() => null);
    if (hiCheck?.state?.activePath === "World-perspectives/Digital tools.md" && hiCheck.hi.length > 0) break;
    await sleep(200);
  }
  const openCheck = await evalIn("({ isOpen: window.__piWebNotesDrawer.isOpen(), drawerOpen: document.getElementById('pwnd-drawer').classList.contains('is-open'), fvOpen: Boolean(document.querySelector('.file-viewer-shell')) })");
  assert.deepEqual(openCheck, { isOpen: true, drawerOpen: true, fvOpen: false });
  assert.ok(hiCheck, "notes iframe main world reachable");
  assert.equal(hiCheck.state.activePath, "World-perspectives/Digital tools.md");
  assert.ok(hiCheck.hi.length > 0, "expected highlighted blocks for #L42-L83");
  assert.ok(hiCheck.hi.every((r) => r.s <= 83 && r.e >= 42), `highlight out of range: ${JSON.stringify(hiCheck.hi)}`);
  console.log(`PASS  plain click opened Digital tools.md and highlighted ${hiCheck.hi.length} block(s) in lines 42-83`);

  // 2. Plain click on missing Organization.md#L13-L16 -> clears stale editor and shows Not found banner.
  await evalIn("document.querySelector('a[href*=\"Organization.md\"]').click()");
  for (let i = 0; i < 40; i++) {
    const st = await evalInNotesMainWorld("document.getElementById('status-pill')?.textContent").catch(() => null);
    if (st === "Not found") break;
    await sleep(150);
  }
  const miss = await evalInNotesMainWorld("({ activePath: window.__piWebNotes.getState().activePath, editorHidden: document.getElementById('editor-wrap').hidden, emptyHidden: document.getElementById('empty-state').hidden, banner: document.getElementById('banner-text').textContent, status: document.getElementById('status-pill').textContent })");
  assert.deepEqual(miss, {
    activePath: null,
    editorHidden: true,
    emptyHidden: false,
    banner: "Not found: World-perspectives/Organization.md",
    status: "Not found",
  });
  assert.equal(await evalIn("Boolean(document.querySelector('.file-viewer-shell'))"), false);
  console.log("PASS  missing Organization.md cleared stale editor and showed Not found banner");

  // 3. Cmd-click opens pi-web-notes in a new tab (never FileViewer).
  const cmdRes = await evalIn(`(() => {
    const calls = [];
    const orig = window.open;
    window.open = (url, target, features) => { calls.push({ url, target, features }); return null; };
    const a = document.querySelector('a[href*="Digital%20tools.md#L42-L83"]');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
    a.dispatchEvent(ev);
    window.open = orig;
    return { defaultPrevented: ev.defaultPrevented, calls, fvOpen: Boolean(document.querySelector('.file-viewer-shell')) };
  })()`);
  assert.equal(cmdRes.defaultPrevented, true);
  assert.equal(cmdRes.fvOpen, false);
  assert.equal(cmdRes.calls.length, 1);
  const cmdUrl = new URL(cmdRes.calls[0].url);
  assert.equal(cmdUrl.origin, new URL(NOTES_URL).origin);
  assert.equal(cmdUrl.searchParams.get("note"), "World-perspectives/Digital tools.md");
  assert.equal(cmdUrl.searchParams.get("lines"), "42-83");
  assert.equal(cmdRes.calls[0].target, "_blank");
  console.log("PASS  Cmd-click targets new pi-web-notes tab:", cmdRes.calls[0].url);

  // 4. Pass-through cases: out-of-vault, excluded, non-note extension, external URL.
  const passThrough = await evalIn(`(() => {
    const host = document.querySelector('.markdown-body');
    const hrefs = [
      'file://${CODE_ROOT}/AGENTS.md',
      'file://${VAULT_ROOT}/pi-web-conversations/foo.md',
      'file://${VAULT_ROOT}/World-perspectives/doc.pdf',
      'https://example.com/a.md',
    ];
    return hrefs.map((href) => {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = href;
      let called = false;
      let prevented = false;
      a.addEventListener('click', (e) => { called = true; prevented = e.defaultPrevented; e.preventDefault(); }, { once: true });
      host.appendChild(a);
      a.click();
      a.remove();
      return { href, called, prevented };
    });
  })()`);
  for (const item of passThrough) {
    assert.equal(item.called, true, `expected click not stopped for ${item.href}`);
    assert.equal(item.prevented, false, `expected pass-through for ${item.href}`);
  }
  console.log("PASS  pass-through preserved for out-of-vault, excluded, non-note, and external links");

  // 5. Relative resolution check (for FileViewer / chat relative links).
  const rel = await evalIn(`window.__piWebNotesDrawer.resolveHref('Digital%20tools.md#L42-L83', ${JSON.stringify(join(VAULT_ROOT, "World-perspectives"))})`);
  assert.deepEqual(rel, {
    absPath: join(VAULT_ROOT, "World-perspectives/Digital tools.md"),
    relPath: "World-perspectives/Digital tools.md",
    lines: { start: 42, end: 83 },
  });
  console.log("PASS  relative href resolution works cleanly");

  assert.deepEqual(exceptions, [], `uncaught exceptions: ${exceptions.join(" | ")}`);
  console.log("ALL CHECKS PASSED");
  ws.close();
} finally {
  die();
}
