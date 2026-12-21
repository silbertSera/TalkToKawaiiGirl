const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const OWNER_PASSWORD = process.env.OWNER_PASSWORD;
const DATA_FILE = path.join(__dirname, "data.json");
const COOKIE_AGE = 30 * 24 * 60 * 60;
const MAX_QUEUE = 50;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_NAME_LENGTH = 40;
const sessions = new Map();
const loginAttempts = new Map();

if (!OWNER_PASSWORD || OWNER_PASSWORD.length < 12) {
  throw new Error("Set OWNER_PASSWORD to a password at least 12 characters long.");
}

function readState() {
  if (!fs.existsSync(DATA_FILE)) {
    return { visitors: [], activeId: null };
  }

  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  if (!parsed || !Array.isArray(parsed.visitors)) {
    throw new Error("data.json has an invalid format.");
  }
  return { visitors: parsed.visitors, activeId: parsed.activeId || null };
}

const state = readState();

function saveState() {
  const temporary = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temporary, DATA_FILE);
}

function sendJson(response, status, value, extraHeaders = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(JSON.stringify(value));
}

function cookieOptions(request, maxAge) {
  const secure = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https";
  return `HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function readCookies(request) {
  return Object.fromEntries(
    (request.headers.cookie || "")
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([key, value]) => key && value !== undefined)
      .map(([key, ...value]) => [key, decodeURIComponent(value.join("="))]),
  );
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function getVisitor(request) {
  const id = readCookies(request).visitor;
  return state.visitors.find((visitor) => visitor.id === id) || null;
}

function getActiveVisitor() {
  return state.visitors.find((visitor) => visitor.id === state.activeId) || null;
}

function getWaitingVisitors() {
  return state.visitors.filter((visitor) => visitor.status === "waiting");
}

function publicTicket(visitor) {
  const waiting = getWaitingVisitors();
  return {
    joined: Boolean(visitor),
    id: visitor?.id,
    name: visitor?.name,
    status: visitor?.status,
    position: visitor?.status === "waiting" ? waiting.findIndex((entry) => entry.id === visitor.id) + 1 : 0,
    messages: visitor?.status === "active" ? visitor.messages : [],
  };
}

function ownerTicket(visitor) {
  return {
    id: visitor.id,
    name: visitor.name,
    joinedAt: visitor.joinedAt,
    status: visitor.status,
    messages: visitor.messages,
  };
}

function ownerSession(request) {
  const sessionId = readCookies(request).owner;
  const expiresAt = sessions.get(sessionId);
  if (!expiresAt || expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return false;
  }
  return true;
}

function parseBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10_000) {
        reject(Object.assign(new Error("Request is too large."), { status: 413 }));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function loginIsLimited(ip) {
  const now = Date.now();
  const recentAttempts = (loginAttempts.get(ip) || []).filter((time) => now - time < 15 * 60_000);
  if (recentAttempts.length >= 5) {
    loginAttempts.set(ip, recentAttempts);
    return true;
  }
  recentAttempts.push(now);
  loginAttempts.set(ip, recentAttempts);
  return false;
}

function passwordMatches(candidate) {
  if (typeof candidate !== "string") return false;
  const expected = Buffer.from(OWNER_PASSWORD);
  const provided = Buffer.from(candidate);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

function ownerSummary() {
  return {
    queue: getWaitingVisitors().map(ownerTicket),
    active: getActiveVisitor() ? ownerTicket(getActiveVisitor()) : null,
  };
}

async function route(request, response) {
  const url = new URL(request.url, `http://${request.headers.host}`);
  const method = request.method;

  if (method === "GET" && url.pathname === "/api/status") {
    return sendJson(response, 200, publicTicket(getVisitor(request)));
  }

  if (method === "POST" && !requireSameOrigin(request)) {
    return sendJson(response, 403, { error: "Request origin was rejected." });
  }

  if (method === "POST" && url.pathname === "/api/join") {
    const body = await parseBody(request);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, MAX_NAME_LENGTH) : "";
    if (!name) return sendJson(response, 400, { error: "Add a name before joining the line." });

    const existing = getVisitor(request);
    if (existing && ["waiting", "active"].includes(existing.status)) {
      return sendJson(response, 200, publicTicket(existing));
    }

    if (getWaitingVisitors().length >= MAX_QUEUE) {
      return sendJson(response, 429, { error: "The line is full right now. Please try again later." });
    }

    const visitor = {
      id: crypto.randomUUID(),
      name,
      joinedAt: new Date().toISOString(),
      status: "waiting",
      messages: [],
    };
    state.visitors.push(visitor);
    saveState();
    return sendJson(response, 201, publicTicket(visitor), {
      "Set-Cookie": `visitor=${encodeURIComponent(visitor.id)}; ${cookieOptions(request, COOKIE_AGE)}`,
    });
  }

  if (method === "POST" && url.pathname === "/api/messages") {
    const visitor = getVisitor(request);
    if (!visitor || visitor.status !== "active" || state.activeId !== visitor.id) {
      return sendJson(response, 403, { error: "You can send a message when your chat is active." });
    }
    const body = await parseBody(request);
    if (visitor.status !== "active" || state.activeId !== visitor.id) {
      return sendJson(response, 403, { error: "This conversation has ended." });
    }
    const text = typeof body.text === "string" ? body.text.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
    if (!text) return sendJson(response, 400, { error: "Write a message first." });
    visitor.messages.push({ from: "visitor", text, sentAt: new Date().toISOString() });
    saveState();
    return sendJson(response, 201, { ok: true });
  }

  if (method === "POST" && url.pathname === "/api/owner/login") {
    if (loginIsLimited(request.socket.remoteAddress || "unknown")) {
      return sendJson(response, 429, { error: "Too many attempts. Please wait 15 minutes and try again." });
    }
    const body = await parseBody(request);
    if (!passwordMatches(body.password)) {
      return sendJson(response, 401, { error: "That password didn’t work." });
    }
    const sessionId = crypto.randomBytes(32).toString("base64url");
    sessions.set(sessionId, Date.now() + 8 * 60 * 60_000);
    return sendJson(response, 200, { ok: true }, {
      "Set-Cookie": `owner=${encodeURIComponent(sessionId)}; ${cookieOptions(request, 8 * 60 * 60)}`,
    });
  }

  if (url.pathname.startsWith("/api/owner/")) {
    if (!ownerSession(request)) return sendJson(response, 401, { error: "Sign in to manage conversations." });

    if (method === "GET" && url.pathname === "/api/owner/status") {
      return sendJson(response, 200, ownerSummary());
    }

    if (method === "POST" && url.pathname === "/api/owner/next") {
      if (state.activeId) return sendJson(response, 409, { error: "Finish the active chat before starting another." });
      const next = getWaitingVisitors()[0];
      if (!next) return sendJson(response, 409, { error: "No one is waiting right now." });
      next.status = "active";
      state.activeId = next.id;
      saveState();
      return sendJson(response, 200, ownerSummary());
    }

    if (method === "POST" && url.pathname === "/api/owner/messages") {
      const active = getActiveVisitor();
      if (!active) return sendJson(response, 409, { error: "Start a chat before replying." });
      const body = await parseBody(request);
      const text = typeof body.text === "string" ? body.text.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
      if (!text) return sendJson(response, 400, { error: "Write a message first." });
      active.messages.push({ from: "owner", text, sentAt: new Date().toISOString() });
      saveState();
      return sendJson(response, 201, { ok: true });
    }

    if (method === "POST" && url.pathname === "/api/owner/end") {
      const active = getActiveVisitor();
      if (!active) return sendJson(response, 409, { error: "There isn’t an active chat to end." });
      active.status = "ended";
      active.endedAt = new Date().toISOString();
      state.activeId = null;
      saveState();
      return sendJson(response, 200, ownerSummary());
    }

    if (method === "POST" && url.pathname === "/api/owner/logout") {
      const sessionId = readCookies(request).owner;
      sessions.delete(sessionId);
      return sendJson(response, 200, { ok: true }, {
        "Set-Cookie": `owner=; ${cookieOptions(request, 0)}`,
      });
    }
    return sendJson(response, 404, { error: "Not found." });
  }

  if (method === "GET") {
    const files = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/admin": ["index.html", "text/html; charset=utf-8"],
      "/styles.css": ["styles.css", "text/css; charset=utf-8"],
      "/app.js": ["app.js", "text/javascript; charset=utf-8"],
    };
    const file = files[url.pathname];
    if (file) {
      response.writeHead(200, {
        "Content-Type": file[1],
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
      });
      return response.end(fs.readFileSync(path.join(__dirname, "public", file[0])));
    }
  }

  return sendJson(response, 404, { error: "Not found." });
}

const server = http.createServer((request, response) => {
  route(request, response).catch((error) => {
    if (response.headersSent || response.destroyed) return;
    const status = error.status || 500;
    if (status === 500) console.error(error);
    sendJson(response, status, { error: status === 500 ? "Something went wrong. Please try again." : error.message });
  });
});

server.listen(PORT, () => {
  console.log(`Chat server ready on http://localhost:${PORT}`);
});
