#!/usr/bin/env node
/**
 * Read-only verifier for the notes-drawer overlay on the running pi-web.
 *
 *   node ~/.pi/agent/bin/pi-web-verify-notes-drawer.mjs            # verify served HTML
 *   node ~/.pi/agent/bin/pi-web-verify-notes-drawer.mjs --inject   # inject local JS before restart
 *
 * Every non-GET request to pi-web is blocked so nothing is leased, sent, or aborted.
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const PORT = 9379;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const INJECT = process.argv.includes("--inject");
const TAG = '<script src="/pi-web-notes-drawer.js" defer></script>';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`);
  if (!ok) failed += 1;
};

const html = await (await fetch(BASE + "/")).text();
check(INJECT || html.includes(TAG), "served index.html includes the overlay", html.includes(TAG) || INJECT ? "" : "needs a pi-web start");
const js = await (await fetch(BASE + "/pi-web-notes-drawer.js").catch(() => ({ ok: false, text: async () => "" }))).text();
check(INJECT || js.includes("__piWebNotesDrawer"), "overlay script is served", js.includes("__piWebNotesDrawer") || INJECT ? "" : "needs a pi-web start (new public/ file)");

const profile = mkdtempSync(join(tmpdir(), "piweb-notes-drawer-verify-"));
const edge = spawn(
  EDGE,
  ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--window-size=1400,900", "about:blank"],
  { stdio: "ignore" },
);
const die = () => {
  try { edge.kill("SIGKILL"); } catch {}
  spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
process.on("exit", die);
process.on("SIGINT", () => process.exit(130));

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(250);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
  }
  check(!!page, "headless Edge started");
  if (!page) { die(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP websocket")); });
  let seq = 0;
  const pending = new Map();
  const handlers = new Map();
  const exceptions = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method) {
      for (const h of handlers.get(m.method) || []) h(m.params);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const on = (method, h) => { if (!handlers.has(method)) handlers.set(method, []); handlers.get(method).push(h); };
  on("Fetch.requestPaused", (p) => {
    if (p.request.method !== "GET") send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    else send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
  });
  on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));

  await send("Page.enable");
  await send("Runtime.enable");
  if (INJECT) {
    await send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(new URL("./pi-web-notes-drawer.js", import.meta.url), "utf8") });
  }
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text } : r.result.value;
  };

  await send("Page.navigate", { url: `${BASE}/` });
  await sleep(2500);
  const res = await evalJs(`(() => {
    const d = window.__piWebNotesDrawer;
    const toggle = document.getElementById("pwnd-toggle");
    const drawer = document.getElementById("pwnd-drawer");
    if (!d || !toggle || !drawer) return { present: false };
    toggle.click();
    const opened = d.isOpen() && drawer.classList.contains("is-open");
    const padRight = document.documentElement.style.paddingRight;
    d.setOpen(false);
    const closed = !d.isOpen() && !drawer.classList.contains("is-open");
    return { present: true, url: d.url, opened, padRight, closed };
  })()`);
  check(res?.present && res.opened && res.closed, "drawer mounts, opens, docks, and closes cleanly", JSON.stringify(res));
  check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
  ws.close();
} finally {
  die();
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
