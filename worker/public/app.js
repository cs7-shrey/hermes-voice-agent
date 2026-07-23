/* HELM — browser side of the voice link.
 *
 * Flow: mint ephemeral key via /api/rt-token -> WebRTC to OpenAI Realtime ->
 * data-channel events drive the transcript; function calls are executed
 * against /api/hermes/* and results fed back. Finished Hermes jobs are
 * announced proactively by injecting a system update + response.create.
 */

const $ = (id) => document.getElementById(id);
const micBtn = $("mic"), micLabel = $("mic-label"), feed = $("feed"),
      tasksEl = $("tasks"), linkStatus = $("link-status"), linkText = $("link-text");

let pc = null, dc = null, micStream = null, audioCtx = null, levelRAF = null;
let live = false;
const pendingJobs = new Map(); // job_id -> {el, message}
const partials = new Map();    // item_id -> transcript entry element

function setStatus(cls, text) {
  linkStatus.className = cls;
  linkText.textContent = text;
}

function addEntry(who, cls, text) {
  const empty = feed.querySelector(".empty");
  if (empty) empty.remove();
  const el = document.createElement("div");
  el.className = `entry ${cls}`;
  el.innerHTML = `<div class="who">${who}</div><div class="body"></div>`;
  el.querySelector(".body").textContent = text;
  feed.appendChild(el);
  feed.scrollTop = feed.scrollHeight;
  return el;
}

function addTask(jobId, message) {
  const el = document.createElement("div");
  el.className = "task";
  el.innerHTML = `<span class="dot"></span><span class="txt"></span>`;
  el.querySelector(".txt").textContent = `RUNNING · ${message.slice(0, 42)}${message.length > 42 ? "…" : ""}`;
  tasksEl.appendChild(el);
  pendingJobs.set(jobId, { el, message });
}

function finishTask(jobId, ok) {
  const job = pendingJobs.get(jobId);
  if (!job) return;
  job.el.classList.add(ok ? "done" : "error");
  job.el.querySelector(".txt").textContent =
    `${ok ? "DONE" : "FAILED"} · ${job.message.slice(0, 42)}`;
  pendingJobs.delete(jobId);
  setTimeout(() => job.el.remove(), 12000);
}

/* ---------------- tools ---------------- */

async function executeTool(name, args) {
  try {
    if (name === "hermes_send") {
      const r = await fetch("/api/hermes/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: args.message, new_session: !!args.new_session }),
      });
      const data = await r.json();
      if (data.job_id) {
        addEntry("you → hermes", "hermes", args.message);
        addTask(data.job_id, args.message);
      }
      return data;
    }
    if (name === "hermes_check") {
      const id = args.job_id || "latest";
      const r = await fetch(`/api/hermes/job/${id}`);
      return await r.json();
    }
    return { error: `unknown tool ${name}` };
  } catch (e) {
    return { error: String(e) };
  }
}

function sendEvent(obj) {
  if (dc && dc.readyState === "open") dc.send(JSON.stringify(obj));
}

async function handleFunctionCall(item) {
  let args = {};
  try { args = JSON.parse(item.arguments || "{}"); } catch {}
  const result = await executeTool(item.name, args);
  sendEvent({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: item.call_id, output: JSON.stringify(result) },
  });
  sendEvent({ type: "response.create" });
}

/* ------------- job watcher: announce finished Hermes jobs ------------- */

setInterval(async () => {
  for (const [jobId, job] of pendingJobs) {
    try {
      const r = await fetch(`/api/hermes/job/${jobId}`);
      const data = await r.json();
      if (data.status === "running") continue;
      const ok = data.status === "done";
      finishTask(jobId, ok);
      const report = ok ? data.reply : `FAILED: ${data.error || "unknown error"}`;
      addEntry("hermes", "hermes", report);
      if (live) {
        sendEvent({
          type: "conversation.item.create",
          item: {
            type: "message", role: "user",
            content: [{
              type: "input_text",
              text: `[SYSTEM UPDATE — not spoken by the user] Hermes job ${jobId} finished (${data.status}). Result:\n${report}\n\nAnnounce this result to the user naturally and briefly.`,
            }],
          },
        });
        sendEvent({ type: "response.create" });
      }
    } catch { /* poll again next tick */ }
  }
}, 5000);

/* ---------------- realtime events ---------------- */

function onDataChannelMessage(e) {
  let ev;
  try { ev = JSON.parse(e.data); } catch { return; }

  switch (ev.type) {
    case "session.created":
      setStatus("live", "LIVE");
      break;

    // user speech transcript
    case "conversation.item.input_audio_transcription.completed":
      if (ev.transcript && ev.transcript.trim()) addEntry("you", "you", ev.transcript.trim());
      break;

    // assistant speech transcript (streamed)
    case "response.output_audio_transcript.delta": {
      let el = partials.get(ev.item_id);
      if (!el) { el = addEntry("helm", "helm", ""); partials.set(ev.item_id, el); }
      el.querySelector(".body").textContent += ev.delta;
      feed.scrollTop = feed.scrollHeight;
      break;
    }
    case "response.output_audio_transcript.done":
      partials.delete(ev.item_id);
      break;

    case "response.done": {
      const items = ev.response?.output || [];
      for (const item of items) if (item.type === "function_call") handleFunctionCall(item);
      break;
    }

    case "error":
      console.error("realtime error", ev);
      addEntry("sys", "sys", `link error: ${ev.error?.message || "unknown"}`);
      break;
  }
}

/* ---------------- mic level ring ---------------- */

function watchLevel(stream) {
  audioCtx = new AudioContext();
  const src = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  src.connect(analyser);
  const buf = new Uint8Array(analyser.frequencyBinCount);
  const tick = () => {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) { const d = (v - 128) / 128; sum += d * d; }
    micBtn.style.setProperty("--level", Math.min(1, Math.sqrt(sum / buf.length) * 4).toFixed(3));
    levelRAF = requestAnimationFrame(tick);
  };
  tick();
}

/* ---------------- connect / disconnect ---------------- */

async function connect() {
  setStatus("connecting", "CONNECTING");
  micBtn.className = "connecting";
  micLabel.textContent = "…";
  try {
    const tokenResp = await fetch("/api/rt-token", { method: "POST" });
    const tokenData = await tokenResp.json();
    if (!tokenData.value) throw new Error(tokenData.error || "no token");

    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    watchLevel(micStream);

    pc = new RTCPeerConnection();
    pc.addTrack(micStream.getTracks()[0], micStream);
    pc.ontrack = (e) => { $("remote-audio").srcObject = e.streams[0]; };

    dc = pc.createDataChannel("oai-events");
    dc.onmessage = onDataChannelMessage;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const sdpResp = await fetch(
      `https://api.openai.com/v1/realtime/calls?model=${tokenData.model}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenData.value}`, "Content-Type": "application/sdp" },
        body: offer.sdp,
      }
    );
    if (!sdpResp.ok) throw new Error(`SDP exchange failed: ${sdpResp.status}`);
    await pc.setRemoteDescription({ type: "answer", sdp: await sdpResp.text() });

    live = true;
    micBtn.className = "live";
    micLabel.textContent = "END";
    addEntry("sys", "sys", "voice link established — speak freely");
  } catch (err) {
    console.error(err);
    setStatus("error", "ERROR");
    micBtn.className = "";
    micLabel.textContent = "TALK";
    addEntry("sys", "sys", `failed to open link: ${err.message}`);
    cleanup();
  }
}

function cleanup() {
  if (levelRAF) cancelAnimationFrame(levelRAF);
  if (audioCtx) audioCtx.close().catch(() => {});
  if (micStream) micStream.getTracks().forEach((t) => t.stop());
  if (dc) dc.close();
  if (pc) pc.close();
  pc = dc = micStream = audioCtx = levelRAF = null;
  micBtn.style.setProperty("--level", 0);
}

function disconnect() {
  live = false;
  cleanup();
  micBtn.className = "";
  micLabel.textContent = "TALK";
  setStatus("", "OFFLINE");
  addEntry("sys", "sys", "voice link closed");
}

micBtn.addEventListener("click", () => (live ? disconnect() : connect()));
