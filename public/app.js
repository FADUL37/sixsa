const els = {
  btnLogout: document.getElementById("btnLogout"),
  btnCleanup: document.getElementById("btnCleanup"),
  cleanupStatus: document.getElementById("cleanupStatus"),
  cleanupMsg: document.getElementById("cleanupMsg"),
  btnConn: document.getElementById("btnConn"),
  btnSpeed: document.getElementById("btnSpeed"),
  latency: document.getElementById("latency"),
  download: document.getElementById("download"),
  upload: document.getElementById("upload"),
  connStatus: document.getElementById("connStatus"),
  audioDevice: document.getElementById("audioDevice"),
  btnAudioPerm: document.getElementById("btnAudioPerm"),
  btnRecord: document.getElementById("btnRecord"),
  btnStop: document.getElementById("btnStop"),
  btnPlay: document.getElementById("btnPlay"),
  audioStatus: document.getElementById("audioStatus"),
  audioPlayer: document.getElementById("audioPlayer"),
};

async function ensureAuth() {
  const res = await fetch("/api/me", { cache: "no-store" });
  if (res.status === 401) {
    window.location.href = "/login.html";
    throw new Error("not-authenticated");
  }
}

function formatMbps(mbps) {
  if (!Number.isFinite(mbps)) return "—";
  return `${mbps.toFixed(1)} Mbps`;
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return "—";
  return `${Math.round(ms)} ms`;
}

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[mid - 1] + sorted[mid]) / 2;
  return sorted[mid];
}

async function timedFetch(url, init) {
  const t0 = performance.now();
  const res = await fetch(url, { cache: "no-store", ...init });
  const buf = await res.arrayBuffer();
  const t1 = performance.now();
  return { ms: t1 - t0, bytes: buf.byteLength };
}

async function measureLatency() {
  const samples = [];
  for (let i = 0; i < 5; i += 1) {
    const url = `https://speed.cloudflare.com/__down?bytes=25000&cachebust=${Math.random()}`;
    const { ms } = await timedFetch(url);
    samples.push(ms);
    await new Promise((r) => setTimeout(r, 120));
  }
  return median(samples);
}

async function measureDownload() {
  const url = `https://speed.cloudflare.com/__down?bytes=25000000&cachebust=${Math.random()}`;
  const { ms, bytes } = await timedFetch(url);
  const seconds = ms / 1000;
  const mbps = (bytes * 8) / seconds / 1_000_000;
  return mbps;
}

async function measureUploadInternet() {
  const sizeBytes = 8_000_000;
  const payload = crypto.getRandomValues(new Uint8Array(sizeBytes));
  const t0 = performance.now();
  const res = await fetch("https://speed.cloudflare.com/__up", {
    method: "POST",
    mode: "cors",
    cache: "no-store",
    body: payload,
  });
  await res.text().catch(() => "");
  const t1 = performance.now();
  const seconds = (t1 - t0) / 1000;
  const mbps = (sizeBytes * 8) / seconds / 1_000_000;
  return mbps;
}

async function measureUploadLocal() {
  const sizeBytes = 12_000_000;
  const payload = crypto.getRandomValues(new Uint8Array(sizeBytes));
  const t0 = performance.now();
  const res = await fetch("/api/upload-test", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    cache: "no-store",
    body: payload,
  });
  await res.text().catch(() => "");
  const t1 = performance.now();
  const seconds = (t1 - t0) / 1000;
  const mbps = (sizeBytes * 8) / seconds / 1_000_000;
  return mbps;
}

function setConnStatus(text) {
  if (!els.connStatus) return;
  els.connStatus.textContent = text || "—";
}

async function validateConnection() {
  if (els.btnConn) els.btnConn.disabled = true;
  try {
    setConnStatus("Validando...");
    const localRes = await fetch("/api/health", { cache: "no-store" });
    const localOk = localRes.ok;
    const health = await localRes.json().catch(() => ({}));

    let internetOk = false;
    try {
      await timedFetch(`https://speed.cloudflare.com/__down?bytes=10000&cachebust=${Math.random()}`);
      internetOk = true;
    } catch (e) {
      internetOk = false;
    }

    const parts = [];
    parts.push(`Sistema: ${localOk ? "OK" : "falhou"}`);
    parts.push(`Internet: ${internetOk ? "OK" : "falhou"}`);
    setConnStatus(parts.join(" | "));

    if (els.btnCleanup) {
      if (health && health.cleanupEnabled === false) {
        els.btnCleanup.disabled = true;
        if (els.cleanupMsg) els.cleanupMsg.textContent = "Limpeza indisponível neste servidor.";
      } else {
        els.btnCleanup.disabled = false;
        if (els.cleanupMsg) els.cleanupMsg.textContent = "";
      }
    }
  } finally {
    if (els.btnConn) els.btnConn.disabled = false;
  }
}

async function runSpeedTest() {
  if (!els.btnSpeed) return;
  els.btnSpeed.disabled = true;
  els.latency.textContent = "—";
  els.download.textContent = "—";
  els.upload.textContent = "—";

  try {
    setConnStatus("Testando...");
    const lat = await measureLatency();
    els.latency.textContent = formatMs(lat);

    const down = await measureDownload();
    els.download.textContent = formatMbps(down);

    try {
      const up = await measureUploadInternet();
      els.upload.textContent = formatMbps(up);
    } catch (e) {
      try {
        setConnStatus("Upload internet bloqueado. Medindo upload local...");
        const upLocal = await measureUploadLocal();
        els.upload.textContent = `${formatMbps(upLocal)} (local)`;
      } catch (e2) {
        els.upload.textContent = "Indisponível";
      }
    }

    setConnStatus("Concluído.");
  } catch (e) {
    setConnStatus("Falha no teste.");
  } finally {
    els.btnSpeed.disabled = false;
  }
}

async function logout() {
  try {
    await fetch("/api/logout", { method: "POST" });
  } finally {
    window.location.href = "/login.html";
  }
}

let statusPoll = null;

function renderCleanupStatus(data) {
  if (data.running) {
    els.cleanupStatus.textContent = `Executando (iniciou: ${data.current?.startedAt || "—"})`;
    if (els.cleanupMsg) els.cleanupMsg.textContent = "";
  } else if (data.last) {
    els.cleanupStatus.textContent = `Finalizado (exitCode=${data.last.exitCode}, fim: ${data.last.endedAt})`;
    if (els.cleanupMsg) {
      const msg = data.last.exitCode === 0 ? "Concluído." : "Finalizado com aviso/erro.";
      els.cleanupMsg.textContent = msg;
    }
  } else {
    els.cleanupStatus.textContent = "—";
    if (els.cleanupMsg) els.cleanupMsg.textContent = "";
  }
}

async function fetchCleanupStatus() {
  const res = await fetch("/api/cleanup/status", { cache: "no-store" });
  const data = await res.json();
  renderCleanupStatus(data);
  if (!data.running && statusPoll) {
    clearInterval(statusPoll);
    statusPoll = null;
  }
}

async function startCleanup() {
  if (els.cleanupMsg) els.cleanupMsg.textContent = "";
  els.btnCleanup.disabled = true;
  try {
    const res = await fetch("/api/cleanup/start", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ mode: "hard" }),
    });

    if (!res.ok) {
      const text = await res.text();
      els.cleanupStatus.textContent = `Erro: ${text}`;
      return;
    }

    const data = await res.json();
    els.cleanupStatus.textContent = `Iniciado: ${data.startedAt}`;

    await fetchCleanupStatus();
    if (!statusPoll) statusPoll = setInterval(fetchCleanupStatus, 2000);
  } finally {
    els.btnCleanup.disabled = false;
  }
}

els.btnCleanup.addEventListener("click", startCleanup);
if (els.btnConn) els.btnConn.addEventListener("click", validateConnection);
if (els.btnSpeed) els.btnSpeed.addEventListener("click", runSpeedTest);
if (els.btnLogout) els.btnLogout.addEventListener("click", logout);

let micStream = null;
let recorder = null;
let recordedBlob = null;

function setAudioStatus(text) {
  els.audioStatus.textContent = text || "—";
}

function setAudioButtons() {
  const isRecording = Boolean(recorder && recorder.state === "recording");
  els.btnStop.disabled = !isRecording;
  els.btnRecord.disabled = isRecording || !micStream;
  els.btnPlay.disabled = !recordedBlob;
}

async function populateAudioDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs = devices.filter((d) => d.kind === "audioinput");
  els.audioDevice.innerHTML = "";
  for (const d of inputs) {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || "Microfone";
    els.audioDevice.appendChild(opt);
  }
}

async function requestMic() {
  try {
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }

    const deviceId = els.audioDevice.value;
    const constraints = deviceId ? { audio: { deviceId: { exact: deviceId } } } : { audio: true };
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
    await populateAudioDevices();
    setAudioStatus("Microfone pronto.");
  } catch (e) {
    setAudioStatus("Permissão negada ou microfone indisponível.");
  } finally {
    setAudioButtons();
  }
}

async function startRecording() {
  if (!micStream) await requestMic();
  if (!micStream) return;

  recordedBlob = null;
  els.audioPlayer.src = "";

  const chunks = [];
  recorder = new MediaRecorder(micStream);
  recorder.addEventListener("dataavailable", (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  });
  recorder.addEventListener("stop", () => {
    recordedBlob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    const url = URL.createObjectURL(recordedBlob);
    els.audioPlayer.src = url;
    setAudioStatus("Gravação pronta para reproduzir.");
    setAudioButtons();
  });

  recorder.start();
  setAudioStatus("Gravando...");
  setAudioButtons();
}

function stopRecording() {
  if (!recorder) return;
  if (recorder.state === "recording") recorder.stop();
  setAudioButtons();
}

function playRecording() {
  if (!recordedBlob) return;
  els.audioPlayer.play().catch(() => {});
}

els.btnAudioPerm.addEventListener("click", requestMic);
els.btnRecord.addEventListener("click", startRecording);
els.btnStop.addEventListener("click", stopRecording);
els.btnPlay.addEventListener("click", playRecording);

ensureAuth()
  .then(async () => {
    await validateConnection().catch(() => {});
    if (navigator.mediaDevices?.enumerateDevices) {
      await populateAudioDevices().catch(() => {});
    }
    setAudioStatus("Clique em “Permitir microfone”.");
    setAudioButtons();
    await fetchCleanupStatus();
  })
  .catch(() => {});
