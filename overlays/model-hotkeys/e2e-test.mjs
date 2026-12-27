#!/usr/bin/env node
/**
 * End-to-end test of the model-hotkeys overlay against a REAL pi-web that serves
 * it (no --inject): press Cmd+1/2/3 as trusted browser key events on the focused
 * composer and check the agent really switched — ground truth is the session
 * state the server reports, not the toolbar.
 *
 * Only ever run this against a throwaway pi-web (PI_WEB_URL, never port 30141).
 * It sends ONE tiny prompt ("Reply with OK") to glm-5.3-flash on a throwaway /tmp
 * session — pi writes no session file (and the UI cannot open the session) before
 * the first message — then switches models, which costs nothing. The sessions it
 * creates are deleted at the end.
 *
 *   PI_WEB_IDLE_TIMEOUT_MS=3600000 /opt/homebrew/bin/pi-web --hostname 127.0.0.1 --port 30199 --no-open &
 *   PI_WEB_URL=http://127.0.0.1:30199 node overlays/model-hotkeys/e2e-test.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BASE = process.env.PI_WEB_URL || "http://127.0.0.1:30199";
if (!/:(?!30141$)\d+$/.test(new URL(BASE).host)) { console.error("refusing to run against the main pi-web (port 30141)"); process.exit(2); }
const CDP = 9384;
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? "  — " + detail : ""}`); if (!ok) failed += 1; };

const html = await (await fetch(BASE + "/")).text();
check(html.includes("pi-web-model-hotkeys.js"), "server serves the overlay tag (no inject)");
if (!html.includes("pi-web-model-hotkeys.js")) process.exit(1);

const api = async (path, init) => { const r = await fetch(BASE + path, init); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sessionIds = async () => ((await api("/api/sessions?summary=1")).body.sessions || []).map((s) => s.id);
const agentState = async (id) => (await api(`/api/agent/${encodeURIComponent(id)}?systemPrompt=0`)).body;
const isModel = (s, provider, modelId, level) => s?.state?.model?.provider === provider && s?.state?.model?.id === modelId && s?.state?.thinkingLevel === level;
const created = new Set();
const cleanup = async () => { for (const id of created) await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {}); };

// --- a throwaway session the UI can open: one message, on a known cheap model -------
const made = await post("/api/agent/new", { cwd: "/tmp", type: "ensure_session", provider: "zai", modelId: "glm-5.3-flash", thinkingLevel: "low" });
const SID = made.body?.sessionId || made.body?.data?.sessionId;
check(typeof SID === "string" && /^[0-9a-z-]{8,}$/i.test(SID), "created a throwaway /tmp session on zai/glm-5.3-flash · low", JSON.stringify(made).slice(0, 120));
if (!SID) process.exit(1);
created.add(SID);
await post(`/api/agent/${encodeURIComponent(SID)}`, { type: "prompt", message: "Reply with exactly the word OK and nothing else." });
// The running flag can lag or stick on the state endpoint, so the oracle is the
// message itself: a finished run ends with a stopReason (as no-esc-abort's e2e does).
const stopReason = async () => {
  const r = await api(`/api/sessions/${encodeURIComponent(SID)}?deferThinking=1&deferMedia=1&tree=summary`);
  const msgs = r.body?.context?.messages || r.body?.messages || [];
  const last = [...msgs].reverse().find((m) => m.role === "assistant");
  return last ? String(last.stopReason) : "no-assistant-message";
};
let s0, ended = "pending";
for (let i = 0; i < 90 && ended === "pending"; i++) { await sleep(1000); ended = (await stopReason()) || "pending"; }
const listed = (await sessionIds()).includes(SID);
s0 = await agentState(SID);
check(ended !== "pending" && listed, "its one prompt finished and the session is listed (so the UI can open it)", JSON.stringify({ stopReason: ended, listed, model: s0.state?.model, level: s0.state?.thinkingLevel }));
if (!listed) { await cleanup(); process.exit(1); }

const profile = mkdtempSync(join(tmpdir(), "piweb-hotkeys-e2e-"));
const edge = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
const die = () => { try { edge.kill("SIGKILL"); } catch {} spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on("exit", die);

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) { await sleep(250); try { page = (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((t) => t.type === "page"); } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws")); });
  let seq = 0; const pending = new Map(); const handlers = new Map(); const exceptions = [];
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } else if (m.method) for (const h of handlers.get(m.method) || []) h(m.params); };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const on = (m, h) => { if (!handlers.has(m)) handlers.set(m, []); handlers.get(m).push(h); };
  on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  await send("Page.enable"); await send("Runtime.enable");
  const evalJs = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? "EVAL ERROR " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value; };

  // Press a chord like a keyboard does: trusted key event on the focused composer.
  const META = 4, SHIFT = 8;
  const press = async (key, code, vk, modifiers = META) => {
    await evalJs(`document.querySelector("textarea.chat-input-textarea")?.focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  };
  // What the toolbar shows, and which page mode the composer is in (existing
  // session = draftKey is the session id; new session = "new:<uuid>:<cwd>").
  const PROPS = `(() => { const ta = document.querySelector("textarea.chat-input-textarea"); if (!ta) return JSON.stringify({error:"no composer"}); let f = ta[Object.keys(ta).find(k => k.startsWith("__reactFiber$"))]; for (let i = 0; f && i < 100; f = f.return, i++) { const p = f.memoizedProps; if (p && typeof p === "object" && typeof p.onModelChange === "function") return JSON.stringify({draftKey: p.draftKey, model: p.model ? p.model.provider + "/" + p.model.modelId : null, level: p.thinkingLevel}); } return JSON.stringify({error:"no props"}); })()`;
  const OVR = async () => JSON.parse(await evalJs("JSON.stringify({switches:window.__piWebModelHotkeys?.switches, failures:window.__piWebModelHotkeys?.failures, lastError:window.__piWebModelHotkeys?.lastError, toast:document.querySelector('.pi-web-model-hotkeys-toast')?.textContent || null})"));
  // Wait for the agent to report the expected model, as it does after a picker pick.
  const settle = async (id, provider, modelId, level, ms = 10000) => {
    const t0 = Date.now(); let s;
    while (Date.now() - t0 < ms) { s = await agentState(id); if (isModel(s, provider, modelId, level)) return s; await sleep(250); }
    return s;
  };

  // --- existing session: cmd+1, cmd+2, cmd+3, one at a time ---------------------
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(5000);
  check((await evalJs("!!window.__piWebModelHotkeys")) === true, "overlay active in the real page");
  const props0 = JSON.parse(await evalJs(PROPS));
  check(props0.draftKey === SID, "the page opened the existing session (not a new-session fallback)", JSON.stringify(props0));
  s0 = await agentState(SID);
  check(isModel(s0, "zai", "glm-5.3-flash", "low"), "baseline: the throwaway session is on zai/glm-5.3-flash · low", JSON.stringify({ model: s0.state?.model, level: s0.state?.thinkingLevel }));
  if (props0.draftKey !== SID) process.exit(1);

  // Press, then wait for three independent witnesses: the overlay's own verdict,
  // the agent's state on the server, and the toolbar.
  const pressAndExpect = async (key, code, vk, provider, modelId, level, what) => {
    const before = await OVR();
    await press(key, code, vk);
    let ovr; const t0 = Date.now();
    do { await sleep(100); ovr = await OVR(); } while (ovr.switches + ovr.failures === before.switches + before.failures && Date.now() - t0 < 10000);
    const s = await settle(SID, provider, modelId, level, 10000);
    const toolbar = JSON.parse(await evalJs(PROPS));
    const ok = isModel(s, provider, modelId, level) && ovr.switches === before.switches + 1 && ovr.failures === before.failures && toolbar.model === `${provider}/${modelId}` && toolbar.level === level;
    check(ok, what, JSON.stringify({ agent: { model: s.state?.model, level: s.state?.thinkingLevel }, toolbar, ovr }));
  };
  await pressAndExpect("1", "Digit1", 49, "meridian-agy", "gemini-helium", "xhigh", "cmd+1 switched the agent to meridian-agy/gemini-helium · xhigh");
  await pressAndExpect("2", "Digit2", 50, "zai", "glm-5.4", "max", "cmd+2 switched the agent to zai/glm-5.4 · max");
  await pressAndExpect("3", "Digit3", 51, "zai", "glm-5.3-flash", "max", "cmd+3 switched the agent to zai/glm-5.3-flash · max");
  await pressAndExpect("4", "Digit4", 52, "meridian-agy", "gemini-4-neon", "xhigh", "cmd+4 switched the agent to meridian-agy/gemini-4-neon · xhigh");

  // --- three chords within milliseconds: queued, each judged after it settles ----
  let s;
  const rapidBefore = await OVR();
  for (const [k, c, vk] of [["2", "Digit2", 50], ["1", "Digit1", 49], ["3", "Digit3", 51]]) {
    await evalJs(`document.querySelector("textarea.chat-input-textarea")?.focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: c, modifiers: META, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: c, modifiers: META, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
  let rapid; const tr = Date.now();
  do { await sleep(100); rapid = await OVR(); } while (rapid.switches + rapid.failures < rapidBefore.switches + rapidBefore.failures + 3 && Date.now() - tr < 15000);
  s = await settle(SID, "zai", "glm-5.3-flash", "max", 5000);
  check(isModel(s, "zai", "glm-5.3-flash", "max") && rapid.switches === rapidBefore.switches + 3 && rapid.failures === rapidBefore.failures, "cmd+2, cmd+1, cmd+3 pressed back-to-back all land (last wins: zai/glm-5.3-flash · max)", JSON.stringify({ agent: { model: s.state?.model, level: s.state?.thinkingLevel }, ovr: rapid }));

  // --- chords that are not bound leave the model alone ----------------------
  await press("1", "Digit1", 49, META | SHIFT);
  await press("5", "Digit5", 53);
  await sleep(1500);
  s = await agentState(SID);
  check(isModel(s, "zai", "glm-5.3-flash", "max"), "cmd+shift+1 and cmd+5 change nothing", JSON.stringify({ model: s.state?.model, level: s.state?.thinkingLevel }));

  // --- new (unsaved) session page: the choice sticks like a picker pick, no session yet ---
  // The app's own "new session" URL is /?cwd=<dir>; a bare / reopens the last session.
  const before = new Set(await sessionIds());
  await send("Page.navigate", { url: `${BASE}/?cwd=${encodeURIComponent("/tmp")}` });
  await sleep(5000);
  const np0 = JSON.parse(await evalJs(PROPS));
  check(String(np0.draftKey).startsWith("new:"), "the new-session page is in new-session mode", JSON.stringify(np0));
  const npBefore = await OVR();
  await press("2", "Digit2", 50);
  let npOvr; const tn = Date.now();
  do { await sleep(100); npOvr = await OVR(); } while (npOvr.switches + npOvr.failures === npBefore.switches + npBefore.failures && Date.now() - tn < 10000);
  const np1 = JSON.parse(await evalJs(PROPS));
  const fresh = (await sessionIds()).filter((id) => !before.has(id));
  for (const id of fresh) created.add(id);
  check(np1.model === "zai/glm-5.4" && np1.level === "max" && npOvr.switches === npBefore.switches + 1 && npOvr.failures === npBefore.failures, "cmd+2 on a new-session page sets zai/glm-5.4 · max for the next prompt (as the picker does)", JSON.stringify({ toolbar: np1, ovr: npOvr, ms: Date.now() - tn }));
  check(fresh.length === 0, "no session is created by the hotkey alone", fresh.join(","));

  check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
  ws.close();
} finally {
  die();
  await cleanup();
}
const left = (await sessionIds()).filter((id) => created.has(id));
check(left.length === 0, "throwaway sessions deleted", left.join(","));
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
