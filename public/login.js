const form = document.getElementById("loginForm");
const msg = document.getElementById("msg");
const conn = document.getElementById("conn");
const where = document.getElementById("where");
const usernameEl = document.getElementById("username");
const passwordEl = document.getElementById("password");

function setMsg(text) {
  msg.textContent = text;
}

function setConn(text) {
  if (!conn) return;
  conn.textContent = text;
}

function setWhere(text) {
  if (!where) return;
  where.textContent = text;
}

async function validateConnection() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) throw new Error("offline");
    const data = await res.json().catch(() => ({}));
    const portText = data?.port ? `:${data.port}` : "";
    const userText = data?.user ? ` | usuário: ${data.user}` : "";
    setConn("Conexão com o sistema: OK");
    setWhere(`Conectado em: ${location.protocol}//${location.hostname}${portText}${location.pathname}${userText}`);
  } catch (e) {
    setConn("Conexão com o sistema: falhou (verifique o servidor).");
    setWhere(`Conectado em: ${location.origin}${location.pathname}`);
  }
}

async function login(username, password) {
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });

  if (!res.ok) {
    const t = await res.text();
    throw new Error(t || "Falha no login.");
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  setMsg("");

  const username = usernameEl.value.trim();
  const password = passwordEl.value.trim();

  try {
    await login(username, password);
    window.location.href = "/";
  } catch (err) {
    setMsg(err?.message || "Falha no login.");
  }
});

validateConnection();
