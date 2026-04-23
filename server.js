const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const net = require("net");

const HOST = process.env.HOST || "127.0.0.1";
const PORT_ENV = process.env.PORT;
const BASE_PORT = PORT_ENV ? Number(PORT_ENV) : 5173;
const FIXED_PORT = Boolean(PORT_ENV);
const PUBLIC_DIR = path.join(__dirname, "public");
const CLEANUP_SCRIPT = path.join(__dirname, "scripts", "cleanup.ps1");

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error("Defina a variável de ambiente ADMIN_PASSWORD antes de iniciar o servidor.");
  process.exit(1);
}

const ALLOW_REMOTE =
  (process.env.ALLOW_REMOTE || "").toLowerCase() === "true" || process.env.ALLOW_REMOTE === "1";

const CLEANUP_SUPPORTED_PLATFORM = process.platform === "win32";
const CLEANUP_ENABLED =
  CLEANUP_SUPPORTED_PLATFORM && (process.env.ENABLE_CLEANUP || "").toLowerCase() !== "false" && process.env.ENABLE_CLEANUP !== "0";

const SERVER_CLEANUP_ENABLED =
  !CLEANUP_SUPPORTED_PLATFORM &&
  (process.env.ENABLE_SERVER_CLEANUP || "").toLowerCase() !== "false" &&
  process.env.ENABLE_SERVER_CLEANUP !== "0";

const SUPPORT_CLEANUP_ENABLED = CLEANUP_ENABLED || SERVER_CLEANUP_ENABLED;

const MONITOR_URL = process.env.MONITOR_URL || "https://web.alerquim.com";
const MONITOR_NAME = process.env.MONITOR_NAME || "Alerquim";
const MONITOR_INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS) || 5000;
const MONITOR_TIMEOUT_MS = Number(process.env.MONITOR_TIMEOUT_MS) || 5000;
const MONITOR_LOG_LIMIT = 200;

const SESSION_COOKIE = "sc_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const passwordSalt = crypto.randomBytes(16);
const passwordKey = crypto.pbkdf2Sync(ADMIN_PASSWORD, passwordSalt, 120_000, 32, "sha256");

const sessions = new Map();

let listenPort = null;
let lastCleanupRun = null;
let currentCleanup = null;

let monitorState = {
  name: MONITOR_NAME,
  url: MONITOR_URL,
  ok: null,
  status: null,
  latencyMs: null,
  checkedAt: null,
  error: null,
};
const monitorLogs = [];
const monitorClients = new Set();

function isLocalRequest(req) {
  const addr = req.socket.remoteAddress;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function sendRedirect(res, statusCode, location) {
  res.writeHead(statusCode, { location, "cache-control": "no-store" });
  res.end();
}

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendSseHeaders(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  res.write("\n");
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcastMonitor(data) {
  for (const client of monitorClients) {
    try {
      sseSend(client, "monitor", data);
    } catch (e) {}
  }
}

async function checkHttp(url) {
  const controller = new AbortController();
  const t0 = Date.now();
  const timeout = setTimeout(() => controller.abort(), MONITOR_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
    });
    const t1 = Date.now();
    return { ok: res.ok, status: res.status, latencyMs: t1 - t0, error: null };
  } catch (e) {
    const t1 = Date.now();
    const msg = e && typeof e.message === "string" ? e.message : "Falha ao conectar.";
    return { ok: false, status: null, latencyMs: t1 - t0, error: msg };
  } finally {
    clearTimeout(timeout);
  }
}

function tcpPing(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const t0 = Date.now();
    let done = false;

    const finish = (ok, err) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch (e) {}
      const t1 = Date.now();
      resolve({ ok, latencyMs: t1 - t0, error: err || null });
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, null));
    socket.once("timeout", () => finish(false, "timeout"));
    socket.once("error", () => finish(false, "error"));
    socket.connect(port, host);
  });
}

async function runMonitorTick() {
  const result = await checkHttp(MONITOR_URL);
  monitorState = {
    ...monitorState,
    ok: Boolean(result.ok),
    status: result.status,
    latencyMs: result.latencyMs,
    checkedAt: new Date().toISOString(),
    error: result.error,
  };

  monitorLogs.push({
    ts: monitorState.checkedAt,
    ok: monitorState.ok,
    status: monitorState.status,
    latencyMs: monitorState.latencyMs,
    error: monitorState.error,
  });
  while (monitorLogs.length > MONITOR_LOG_LIMIT) monitorLogs.shift();

  broadcastMonitor({ state: monitorState, log: monitorLogs[monitorLogs.length - 1] });
}

setInterval(() => {
  runMonitorTick().catch(() => {});
}, MONITOR_INTERVAL_MS);
runMonitorTick().catch(() => {});

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function createSession(username) {
  const id = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  sessions.set(id, { username, expiresAt: now + SESSION_TTL_MS });
  return id;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const id = cookies[SESSION_COOKIE];
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(id);
    return null;
  }
  return { id, ...s };
}

function clearSessionCookie(res) {
  res.setHeader(
    "set-cookie",
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
  );
}

function setSessionCookie(res, id) {
  res.setHeader(
    "set-cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Strict`
  );
}

function isPublicPath(pathname) {
  return (
    pathname === "/login.html" ||
    pathname === "/login.js" ||
    pathname === "/style.css" ||
    pathname === "/favicon.ico"
  );
}

function safeJoin(baseDir, urlPath) {
  const decoded = decodeURIComponent(urlPath);
  const normalized = path.normalize(decoded).replace(/^([/\\])+/, "");
  const fullPath = path.join(baseDir, normalized);
  if (!fullPath.startsWith(baseDir)) return null;
  return fullPath;
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js") return "text/javascript; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) return resolve({});
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function startCleanup() {
  if (!SUPPORT_CLEANUP_ENABLED) {
    return {
      ok: false,
      status: 400,
      error: CLEANUP_SUPPORTED_PLATFORM
        ? "Limpeza desabilitada neste servidor."
        : "Limpeza desabilitada neste servidor.",
    };
  }

  if (!CLEANUP_ENABLED && SERVER_CLEANUP_ENABLED) {
    const startedAt = new Date().toISOString();
    const tmpDir = os.tmpdir();

    let deletedFiles = 0;
    let freedBytes = 0;
    try {
      const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const name = ent.name;
        const isTarget =
          name.startsWith("speed-clean-") && (name.endsWith(".log") || name.endsWith(".log.exit"));
        if (!isTarget) continue;
        const fullPath = path.join(tmpDir, name);
        try {
          const st = fs.statSync(fullPath);
          fs.unlinkSync(fullPath);
          deletedFiles += 1;
          freedBytes += st.size || 0;
        } catch (e) {}
        if (deletedFiles >= 200) break;
      }
    } catch (e) {}

    const endedAt = new Date().toISOString();
    lastCleanupRun = {
      startedAt,
      endedAt,
      exitCode: 0,
      output: `Limpeza do servidor concluída. Arquivos removidos: ${deletedFiles}.`,
      deletedFiles,
      freedBytes,
    };
    return { ok: true, status: 200, startedAt };
  }

  if (currentCleanup) {
    return { ok: false, status: 409, error: "Já existe uma limpeza em execução." };
  }

  const startedAt = new Date().toISOString();
  const output = [];
  const logPath = path.join(os.tmpdir(), `speed-clean-${crypto.randomBytes(8).toString("hex")}.log`);

  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    CLEANUP_SCRIPT,
    "-Mode",
    "hard",
    "-NoRestart",
    "-LogPath",
    logPath,
  ];

  const child = spawn("powershell.exe", args, { windowsHide: true });
  currentCleanup = { child, startedAt };

  child.stdout.on("data", (buf) => output.push(buf.toString("utf8")));
  child.stderr.on("data", (buf) => output.push(buf.toString("utf8")));

  child.on("close", (code) => {
    const endedAt = new Date().toISOString();
    lastCleanupRun = {
      startedAt,
      endedAt,
      exitCode: code,
      output: output.join(""),
      logPath,
    };
    currentCleanup = null;
  });

  return { ok: true, status: 202, startedAt };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    if (!ALLOW_REMOTE && !isLocalRequest(req)) {
      return sendText(res, 403, "Acesso negado.");
    }

    if (url.pathname === "/api/health" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        port: listenPort,
        user: ADMIN_USER,
        allowRemote: ALLOW_REMOTE,
        cleanupEnabled: SUPPORT_CLEANUP_ENABLED,
        platform: process.platform,
      });
    }

    if (url.pathname === "/api/monitor/state" && req.method === "GET") {
      return sendJson(res, 200, { state: monitorState, logs: monitorLogs });
    }

    if (url.pathname === "/api/monitor/stream" && req.method === "GET") {
      sendSseHeaders(res);
      monitorClients.add(res);

      sseSend(res, "monitor", { state: monitorState, log: monitorLogs[monitorLogs.length - 1] || null });

      const keepAlive = setInterval(() => {
        try {
          res.write(": keep-alive\n\n");
        } catch (e) {}
      }, 25000);

      req.on("close", () => {
        clearInterval(keepAlive);
        monitorClients.delete(res);
      });
      return;
    }

    if (url.pathname === "/api/ping/google" && req.method === "GET") {
      const g1 = await tcpPing("8.8.8.8", 53, 1500);
      const g2 = await tcpPing("1.1.1.1", 53, 1500);
      return sendJson(res, 200, { googleDns: g1, cloudflareDns: g2, ts: new Date().toISOString() });
    }

    if (url.pathname === "/api/login" && req.method === "POST") {
      const body = await readJsonBody(req).catch(() => null);
      const username = (body?.username || "").toString().trim();
      const password = (body?.password || "").toString().trim();

      if (username !== ADMIN_USER) return sendText(res, 401, "Credenciais inválidas.");

      const candidateKey = crypto.pbkdf2Sync(password, passwordSalt, 120_000, 32, "sha256");
      const ok = crypto.timingSafeEqual(candidateKey, passwordKey);
      if (!ok) return sendText(res, 401, "Credenciais inválidas.");

      const sessionId = createSession(username);
      setSessionCookie(res, sessionId);
      return sendJson(res, 200, { ok: true, username });
    }

    if (url.pathname === "/api/logout" && req.method === "POST") {
      const s = getSession(req);
      if (s) sessions.delete(s.id);
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/me" && req.method === "GET") {
      const s = getSession(req);
      if (!s) return sendText(res, 401, "Não autenticado.");
      return sendJson(res, 200, { username: s.username });
    }

    const session = getSession(req);
    if (!session) {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return sendRedirect(res, 302, "/login.html");
      }
      if (url.pathname.startsWith("/api/")) {
        return sendText(res, 401, "Não autenticado.");
      }
      if (!isPublicPath(url.pathname)) {
        return sendRedirect(res, 302, "/login.html");
      }
    }

    if (url.pathname === "/download/cleanup.ps1" && req.method === "GET") {
      const filePath = path.join(__dirname, "scripts", "cleanup.ps1");
      return fs.readFile(filePath, (err, data) => {
        if (err) return sendText(res, 404, "Não encontrado.");
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'attachment; filename="cleanup.ps1"',
          "cache-control": "no-store",
        });
        res.end(data);
      });
    }

    if (url.pathname === "/api/upload-test" && req.method === "POST") {
      let bytes = 0;
      let ended = false;

      req.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 60_000_000) {
          ended = true;
          req.destroy();
        }
      });

      req.on("end", () => {
        if (ended) return;
        return sendJson(res, 200, { ok: true, bytes });
      });

      req.on("error", () => {
        if (ended) return;
        return sendText(res, 400, "Falha no upload.");
      });

      return;
    }

    if (url.pathname === "/api/cleanup/status" && req.method === "GET") {
      return sendJson(res, 200, {
        running: Boolean(currentCleanup),
        current: currentCleanup ? { startedAt: currentCleanup.startedAt } : null,
        last: lastCleanupRun,
      });
    }

    if (url.pathname === "/api/cleanup/start" && req.method === "POST") {
      await readJsonBody(req).catch(() => ({}));
      const result = startCleanup();
      if (!result.ok) return sendJson(res, result.status, { error: result.error });
      return sendJson(res, result.status, { startedAt: result.startedAt });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendText(res, 405, "Método não permitido.");
    }

    const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = safeJoin(PUBLIC_DIR, pathname);
    if (!filePath) return sendText(res, 400, "Requisição inválida.");

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) return sendText(res, 404, "Não encontrado.");

      res.writeHead(200, {
        "content-type": getContentType(filePath),
        "cache-control": filePath.endsWith(".html") ? "no-store" : "public, max-age=3600",
      });

      if (req.method === "HEAD") return res.end();
      fs.createReadStream(filePath).pipe(res);
    });
  } catch (e) {
    return sendText(res, 500, "Erro interno.");
  }
});

function listenWithFallback(startPort, maxAttempts) {
  let port = startPort;
  let attemptsLeft = maxAttempts;

  const tryListen = () => {
    server.listen(port, HOST, () => {
      listenPort = port;
      console.log(`Web: http://${HOST}:${port}/`);
      console.log(`Login: usuário "${ADMIN_USER}"`);
    });
  };

  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE" && attemptsLeft > 0) {
      attemptsLeft -= 1;
      port += 1;
      return tryListen();
    }
    if (err && err.code === "EADDRINUSE" && FIXED_PORT) {
      console.error(`Porta ${startPort} em uso. Feche o processo nessa porta ou escolha outra PORT.`);
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });

  tryListen();
}

listenWithFallback(BASE_PORT, FIXED_PORT ? 0 : 10);

