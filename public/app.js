const $ = (selector) => document.querySelector(selector);
const ownerMode = window.location.pathname === "/admin";
const POLL_INTERVAL = 2500;
let pollTimer;
let lastMessageCount = -1;

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
    credentials: "same-origin",
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Something went wrong.");
  return result;
}

function showError(element, error) {
  element.textContent = error.message;
  element.classList.remove("hidden");
}

function hideError(element) {
  element.textContent = "";
  element.classList.add("hidden");
}

function addMessages(container, messages) {
  if (container.dataset.messageCount === String(messages.length)) return;
  container.replaceChildren();
  for (const message of messages) {
    const bubble = document.createElement("div");
    bubble.className = `bubble ${message.from === "visitor" ? "visitor" : "owner"}`;
    const meta = document.createElement("span");
    meta.className = "bubble-meta";
    meta.textContent = message.from === "visitor" ? "You" : "Me";
    const text = document.createElement("span");
    text.textContent = message.text;
    bubble.append(meta, text);
    container.append(bubble);
  }
  container.dataset.messageCount = String(messages.length);
  container.scrollTop = container.scrollHeight;
}

function friendlyTime(value) {
  const date = new Date(value);
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function showVisitorState(ticket) {
  $("#join-panel").classList.toggle("hidden", ticket.joined);
  $("#queue-panel").classList.toggle("hidden", !ticket.joined);
  if (!ticket.joined) {
    $("#visitor-heading").textContent = "Come say hello";
    return;
  }

  const state = $("#queue-state");
  const conversation = $("#conversation");
  const messageForm = $("#message-form");
  conversation.classList.toggle("hidden", ticket.status !== "active");
  messageForm.classList.toggle("hidden", ticket.status !== "active");

  if (ticket.status === "waiting") {
    state.classList.remove("hidden");
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">♡</div><h3>You’re in line, ${escapeText(ticket.name)}!</h3><p>You’re <strong>#${ticket.position}</strong> in line.<br>I’ll open our chat as soon as it’s your turn.</p>`;
    $("#visitor-heading").textContent = "Your place is saved";
    return;
  }

  if (ticket.status === "active") {
    state.classList.remove("hidden");
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">✿</div><h3>It’s your turn, ${escapeText(ticket.name)}!</h3><p>This chat is just between you and me.<br>Say hi whenever you’re ready.</p>`;
    $("#visitor-heading").textContent = "We’re chatting";
    addMessages(conversation, ticket.messages || []);
    return;
  }

  state.classList.remove("hidden");
  state.innerHTML = `<div class="queue-icon" aria-hidden="true">♡</div><h3>Thanks for stopping by!</h3><p>This conversation has ended. Thanks for being here.</p>`;
  $("#visitor-heading").textContent = "Chat complete";
}

function escapeText(value) {
  const span = document.createElement("span");
  span.textContent = value;
  return span.innerHTML;
}

async function refreshVisitor() {
  const ticket = await api("/api/status");
  showVisitorState(ticket);
}

function queueItem(person, index) {
  const item = document.createElement("li");
  item.className = "queue-person";
  const name = document.createElement("span");
  name.className = "queue-person-name";
  const number = document.createElement("span");
  number.className = "queue-number";
  number.textContent = String(index + 1);
  const label = document.createElement("span");
  label.textContent = person.name;
  name.append(number, label);
  const time = document.createElement("span");
  time.className = "queue-time";
  time.textContent = friendlyTime(person.joinedAt);
  item.append(name, time);
  return item;
}

async function refreshOwner() {
  const summary = await api("/api/owner/status");
  $("#login-card").classList.add("hidden");
  $("#owner-dashboard").classList.remove("hidden");
  $("#logout-button").classList.remove("hidden");

  const queue = $("#owner-queue");
  queue.replaceChildren(...summary.queue.map(queueItem));
  $("#queue-count").textContent = String(summary.queue.length);
  $("#queue-empty").classList.toggle("hidden", summary.queue.length > 0);
  $("#next-button").disabled = Boolean(summary.active) || summary.queue.length === 0;

  const active = summary.active;
  $("#active-empty").classList.toggle("hidden", Boolean(active));
  $("#active-chat").classList.toggle("hidden", !active);
  $("#active-badge").textContent = active ? "Live now" : "No active chat";
  if (active) {
    $("#active-name").textContent = active.name;
    const conversation = $("#owner-conversation");
    if (lastMessageCount !== active.messages.length) {
      addMessages(conversation, active.messages);
      lastMessageCount = active.messages.length;
    }
  } else {
    lastMessageCount = -1;
  }
}

function scheduleRefresh(refresh) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      await refresh();
    } catch (error) {
      if (ownerMode && error.message === "Sign in to manage conversations.") {
        $("#login-card").classList.remove("hidden");
        $("#owner-dashboard").classList.add("hidden");
        $("#logout-button").classList.add("hidden");
      } else {
        showError(ownerMode ? $("#owner-error") : $("#visitor-error"), error);
      }
    }
    scheduleRefresh(refresh);
  }, POLL_INTERVAL);
}

if (ownerMode) {
  $("#visitor-view").classList.add("hidden");
  $("#owner-view").classList.remove("hidden");
  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#login-error");
    hideError(error);
    const password = new FormData(event.currentTarget).get("password");
    try {
      await api("/api/owner/login", { method: "POST", body: JSON.stringify({ password }) });
      event.currentTarget.reset();
      await refreshOwner();
    } catch (cause) {
      showError(error, cause);
    }
  });

  $("#owner-message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#owner-message");
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
      await api("/api/owner/messages", { method: "POST", body: JSON.stringify({ text: input.value }) });
      input.value = "";
      await refreshOwner();
    } catch (error) {
      showError($("#owner-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#next-button").addEventListener("click", async () => {
    hideError($("#owner-error"));
    try {
      await api("/api/owner/next", { method: "POST", body: "{}" });
      await refreshOwner();
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#end-chat-button").addEventListener("click", async () => {
    hideError($("#owner-error"));
    try {
      await api("/api/owner/end", { method: "POST", body: "{}" });
      await refreshOwner();
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#logout-button").addEventListener("click", async () => {
    try {
      await api("/api/owner/logout", { method: "POST", body: "{}" });
      $("#owner-dashboard").classList.add("hidden");
      $("#login-card").classList.remove("hidden");
      $("#logout-button").classList.add("hidden");
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  refreshOwner().catch((error) => {
    if (error.message !== "Sign in to manage conversations.") showError($("#owner-error"), error);
  }).finally(() => scheduleRefresh(refreshOwner));
} else {
  $("#join-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    hideError($("#visitor-error"));
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    const name = new FormData(event.currentTarget).get("name");
    try {
      await api("/api/join", { method: "POST", body: JSON.stringify({ name }) });
      await refreshVisitor();
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#visitor-message");
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
      await api("/api/messages", { method: "POST", body: JSON.stringify({ text: input.value }) });
      input.value = "";
      await refreshVisitor();
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  refreshVisitor().catch((error) => showError($("#visitor-error"), error)).finally(() => scheduleRefresh(refreshVisitor));
}
