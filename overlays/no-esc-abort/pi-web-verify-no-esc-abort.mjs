#!/usr/bin/env node
/**
 * Read-only check of the no-keyboard-abort overlay on the running pi-web.
 *
 *   node ~/.pi/agent/bin/pi-web-verify-no-esc-abort.mjs
 *   node ~/.pi/agent/bin/pi-web-verify-no-esc-abort.mjs --inject   # before a restart
 *
 * Never restarts pi-web. Every non-GET the page makes is blocked, so a Stop
 * click or a leaked abort cannot reach the agent.
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const PORT = 9378;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const INJECT = process.argv.includes("--inject");
const TAG = '<script src="/pi-web-no-esc-abort.js" defer></script>';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`);
  if (!ok) failed += 1;
};
// When did the server we are talking to start? If it predates the overlay install,
// the fix is on disk but was never loaded.
const serverStarted = () => {
  try {
    return spawnSync("ps", ["-eo", "pid,lstart,command"], { encoding: "utf8" }).stdout
      .split("\n").filter((l) => /pi-web --hostname/.test(l) && !/grep/.test(l))
      .map((l) => l.trim().replace(/\s+\S*pi-web\b.*$/, "")).join(" | ") || "not running";
  } catch { return "unknown"; }
};
const overlayInstalled = () => {
  try { return spawnSync("stat", ["-f", "%Sm", "/opt/homebrew/lib/node_modules/@agegr/pi-web/public/pi-web-no-esc-abort.js"], { encoding: "utf8" }).stdout.trim(); } catch { return "unknown"; }
};

const html = await (await fetch(BASE + "/")).text();
const jsRes = await fetch(BASE + "/pi-web-no-esc-abort.js");
const jsServed = jsRes.ok && (await jsRes.text()).includes("abort_bash");
if (!(html.includes(TAG) || INJECT) || !jsServed) {
  // Delivery is the precondition for everything else. Without it the overlay is not in
  // the browser at all, and behavioural checks below are meaningless — say so and stop.
  console.log("FAIL  the overlay is NOT live on this pi-web");
  console.log(`      tag in served HTML: ${html.includes(TAG)}   script served: ${jsServed}`);
  console.log(`      pi-web running since:   ${serverStarted()}`);
  console.log(`      overlay installed at:   ${overlayInstalled()}`);
  console.log("      → on disk but not loaded: RESTART pi-web (never from an agent session), then reload the page.");
  if (!INJECT) process.exit(1);
  console.log("WARN  continuing with --inject: this tests the local script in a fresh page, NOT what your browser runs.\n");
}
if (jsServed) console.log("PASS  overlay is served by pi-web (tag in HTML: " + html.includes(TAG) + ")");

const running = (await (await fetch(BASE + "/api/agent/running")).json()).runningSessionIds || [];
check(running.length >= 1, "a running session to inspect", running.join(","));
if (!running.length) process.exit(failed ? 1 : 0);
const SID = running[0];

const profile = mkdtempSync(join(tmpdir(), "piweb-noesc-verify-"));
const edge = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
const die = () => { try { edge.kill("SIGKILL"); } catch {} spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on("exit", die);
process.on("SIGINT", () => process.exit(130));

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(250);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
  }
  check(!!page, "headless Edge started");
  if (!page) process.exit(1);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP websocket")); });
  let seq = 0;
  const pending = new Map();
  const handlers = new Map();
  const exceptions = [];
  const blocked = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method) for (const h of handlers.get(m.method) || []) h(m.params);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const on = (method, h) => { (handlers.get(method) ?? handlers.set(method, []).get(method)).push(h); };
  on("Fetch.requestPaused", (p) => {
    if (p.request.method !== "GET") {
      blocked.push(p.request.method + " " + p.request.url.replace(BASE, ""));
      send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    } else send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
  });
  on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  await send("Page.enable");
  await send("Runtime.enable");
  if (INJECT) await send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(new URL("./pi-web-no-esc-abort.js", import.meta.url), "utf8") });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? "EVAL ERROR " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value;
  };

  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(5000);
  check((await evalJs("!!window.__piWebNoEscAbort")) === true, "overlay is active");

  const post = (type) => `fetch("/api/agent/${SID}",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({type:${JSON.stringify(type)}})}).then(r=>r.json()).then(j=>JSON.stringify(j)).catch(e=>"ERR "+e.message)`;
  const counts = () => evalJs(`JSON.stringify({blocked:window.__piWebNoEscAbort.blocked,allowed:window.__piWebNoEscAbort.allowed})`);
  const agentPosts = () => blocked.filter((b) => b.startsWith("POST ") && b.includes("/api/agent/")).length;

  const before = JSON.parse(await counts());
  const netBefore = agentPosts();
  const swallowed = JSON.parse(await evalJs(post("abort")));
  const afterDirect = JSON.parse(await counts());
  check(swallowed.data === null && afterDirect.blocked === before.blocked + 1 && agentPosts() === netBefore, "ungestured abort POST never leaves the page", JSON.stringify({ swallowed, afterDirect }));

  // A prompt POST is not an abort and must still be issued (CDP then blocks it).
  const netBeforePrompt = agentPosts();
  await evalJs(post("prompt"));
  check(agentPosts() === netBeforePrompt + 1 && JSON.parse(await counts()).blocked === afterDirect.blocked, "non-abort POSTs are not swallowed");

  // Trusted click on a button authorizes exactly the abort POST in that turn.
  await evalJs(`(() => {
    const b = document.createElement("button");
    b.id = "pi-web-noesc-probe";
    b.style.cssText = "position:fixed;top:0;left:0;width:48px;height:48px;z-index:2147483647";
    b.addEventListener("click", () => fetch("/api/agent/${SID}",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({type:"abort_bash"})}));
    document.body.appendChild(b);
    return "ok";
  })()`);
  const box = JSON.parse(await evalJs(`JSON.stringify(document.getElementById("pi-web-noesc-probe").getBoundingClientRect())`));
  const netBeforeClick = agentPosts();
  const allowedBefore = JSON.parse(await counts()).allowed;
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x + 8, y: box.y + 8, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 8, y: box.y + 8, button: "left", clickCount: 1 });
  await sleep(200);
  const afterClick = JSON.parse(await counts());
  check(afterClick.allowed === allowedBefore + 1 && agentPosts() === netBeforeClick + 1, "button activation is allowed to abort", JSON.stringify(afterClick));

  // After that turn, a bare abort is blocked again.
  const mid = JSON.parse(await counts());
  await evalJs(post("abort"));
  const afterAgain = JSON.parse(await counts());
  check(afterAgain.blocked === mid.blocked + 1, "authorization does not leak past the click");

  // Trusted Escape on the composer: if the app tries to cancel, the POST dies here.
  const runningNow = await evalJs(`fetch("/api/agent/${SID}?systemPrompt=0").then(r=>r.json()).then(j=>!!j.running).catch(()=>false)`);
  await evalJs(`document.querySelector("textarea.chat-input-textarea")?.focus()`);
  const blockedBeforeEsc = JSON.parse(await counts()).blocked;
  const netBeforeEsc = agentPosts();
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(300);
  const blockedAfterEsc = JSON.parse(await counts()).blocked;
  const escBlocked = blockedAfterEsc > blockedBeforeEsc && agentPosts() === netBeforeEsc;
  if (runningNow === true) check(escBlocked, "Escape while running does not cancel", `blocked ${blockedBeforeEsc}->${blockedAfterEsc}, network abort issued: ${agentPosts() !== netBeforeEsc}`);
  else check(agentPosts() === netBeforeEsc, "Escape while idle does not cancel", `running=${runningNow}`);

  // The future chord dispatches a synthetic Escape. It must reach the app's
  // stop path (and still be blocked, because the gate was not armed here).
  if (runningNow === true) {
    const b0 = JSON.parse(await counts()).blocked;
    const n0 = agentPosts();
    await evalJs(`document.querySelector("textarea.chat-input-textarea")?.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}))`);
    await sleep(100);
    const b1 = JSON.parse(await counts()).blocked;
    check(b1 > b0 && agentPosts() === n0, "app stop path is reachable for a configured chord, and still gated");
  }

  check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
  ws.close();
} finally {
  die();
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
