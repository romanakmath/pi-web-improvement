/**
 * Pi Web dictation + speak shortcuts + tap-to-dictate mic button.
 * Loaded into the pi-web page.
 *
 * Backend selection (auto-detected, no hardcoded private hostnames):
 *   1. Remote origin (e.g. Tailscale HTTPS): <origin>/asr/health -> <origin>/asr/transcribe
 *   2. Local machine: http://127.0.0.1:31046/health -> http://127.0.0.1:31046/transcribe
 *   3. Fallback: browser streams 16 kHz PCM16 straight to Deepgram using
 *      /pi-web-dictate-key.txt (tailnet-only, same as pi-web itself).
 *
 * Dictate: tap the floating mic button above the composer, or press
 *          Option+M / Cmd+D / Ctrl+Shift+D / Cmd+Shift+D
 * Speak last reply: Option+S (server-side /speak prompt, unchanged)
 */
(() => {
  if (window.__piWebDictate) return;
  window.__piWebDictate = true;

  // ---------------- state ----------------
  let mode = "idle";       // "idle" | "pending" | "local" | "deepgram"
  let listening = false;
  let stopping = false;
  let starting = false;
  let speakBusy = false;
  let mediaStream = null;
  let audioCtx = null;
  let workletNode = null;
  let sourceNode = null;
  let ws = null;
  let finals = [];
  let startupBuffer = [];  // Int16Array chunks buffered while backend probe runs
  let pendingAudio = [];   // ArrayBuffer chunks buffered while Deepgram connects
  let pcmBuffer = [];      // Int16Array chunks captured for local/server WAV upload
  let localBase = null;    // resolved ASR server base URL (cached only on success)
  let probeInFlight = null;
  let stopTimer = null;
  let badgeTimer = null;
  let badgeEl = null;
  let btnEl = null;
  let observedComposer = null;
  let composerObserver = null;
  let posRaf = 0;

  const isLocalHost =
    location.hostname === "127.0.0.1" ||
    location.hostname === "localhost" ||
    location.hostname === "[::1]";
  const LOCAL_CANDIDATES = isLocalHost
    ? ["http://127.0.0.1:31046"]
    : [`${location.origin}/asr`, "http://127.0.0.1:31046"];
  const MAX_PCM_CHUNKS = 2300; // 2048 samples/chunk @ 16 kHz ~= 294 s (under 300 s cap)

  const DG_WS =
    "wss://api.deepgram.com/v1/listen" +
    "?model=nova-3" +
    "&encoding=linear16" +
    "&sample_rate=16000" +
    "&channels=1" +
    "&interim_results=false" +
    "&smart_format=true" +
    "&punctuate=true" +
    "&endpointing=300";

  // ---------------- icons & styles ----------------
  const MIC_SVG =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="9" y="2" width="6" height="11" rx="3"/>' +
    '<path d="M5 10v1a7 7 0 0 0 14 0v-1"/>' +
    '<line x1="12" y1="18" x2="12" y2="22"/>' +
    '<line x1="8" y1="22" x2="16" y2="22"/></svg>';
  const STOP_SVG =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/></svg>';

  const ensureStyles = () => {
    if (document.getElementById("pw-dictate-style")) return;
    const style = document.createElement("style");
    style.id = "pw-dictate-style";
    style.textContent = `
      #pw-dictate-btn {
        position: fixed;
        z-index: 940;
        width: 44px;
        height: 44px;
        display: none;
        align-items: center;
        justify-content: center;
        padding: 0;
        border-radius: 999px;
        border: 1px solid color-mix(in srgb, var(--text, #1a1a1a) 20%, var(--border, #d0d7de));
        background: var(--bg-panel, #f5f5f5);
        color: var(--text, #1a1a1a);
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
        cursor: pointer;
        touch-action: manipulation;
        -webkit-tap-highlight-color: transparent;
        transition: background 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s;
      }
      #pw-dictate-btn svg {
        width: 20px;
        height: 20px;
      }
      #pw-dictate-btn.is-listening svg {
        width: 16px;
        height: 16px;
      }
      @media (max-width: 959px), (pointer: coarse) {
        #pw-dictate-btn {
          width: 52px;
          height: 52px;
        }
        #pw-dictate-btn svg {
          width: 24px;
          height: 24px;
        }
        #pw-dictate-btn.is-listening svg {
          width: 20px;
          height: 20px;
        }
      }
      #pw-dictate-btn:hover { background: var(--bg-hover, #e8e8e8); }
      #pw-dictate-btn.is-listening {
        background: #dc2626;
        border-color: #b91c1c;
        color: #ffffff;
        animation: pw-dictate-pulse 1.4s ease-in-out infinite;
      }
      #pw-dictate-btn.is-busy {
        opacity: 0.65;
        cursor: wait;
      }
      @keyframes pw-dictate-pulse {
        0%, 100% { box-shadow: 0 0 0 0 rgba(220, 38, 38, 0.45), 0 2px 10px rgba(0, 0, 0, 0.16); }
        50% { box-shadow: 0 0 0 7px rgba(220, 38, 38, 0), 0 2px 10px rgba(0, 0, 0, 0.16); }
      }
      #pw-dictate-badge {
        position: fixed;
        z-index: 941;
        display: none;
        max-width: min(320px, calc(100vw - 84px));
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        background: #111827;
        color: #f9fafb;
        border: 1px solid #374151;
        border-radius: 8px;
        padding: 6px 10px;
        font: 12px/1.35 system-ui, -apple-system, sans-serif;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
        pointer-events: none;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  };

  // ---------------- ui & positioning ----------------
  const pickEditor = () => {
    const exact = document.querySelector("textarea.chat-input-textarea");
    if (exact) {
      const r = exact.getBoundingClientRect();
      if (r.width >= 40 && r.height >= 16) return exact;
    }
    const list = Array.from(document.querySelectorAll("textarea"));
    let best = null;
    for (const ta of list) {
      const r = ta.getBoundingClientRect();
      if (r.width < 40 || r.height < 16) continue;
      if (!best || r.height > best.getBoundingClientRect().height) best = ta;
    }
    return best;
  };

  const composerBox = (ta) => ta.closest(".chat-composer-row") || ta.parentElement || ta;

  const isOwnedNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    return (
      node === btnEl ||
      node === badgeEl ||
      node.id === "pw-dictate-style"
    );
  };

  const setBtnState = (state) => {
    if (!btnEl) return;
    btnEl.classList.toggle("is-listening", state === "listening");
    btnEl.classList.toggle("is-busy", state === "starting" || state === "transcribing");
    btnEl.disabled = state === "starting" || state === "transcribing";
    if (state === "listening") {
      btnEl.innerHTML = STOP_SVG;
      btnEl.setAttribute("aria-label", "Stop dictation");
      btnEl.title = "Stop and transcribe (Option+M)";
    } else if (state === "starting") {
      btnEl.innerHTML = MIC_SVG;
      btnEl.setAttribute("aria-label", "Starting microphone");
      btnEl.title = "Starting microphone";
    } else if (state === "transcribing") {
      btnEl.innerHTML = MIC_SVG;
      btnEl.setAttribute("aria-label", "Transcribing");
      btnEl.title = "Transcribing";
    } else {
      btnEl.innerHTML = MIC_SVG;
      btnEl.setAttribute("aria-label", "Dictate");
      btnEl.title = "Dictate (Option+M)";
    }
  };

  const positionUI = () => {
    posRaf = 0;
    if (!btnEl) return;
    const ta = pickEditor();
    if (!ta) {
      btnEl.style.display = "none";
      if (observedComposer && composerObserver) {
        composerObserver.disconnect();
        observedComposer = null;
      }
      if (badgeEl && badgeEl.style.display === "block") {
        badgeEl.style.top = "";
        badgeEl.style.right = "16px";
        badgeEl.style.bottom = "16px";
      }
      return;
    }

    const box = composerBox(ta);
    if (box !== observedComposer) {
      if (composerObserver) composerObserver.disconnect();
      if (typeof ResizeObserver === "function") {
        composerObserver = new ResizeObserver(schedulePosition);
        composerObserver.observe(box);
      }
      observedComposer = box;
    }

    const r = box.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vLeft = vv ? vv.offsetLeft : 0;
    const vTop = vv ? vv.offsetTop : 0;
    btnEl.style.display = "inline-flex";
    const btnSize = Math.round(btnEl.getBoundingClientRect().width) || 44;
    const right = Math.max(8, Math.round(vLeft + vw - r.right));
    const top = Math.max(Math.round(vTop + 8), Math.round(r.top - (btnSize + 8)));

    btnEl.style.right = `${right}px`;
    btnEl.style.top = `${top}px`;

    if (badgeEl) {
      badgeEl.style.bottom = "";
      badgeEl.style.right = `${right + btnSize + 8}px`;
      badgeEl.style.top = `${top + Math.max(0, Math.round((btnSize - 28) / 2))}px`;
    }
  };

  const schedulePosition = () => {
    if (posRaf) return;
    posRaf = requestAnimationFrame(positionUI);
  };

  const showBadge = (text, autoHideMs = 0) => {
    clearTimeout(badgeTimer);
    badgeTimer = null;
    if (!badgeEl) {
      ensureStyles();
      badgeEl = document.createElement("div");
      badgeEl.id = "pw-dictate-badge";
      badgeEl.setAttribute("role", "status");
      badgeEl.setAttribute("aria-live", "polite");
      (document.body || document.documentElement).appendChild(badgeEl);
    }
    badgeEl.textContent = text;
    badgeEl.style.display = "block";
    positionUI();
    if (autoHideMs > 0) {
      badgeTimer = setTimeout(hideBadge, autoHideMs);
    }
  };

  const hideBadge = () => {
    clearTimeout(badgeTimer);
    badgeTimer = null;
    if (badgeEl) badgeEl.style.display = "none";
  };

  const mountButton = () => {
    if (btnEl || !document.body) return;
    ensureStyles();
    btnEl = document.createElement("button");
    btnEl.id = "pw-dictate-btn";
    btnEl.type = "button";
    setBtnState("idle");
    btnEl.addEventListener("mousedown", (e) => {
      // Keep focus in the prompt textarea when clicking on desktop.
      e.preventDefault();
    });
    btnEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggle();
    });
    document.body.appendChild(btnEl);

    window.addEventListener("resize", schedulePosition, { passive: true });
    window.addEventListener("scroll", schedulePosition, { passive: true, capture: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", schedulePosition, { passive: true });
      window.visualViewport.addEventListener("scroll", schedulePosition, { passive: true });
    }
    const mo = new MutationObserver((records) => {
      for (const rec of records) {
        if (isOwnedNode(rec.target)) continue;
        schedulePosition();
        return;
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    positionUI();
  };

  // ---------------- editor insertion ----------------
  const insertIntoEditor = (text) => {
    const ta = pickEditor();
    if (!ta) {
      console.warn("[pi-web-dictate] no editor textarea found");
      return false;
    }
    const current = ta.value ?? "";
    const sep = current && !/\s$/.test(current) ? " " : "";
    const next = current + sep + text;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(ta, next);
    else ta.value = next;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
    try {
      ta.setSelectionRange(next.length, next.length);
    } catch {}
    schedulePosition();
    return true;
  };

  // ---------------- helpers ----------------
  const fetchWithTimeout = async (url, init, timeoutMs) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  const probeUrl = async (base, timeoutMs) => {
    try {
      const r = await fetchWithTimeout(`${base}/health`, { cache: "no-store" }, timeoutMs);
      if (!r.ok) return false;
      const ct = (r.headers.get("content-type") || "").toLowerCase();
      if (!ct.includes("application/json")) return false;
      const data = await r.json();
      return Boolean(data && data.ok === true);
    } catch {
      return false;
    }
  };

  const probeLocal = async () => {
    if (localBase) return localBase;
    if (probeInFlight) return probeInFlight;
    probeInFlight = (async () => {
      for (const base of LOCAL_CANDIDATES) {
        if (await probeUrl(base, 1200)) {
          localBase = base;
          return base;
        }
      }
      return null;
    })().finally(() => {
      probeInFlight = null;
    });
    return probeInFlight;
  };

  // Warm the probe right after page load (never caches failure permanently).
  probeLocal().catch(() => {});

  // ---------------- teardown ----------------
  const teardownAudio = () => {
    try {
      workletNode && workletNode.disconnect();
    } catch {}
    try {
      sourceNode && sourceNode.disconnect();
    } catch {}
    try {
      mediaStream && mediaStream.getTracks().forEach((t) => t.stop());
    } catch {}
    try {
      audioCtx && audioCtx.close();
    } catch {}
    workletNode = sourceNode = mediaStream = audioCtx = null;
  };

  const resetCapture = () => {
    clearTimeout(stopTimer);
    stopTimer = null;
    teardownAudio();
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    finals = [];
    startupBuffer = [];
    pendingAudio = [];
    pcmBuffer = [];
    mode = "idle";
    listening = false;
    stopping = false;
    starting = false;
    setBtnState("idle");
  };

  const finishDeepgram = () => {
    const text = finals.join(" ").replace(/\s+/g, " ").trim();
    resetCapture();
    if (text) {
      insertIntoEditor(text);
      hideBadge();
    } else {
      showBadge("no speech detected", 2000);
    }
  };

  // ---------------- Deepgram key ----------------
  let cachedKey = null;
  const loadKey = async () => {
    if (cachedKey) return cachedKey;
    const res = await fetch("/pi-web-dictate-key.txt", { credentials: "same-origin" });
    if (!res.ok) throw new Error("dictate key missing (/pi-web-dictate-key.txt)");
    const key = (await res.text()).trim();
    if (!key) throw new Error("dictate key missing (/pi-web-dictate-key.txt)");
    cachedKey = key;
    return key;
  };

  // ---------------- mic capture ----------------
  const setupMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error("browser has no mic capture (AudioWorklet)");
    }

    // Create & resume AudioContext synchronously inside the tap/key gesture
    // so iOS Safari does not suspend audio capture across async awaits.
    let recCtx;
    try {
      recCtx = new AudioContext({ sampleRate: 16000 });
    } catch {
      recCtx = new AudioContext();
    }
    audioCtx = recCtx;
    if (recCtx.state === "suspended") {
      recCtx.resume().catch(() => {});
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    mediaStream = stream;
    if (recCtx.state === "suspended") {
      await recCtx.resume().catch(() => {});
    }

    // Downsample (box-car average) from native sampleRate (often 48 kHz on iOS)
    // to 16 kHz mono Int16 PCM chunks.
    const workletCode = `
      class PCMCapture extends AudioWorkletProcessor {
        constructor() {
          super();
          this.frac = 0;
          this.acc = 0;
          this.cnt = 0;
          this.buf = new Int16Array(2048);
          this.n = 0;
        }
        process(inputs) {
          const ch = inputs[0] && inputs[0][0];
          if (!ch || !ch.length) return true;
          const ratio = sampleRate / 16000;
          for (let i = 0; i < ch.length; i++) {
            this.acc += ch[i];
            this.cnt += 1;
            this.frac += 1;
            while (this.frac >= ratio) {
              this.frac -= ratio;
              const raw = this.cnt > 0 ? this.acc / this.cnt : ch[i];
              this.acc = 0;
              this.cnt = 0;
              const s = Math.max(-1, Math.min(1, raw));
              this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
              if (this.n === this.buf.length) {
                this.port.postMessage(this.buf.slice(0));
                this.n = 0;
              }
            }
          }
          return true;
        }
      }
      registerProcessor("pcm-capture", PCMCapture);
    `;
    const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: "application/javascript" }));
    try {
      await recCtx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }

    sourceNode = recCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(recCtx, "pcm-capture");
    workletNode.port.onmessage = (ev) => {
      const chunk = new Int16Array(ev.data);
      if (mode === "pending") {
        startupBuffer.push(chunk);
        if (startupBuffer.length > 150) startupBuffer.shift();
        return;
      }
      if (mode === "local") {
        pcmBuffer.push(chunk);
        if (pcmBuffer.length > MAX_PCM_CHUNKS) pcmBuffer.shift();
        return;
      }
      if (mode === "deepgram") {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(chunk.buffer);
        } else if (ws) {
          pendingAudio.push(chunk.buffer);
          if (pendingAudio.length > 150) pendingAudio.shift();
        }
      }
    };
    sourceNode.connect(workletNode);
    // Do NOT connect worklet to destination — would echo mic to speakers.
  };

  const openDeepgram = (key) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("ws open timeout"));
      }, 8000);
      const sock = new WebSocket(DG_WS, ["token", key]);
      ws = sock;
      sock.binaryType = "arraybuffer";

      sock.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "Results" && msg.is_final) {
            const t = msg.channel?.alternatives?.[0]?.transcript;
            if (t) finals.push(t);
          }
        } catch {}
      });
      sock.addEventListener("close", () => {
        if (stopping) finishDeepgram();
      });
      sock.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Deepgram WebSocket error"));
          return;
        }
        if (!stopping) {
          resetCapture();
          showBadge("Deepgram WebSocket error", 3000);
        }
      });
      sock.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const chunk of pendingAudio) {
          try {
            sock.send(chunk);
          } catch {}
        }
        pendingAudio = [];
        resolve(sock);
      });
    });

  const encodeWav = (chunks, sampleRate) => {
    let samples = 0;
    for (const c of chunks) samples += c.length;
    const buf = new ArrayBuffer(44 + samples * 2);
    const v = new DataView(buf);
    const w = (off, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
    };
    w(0, "RIFF");
    v.setUint32(4, 36 + samples * 2, true);
    w(8, "WAVE");
    w(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    w(36, "data");
    v.setUint32(40, samples * 2, true);
    let off = 44;
    for (const c of chunks) {
      for (let i = 0; i < c.length; i++) {
        v.setInt16(off, c[i], true);
        off += 2;
      }
    }
    return new Blob([buf], { type: "audio/wav" });
  };

  const finishLocal = async () => {
    const base = localBase;
    const chunks = pcmBuffer;
    pcmBuffer = [];
    teardownAudio();
    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (!total) {
      resetCapture();
      showBadge("no speech detected", 2000);
      return;
    }
    setBtnState("transcribing");
    showBadge("transcribing\u2026");
    let gotHttpResponse = false;
    try {
      const res = await fetchWithTimeout(
        `${base}/transcribe`,
        {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: encodeWav(chunks, 16000),
        },
        60000,
      );
      gotHttpResponse = true;
      if (!res.ok) throw new Error(`ASR HTTP ${res.status}`);
      const data = await res.json();
      const text = (data.text || "").replace(/\s+/g, " ").trim();
      resetCapture();
      if (text) {
        insertIntoEditor(text);
        hideBadge();
      } else {
        showBadge("no speech detected", 2000);
      }
    } catch (e) {
      if (!gotHttpResponse) localBase = null;
      resetCapture();
      showBadge(`ASR failed: ${e && e.message ? e.message : e}`, 3500);
    }
  };

  const startListening = async () => {
    starting = true;
    mode = "pending";
    startupBuffer = [];
    pcmBuffer = [];
    pendingAudio = [];
    finals = [];
    setBtnState("starting");
    showBadge("starting mic\u2026");
    try {
      // Start mic inside the user gesture in parallel with the server probe.
      const [, resolvedBase] = await Promise.all([setupMic(), probeLocal()]);
      if (resolvedBase) {
        mode = "local";
        pcmBuffer = startupBuffer;
        startupBuffer = [];
        listening = true;
        setBtnState("listening");
        const label = resolvedBase.startsWith(location.origin) ? "server" : "local";
        showBadge(`\u25CF listening (${label})\u2026`);
      } else {
        mode = "deepgram";
        const buffered = startupBuffer;
        startupBuffer = [];
        for (const chunk of buffered) pendingAudio.push(chunk.buffer);
        await loadKey().then(openDeepgram);
        listening = true;
        setBtnState("listening");
        showBadge("\u25CF listening (Deepgram)\u2026");
      }
    } finally {
      starting = false;
    }
  };

  const stopListening = () => {
    stopping = true;
    setBtnState("transcribing");
    showBadge("finalizing\u2026");
    if (mode === "local") {
      finishLocal();
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "CloseStream" }));
      } catch {}
      stopTimer = setTimeout(finishDeepgram, 3000);
    } else {
      finishDeepgram();
    }
  };

  const toggle = async () => {
    if (starting || stopping) return;
    if (listening) {
      stopListening();
      return;
    }
    try {
      await startListening();
    } catch (e) {
      console.warn("[pi-web-dictate]", e);
      resetCapture();
      showBadge(`dictate failed: ${e && e.message ? e.message : e}`, 3500);
    }
  };

  // ---------------- speak (server-side, unchanged) ----------------
  const sessionId = () => {
    const q = new URLSearchParams(location.search).get("session");
    if (q) return q;
    const m = location.pathname.match(/session[=/]([0-9A-Za-z-]+)/);
    return m ? m[1] : null;
  };

  const speakNow = async () => {
    if (speakBusy) return;
    const id = sessionId();
    if (!id) {
      console.warn("[pi-web-speak] no session id in the URL");
      return;
    }
    speakBusy = true;
    try {
      await fetch(`/api/agent/${encodeURIComponent(id)}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "prompt", message: "/speak now" }),
      });
    } catch (err) {
      console.warn("[pi-web-speak]", err);
    } finally {
      speakBusy = false;
    }
  };

  // ---------------- keys ----------------
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.repeat) return;
      const k = (e.key || "").toLowerCase();
      const isD = e.code === "KeyD" || k === "d";
      const altM =
        e.altKey && !e.metaKey && !e.ctrlKey && (e.code === "KeyM" || k === "m" || k === "\u00b5");
      const metaD = e.metaKey && e.altKey === false && !e.ctrlKey && !e.shiftKey && isD;
      const ctrlShiftD = (e.ctrlKey || e.metaKey) && e.shiftKey && isD;
      const altS =
        e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.code === "KeyS" || k === "s" || k === "\u00df");
      if (altS) {
        e.preventDefault();
        e.stopPropagation();
        speakNow();
        return;
      }
      if (!altM && !metaD && !ctrlShiftD) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    },
    true,
  );

  // ---------------- boot ----------------
  if (document.body) {
    mountButton();
  } else {
    document.addEventListener("DOMContentLoaded", mountButton, { once: true });
  }
})();
