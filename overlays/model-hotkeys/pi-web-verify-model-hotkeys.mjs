#!/usr/bin/env node
/**
 * Read-only check of the model-hotkeys overlay on the running pi-web.
 *
 *   node ~/.pi/agent/bin/pi-web-verify-model-hotkeys.mjs
 *   node ~/.pi/agent/bin/pi-web-verify-model-hotkeys.mjs --inject   # before a restart
 *
 * Never restarts pi-web and never switches a model: every non-GET the page makes
 * is blocked at the network gate. The wiring is proven by pointing a chord at a
 * provider that does not exist, pressing it as a trusted key event on the focused
 * composer, and watching the app's own set_model POST die at that gate.
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const PORT = 9381;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const INJECT = process.argv.includes("--inject");
const TAG = '<script src="/pi-web-model-hotkeys.js" defer></script>';
const WEB_ROOT = "/opt/homebrew/lib/node_modules/@agegr/pi-web/public";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`);
  if (!ok) failed += 1;
};
const serverStarted = () => {
  try {
    return spawnSync("ps", ["-eo", "pid,lstart,command"], { encoding: "utf8" }).stdout
      .split("\n").filter((l) => /pi-web --hostname/.test(l) && !/grep/.test(l))
      .map((l) => l.trim().replace(/\s+\S*pi-web\b.*$/, "")).join(" | ") || "not running";
  } catch { return "unknown"; }
};
const stamp = (rel) => {
  try { return spawnSync("stat", ["-f", "%Sm", `${WEB_ROOT}/${rel}`], { encoding: "utf8" }).stdout.trim(); } catch { return "unknown"; }
};

const html = await (await fetch(BASE + "/")).text();
const jsRes = await fetch(BASE + "/pi-web-model-hotkeys.js");
const jsServed = jsRes.ok && (await jsRes.text()).includes("__piWebModelHotkeys");
const txtRes = await fetch(BASE + "/pi-web-model-hotkeys.txt");
const txtServed = txtRes.ok ? await txtRes.text() : "";
if (!(html.includes(TAG) || INJECT) || !jsServed) {
  console.log("FAIL  the overlay is NOT live on this pi-web");
  console.log(`      tag in served HTML: ${html.includes(TAG)}   script served: ${jsServed}`);
  console.log(`      pi-web running since:   ${serverStarted()}`);
  console.log(`      script installed at:     ${stamp("pi-web-model-hotkeys.js")}`);
  console.log("      → on disk but not loaded: RESTART pi-web (never from an agent session), then reload the page.");
  if (!INJECT) process.exit(1);
  console.log("WARN  continuing with --inject: this tests the local script in a fresh page, NOT what your browser runs.\n");
}
if (jsServed) console.log("PASS  overlay is served by pi-web (tag in HTML: " + html.includes(TAG) + ")");
const expected = ["meridian-agy/gemini-helium@xhigh", "zai/glm-5.4@max", "zai/glm-5.3-flash@max", "meridian-agy/gemini-4-neon@xhigh"];
const wantTxt = readFileSync(new URL("./pi-web-model-hotkeys.txt", import.meta.url), "utf8");
if (!INJECT) check(txtServed.replace(/\r/g, "") === wantTxt.replace(/\r/g, ""), "served bindings file equals the repo copy", txtServed ? "" : "not served");

const running = (await (await fetch(BASE + "/api/agent/running")).json()).runningSessionIds || [];
const SID = running[0] || (await (await fetch(BASE + "/api/sessions")).json())?.sessions?.[0]?.id;
check(!!SID, "a session page to inspect", SID || "none");
if (!SID) process.exit(failed ? 1 : 0);

const profile = mkdtempSync(join(tmpdir(), "piweb-hotkeys-verify-"));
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
      blocked.push(p.request.method + " " + p.request.url.replace(BASE, "") + " " + (p.request.postData || "").slice(0, 80));
      send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    } else send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
  });
  on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  await send("Page.enable");
  await send("Runtime.enable");
  if (INJECT) {
    // Bindings first: the overlay captures window.fetch at load, so the shim that
    // serves the repo copy must be in place before the overlay script runs.
    const txt = JSON.stringify(wantTxt);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.fetch = ((orig) => (input, init) => String(input) === "/pi-web-model-hotkeys.txt" ? Promise.resolve(new Response(${txt}, {status:200, headers:{"Content-Type":"text/plain"}})) : orig(input, init))(window.fetch.bind(window));` });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(new URL("./pi-web-model-hotkeys.js", import.meta.url), "utf8") });
  }
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? "EVAL ERROR " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value;
  };

  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  // Wait for the composer, not a fixed sleep: a busy server (its own agent running,
  // a session re-index in progress) can take well over 5 s to render the page.
  let composer = false;
  for (let i = 0; i < 80 && !composer; i++) { await sleep(250); composer = (await evalJs("!!document.querySelector('textarea.chat-input-textarea')")) === true; }
  check(composer, "the session page rendered its composer", composer ? "" : String(await evalJs("document.body.innerText.replace(/\\s+/g,' ').slice(0,160)")));
  await sleep(500);
  check((await evalJs("!!window.__piWebModelHotkeys")) === true, "overlay is active");
  if (!composer) process.exit(failed ? 1 : 0);

  const labels = JSON.parse(await evalJs(`JSON.stringify((window.__piWebModelHotkeys.bindings||[]).map(b => b.provider + "/" + b.modelId + "@" + b.thinkingLevel))`));
  check(JSON.stringify(labels) === JSON.stringify(expected), "bindings loaded in the page", JSON.stringify(labels));
  check(JSON.parse(await evalJs("JSON.stringify(window.__piWebModelHotkeys.ignored)")).length === 0, "no ignored lines in the bindings file");

  const PROPS = `(() => {
    const ta = document.querySelector("textarea.chat-input-textarea");
    if (!ta) return JSON.stringify({error: "no composer textarea"});
    let f = ta[Object.keys(ta).find(k => k.startsWith("__reactFiber$"))];
    for (let i = 0; f && i < 100; f = f.return, i++) {
      const p = f.memoizedProps;
      if (p && typeof p === "object" && typeof p.onModelChange === "function") {
        return JSON.stringify({modelChange: typeof p.onModelChange, thinkingLevelChange: typeof p.onThinkingLevelChange, model: p.model, thinkingLevel: p.thinkingLevel});
      }
    }
    return JSON.stringify({error: "composer props not found"});
  })()`;
  const props = JSON.parse(await evalJs(PROPS));
  check(!props.error && props.modelChange === "function" && props.thinkingLevelChange === "function", "the app's switch handlers are reachable from the composer", JSON.stringify(props));

  // A chord's named modifiers are true, every other one false.
  const lk = async (mods, key) => JSON.parse(await evalJs(`JSON.stringify((window.__piWebModelHotkeys.lookup({ctrl:${mods.includes("ctrl")},alt:${mods.includes("alt")},shift:${mods.includes("shift")},meta:${mods.includes("cmd")},key:${JSON.stringify(key)},code:${JSON.stringify(key)}})||{}).label || null)`));
  const l1 = await lk(["cmd"], "1"), l2 = await lk(["cmd"], "2"), l3 = await lk(["cmd"], "3"), l4 = await lk(["cmd"], "4");
  check(l1 === "gemini-helium · xhigh" && l2 === "glm-5.4 · max" && l3 === "glm-5.3-flash · max" && l4 === "gemini-4-neon · xhigh", "cmd+1/2/3/4 resolve to helium·xhigh, glm-5.4·max, glm-5.3-flash·max, neon·xhigh", JSON.stringify({ l1, l2, l3, l4 }));
  const s1 = await lk(["cmd", "shift"], "1"), c1 = await lk(["ctrl"], "1"), f5 = await lk(["cmd"], "5");
  check(s1 === null && c1 === null && f5 === null, "other chords are left alone", JSON.stringify({ s1, c1, f5 }));

  // Wiring: a chord to a provider that does not exist, pressed as a trusted key on
  // the focused composer. The app's own set_model POST must appear at the gate (and
  // be blocked there), and the overlay must report the failure instead of a switch.
  await evalJs(`(() => { const s = window.__piWebModelHotkeys; s.bindings = [{chord:{ctrl:false,alt:false,shift:false,meta:true,key:"1"}, provider:"hotkeys-probe", modelId:"nonexistent", thinkingLevel:null, label:"probe"}]; s.switches = 0; s.failures = 0; return "ok"; })()`);
  await evalJs(`document.querySelector("textarea.chat-input-textarea")?.focus()`);
  const netBefore = blocked.length;
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "1", code: "Digit1", modifiers: 4, windowsVirtualKeyCode: 49, nativeVirtualKeyCode: 49 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", modifiers: 4, windowsVirtualKeyCode: 49, nativeVirtualKeyCode: 49 });
  await sleep(4000); // the overlay lets a switch settle (~1.5 s) before it reports
  const setModelPosts = blocked.slice(netBefore).filter((b) => /POST \/api\/agent\/[^/ ]+ \{"type":"set_model"/.test(b));
  const after = JSON.parse(await evalJs("JSON.stringify({switches:window.__piWebModelHotkeys.switches, failures:window.__piWebModelHotkeys.failures, lastError:window.__piWebModelHotkeys.lastError})"));
  check(setModelPosts.length === 1, "a trusted cmd+1 reaches the app's own set_model (blocked at the gate, model untouched)", JSON.stringify({ net: blocked.slice(netBefore), after }));
  check(after.switches === 0 && after.failures === 1, "the failed switch is reported, not counted as done", JSON.stringify(after));
  check(await evalJs("!!document.querySelector('.pi-web-model-hotkeys-toast')") === true, "a toast explains the failure");
  if (failed) console.log("overlay trace:\n  " + (await evalJs("window.__piWebModelHotkeys.trace.join('\\n  ')")).replace(/\n/g, "\n  "));

  check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
  ws.close();
} finally {
  die();
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
