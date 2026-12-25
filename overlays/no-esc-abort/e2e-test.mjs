#!/usr/bin/env node
/**
 * End-to-end test of the no-esc-abort overlay against a REAL pi-web that
 * serves it (no --inject): start a prompt, press Escape like Karabiner does
 * (trusted browser key event on the focused composer), and check the run
 * survived. Then click the real Stop button and check it stopped.
 *
 * Only ever run this against a throwaway pi-web (PORT env), never the main one:
 * it sends a prompt and an abort on purpose.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30199";
if (!/:(?!30141$)\d+$/.test(new URL(BASE).host)) { console.error("refusing to run against the main pi-web (port 30141)"); process.exit(2); }
const CDP = 9383;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`); if (!ok) failed += 1; };

const html = await (await fetch(BASE + "/")).text();
check(html.includes("pi-web-no-esc-abort.js"), "server serves the overlay tag (no inject)");

const profile = mkdtempSync(join(tmpdir(), "piweb-e2e-"));
const edge = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--window-size=1400,900", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
const die = () => { try { edge.kill("SIGKILL"); } catch {} spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on("exit", die);

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) { await sleep(250); try { page = (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((t) => t.type === "page"); } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws")); });
  let seq = 0; const pending = new Map(); const handlers = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } else if (m.method) for (const h of handlers.get(m.method) || []) h(m.params); };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const on = (m, h) => { if (!handlers.has(m)) handlers.set(m, []); handlers.get(m).push(h); };
  // Watch what leaves the page: an abort POST that reaches the network = the bug.
  const netAborts = [];
  on("Fetch.requestPaused", (p) => {
    const isAbort = p.request.method === "POST" && /\/api\/agent\/[^/]+$/.test(p.request.url) && /"type":"abort/.test(p.request.postData || "");
    if (isAbort) netAborts.push(p.request.postData);
    send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
  });
  await send("Page.enable"); await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const evalJs = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? "EVAL ERROR " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value; };

  await send("Page.navigate", { url: `${BASE}/` });
  await sleep(6000);
  check((await evalJs("!!window.__piWebNoEscAbort")) === true, "overlay active in the real page");

  // --- start a real prompt in a throwaway session (this server is disposable) ---
  const sid = await evalJs(`(async () => {
    // Same two steps the UI performs: ensure a session, then post the prompt to it.
    const r = await fetch("/api/agent/new", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({cwd:"/tmp",type:"ensure_session"})});
    const j = await r.json().catch(()=>({}));
    const id = j?.sessionId || j?.data?.sessionId;
    if (!id) return JSON.stringify(j).slice(0,200);
    const p = await fetch("/api/agent/" + encodeURIComponent(id), {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({type:"prompt",message:"Write a 1500-word essay on the history of the postal service, one paragraph at a time. Do not stop early and do not ask questions."})});
    const pj = await p.json().catch(()=>({}));
    return id;
  })()`);
  check(typeof sid === "string" && /^[0-9a-z-]{8,}$/i.test(sid), "started a streaming session on the throwaway server", String(sid).slice(0, 80));
  if (!/^[0-9a-z-]{8,}$/i.test(sid)) process.exit(1);

  await send("Page.navigate", { url: `${BASE}/?session=${sid}` });
  await sleep(5000);
  const running0 = await evalJs(`fetch("/api/agent/${sid}?systemPrompt=0").then(r=>r.json()).then(j=>!!j.running).catch(()=>false)`);
  check(running0 === true, "agent is streaming");

  // --- press Escape the way Karabiner does: a real browser key event, composer focused ---
  await evalJs(`document.querySelector("textarea.chat-input-textarea")?.focus()`);
  // The real Stop button: title = chat.stopAgent ("Stop agent"), a 10x10 svg with a single filled rect.
  const STOP_FINDER = `(() => { const b=[...document.querySelectorAll('button[title]')].find(b=>/^stop agent$/i.test(b.title.trim()) && b.querySelector('svg rect')); if(!b) return "null"; const r=b.getBoundingClientRect(); return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2,title:b.title}); })()`;
  const stopBtn = await evalJs(`(() => { const b=[...document.querySelectorAll('button[title]')].find(b=>/^stop agent$/i.test(b.title.trim())); return b ? JSON.stringify({title:b.title}) : "none"; })()`);
  for (let i = 1; i <= 3; i++) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(1200);
  }
  const running1 = await evalJs(`fetch("/api/agent/${sid}?systemPrompt=0").then(r=>r.json()).then(j=>!!j.running).catch(()=>false)`);
  const st = JSON.parse(await evalJs(`JSON.stringify({blocked:window.__piWebNoEscAbort.blocked, allowed:window.__piWebNoEscAbort.allowed})`));
  check(netAborts.length === 0, "no abort POST reached the network after 3 Escape presses", JSON.stringify({ netAborts, stopBtn }));
  check(running1 === true, "agent is STILL running after Escape (the bug)", JSON.stringify(st));

  // --- the Stop button must still work ---
  const box = await evalJs(STOP_FINDER);
  let boxObj = null; try { boxObj = JSON.parse(box); } catch {}
  if (boxObj && typeof boxObj.x === "number") {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: boxObj.x, y: boxObj.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: boxObj.x, y: boxObj.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: boxObj.x, y: boxObj.y, button: "left", clickCount: 1 });
    await sleep(2500);
    // Ground truth is the message itself: an aborted run ends with stopReason "aborted".
    // (the running flag can lag / stick on this endpoint, so it is not the oracle)
    const ended = await evalJs(`(async () => {
      const r = await fetch("/api/sessions/" + ${JSON.stringify(sid)} + "?deferThinking=1&deferMedia=1&tree=summary", {cache:"no-store"});
      const j = await r.json().catch(()=>null);
      const msgs = j?.context?.messages || j?.messages || [];
      const last = [...msgs].reverse().find(m => m.role === "assistant");
      return last ? String(last.stopReason) : "no-assistant-message";
    })()`);
    const st2 = JSON.parse(await evalJs(`JSON.stringify({blocked:window.__piWebNoEscAbort.blocked, allowed:window.__piWebNoEscAbort.allowed})`));
    check(netAborts.length >= 1 && /abort/i.test(ended), "Stop button still stops the run", JSON.stringify({ netAborts: netAborts.length, stopReason: ended, st2 }));
  } else check(false, "Stop button found (session may have finished before the click)", String(box).slice(0, 120));
  ws.close();
} finally { die(); }
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
