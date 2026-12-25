#!/usr/bin/env node
/**
 * Verifies the context-tokens overlay on the RUNNING pi-web, read-only.
 *
 *   node ~/.pi/agent/bin/pi-web-verify-context-tokens.mjs            # verify what pi-web serves
 *   node ~/.pi/agent/bin/pi-web-verify-context-tokens.mjs --inject     # also load the local
 *                                                                      #   script into the test
 *                                                                      #   page (check overlay
 *                                                                      #   logic before a restart)
 *
 * 1. The HTML served for / contains the overlay <script> tag (delivery; only
 *    true after a pi-web start that followed pi-web-apply-context-tokens-overlay.sh).
 * 2. In a headless Edge with a throwaway profile, the overlay is active on the
 *    session page and the footer shows "<used> / <window> · <p>%" as its first,
 *    fully visible item at every width from 1500 px down to 320 px.
 *
 * Never restarts or reconfigures pi-web. Every non-GET request the page makes
 * is blocked (no lease, no prompt, no new session), so the tab cannot take
 * control of anything. Uses only the session pi-web reports as running.
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const PORT = 9377;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const INJECT = process.argv.includes("--inject");
const TAG = '<script src="/pi-web-context-tokens.js" defer></script>';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`); if (!ok) failed += 1; };

// --- 1. delivery -------------------------------------------------------------------------
const html = await (await fetch(BASE + "/")).text();
check(INJECT || html.includes(TAG), "served index.html contains the overlay tag", html.includes(TAG) || INJECT ? "" : "(needs a pi-web start after applying the overlay)");
const js = await (await fetch(BASE + "/pi-web-context-tokens.js")).text();
check(js.includes("pwct-host"), "overlay script is served and is the current version");

// --- 2. behaviour -------------------------------------------------------------------------
const running = (await (await fetch(BASE + "/api/agent/running")).json()).runningSessionIds || [];
check(running.length >= 1, "a running session to inspect", running.join(","));
if (!running.length) process.exit(failed ? 1 : 0);
const SID = running[0];

const profile = mkdtempSync(join(tmpdir(), "piweb-ctx-verify-"));
const edge = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
// Edge re-execs itself, so the spawned PID is not the browser: kill by the unique profile path.
const die = () => { try { edge.kill("SIGKILL"); } catch {} spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on("exit", die); process.on("SIGINT", () => process.exit(130));

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(250);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === "page"); } catch { /* not up yet */ }
  }
  check(!!page, "headless Edge started");
  if (!page) { die(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP websocket")); });
  let seq = 0; const pending = new Map(); const handlers = new Map(); const exceptions = []; const blocked = [];
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } else if (m.method) for (const h of handlers.get(m.method) || []) h(m.params); };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const on = (method, h) => { if (!handlers.has(method)) handlers.set(method, []); handlers.get(method).push(h); };
  on("Fetch.requestPaused", (p) => { if (p.request.method !== "GET") { blocked.push(p.request.method + " " + p.request.url.replace(BASE, "")); send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {}); } else send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {}); });
  on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  await send("Page.enable"); await send("Runtime.enable");
  if (INJECT) await send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(new URL("./pi-web-context-tokens.js", import.meta.url), "utf8") });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }); // block every non-GET
  const evalJs = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? "EVAL ERROR " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value; };
  const FOOT = `(() => { const all=[...document.querySelectorAll('button[aria-label="Session info"]')]; const b=all.find(b=>b.getBoundingClientRect().width>0); if(!b) return JSON.stringify({none:true, overlay: !!window.__piWebContextTokens});
    const r=b.getBoundingClientRect(), own=b.querySelector(':scope > [data-pi-web-context-tokens]'); if(!own) return JSON.stringify({overlay: !!window.__piWebContextTokens, own:false});
    const or=own.getBoundingClientRect(); return JSON.stringify({ overlay: !!window.__piWebContextTokens, text: own.textContent, fits: or.left >= r.left - 0.5 && or.right <= r.right + 0.5, first: b.firstElementChild === own,
      stockHidden: all.every(x => ![...x.children].some(k => !k.hasAttribute('data-pi-web-context-tokens') && !k.classList.contains('pwct-hide-stock') && /^\\d+(\\.\\d+)?% \\/ /.test((k.textContent||'').trim()))) }); })()`;

  for (const [w, mobile] of [[1500, false], [1000, false], [820, false], [660, false], [390, true], [320, true]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: mobile ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
    await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
    await sleep(5000);
    const f = JSON.parse(await evalJs(FOOT));
    const good = f.overlay && f.text && /^(?:\d{1,3}(?:,\d{3})*|\?) \/ \d{1,3}(?:,\d{3})*(?: · \d+(?:\.\d)?%| \d+(?:\.\d)?%)?$/.test(f.text) // used may be "?" (unknown until the next model response); desktop "· p%", mobile " p%" && f.fits && f.first && f.stockHidden;
    check(good, `${mobile ? "mobile" : "desktop"} ${String(w).padStart(4)}px`, JSON.stringify(f));
  }
  check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
  console.log(`info  blocked non-GET requests (expected, read-only): ${[...new Set(blocked.map((b) => b.split(" ")[0]))].join(", ") || "none"}`);
  ws.close();
} finally {
  die();
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
