import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInAnonymously,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getDatabase,
  onValue,
  push,
  ref,
  serverTimestamp,
  set,
  update,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-database.js";
import { firebaseConfig, OWNER_UID } from "/firebase-config.js";

const $ = (selector) => document.querySelector(selector);
const ownerMode = window.location.pathname === "/admin";
const configured = ["apiKey", "appId", "databaseURL", "projectId"].every((key) => {
  const value = firebaseConfig[key];
  return typeof value === "string" && value.length > 0 && !value.startsWith("REPLACE_");
});
let auth;
let db;
let visitorUnsubscribers = [];
let ownerUnsubscribers = [];
let visitorMessageUnsubscribe;
let ownerMessageUnsubscribe;
let ownerMessageUid = null;
let visitorUser;
let visitorProfile = null;
let queueEntries = {};
let ownerProfiles = {};
let selectedUid = null;

function showError(element, error) {
  element.textContent = error?.message || String(error);
  element.classList.remove("hidden");
}

function hideError(element) {
  element.textContent = "";
  element.classList.add("hidden");
}

function cleanup(unsubscribers) {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers.length = 0;
}

function friendlyTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function sortedRooms(entries) {
  return Object.entries(entries).sort((a, b) =>
    (a[1].joinedAt || 0) - (b[1].joinedAt || 0) || a[0].localeCompare(b[0]));
}

function messagesForDisplay(snapshot) {
  const values = snapshot.val() || {};
  return Object.entries(values)
    .map(([id, message]) => ({ ...message, id }))
    .sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0) || a.id.localeCompare(b.id));
}

function addMessages(container, messages) {
  const signature = messages.map((message) => `${message.id}:${message.text}:${message.sentAt}`).join("|");
  if (container.dataset.signature === signature) return;
  container.replaceChildren();
  for (const message of messages) {
    const ownMessage = message.from === (ownerMode ? "owner" : "visitor");
    const row = document.createElement("div");
    row.className = `message-row ${message.from}`;
    const bubble = document.createElement("div");
    bubble.className = `bubble ${message.from === "visitor" ? "visitor" : "owner"}`;
    const meta = document.createElement("span");
    meta.className = "bubble-meta";
    meta.textContent = ownMessage
      ? "You"
      : message.from === "owner"
        ? "Kawaii Girl"
        : ownerProfiles[ownerMessageUid]?.name || visitorProfile?.name || "Visitor";
    const text = document.createElement("span");
    text.textContent = message.text;
    bubble.append(meta, text);
    if (!ownMessage) {
      const avatar = document.createElement("span");
      avatar.className = `message-avatar${message.from === "owner" ? " owner-avatar" : ""}`;
      avatar.textContent = message.from === "visitor" ? "♡" : "";
      avatar.setAttribute("aria-hidden", "true");
      row.append(avatar);
    }
    row.append(bubble);
    container.append(row);
  }
  container.dataset.signature = signature;
  container.scrollTop = container.scrollHeight;
}

function showVisitorState() {
  const uid = visitorUser?.uid;
  if (!uid) return;
  const queueEntry = queueEntries[uid];
  const status = visitorProfile?.status;
  const isWaiting = Boolean(queueEntry && status === "waiting");
  const isActive = Boolean(queueEntry && status === "active");
  const isEnded = !queueEntry && status === "ended";
  const joined = isWaiting || isActive;

  $("#join-panel").classList.toggle("hidden", joined || isEnded);
  $("#queue-panel").classList.toggle("hidden", !joined && !isEnded);
  $("#conversation").classList.toggle("hidden", !isActive);
  $("#message-form").classList.toggle("hidden", !isActive);

  const state = $("#queue-state");
  const name = visitorProfile?.name || "friend";
  if (isWaiting) {
    const position = sortedRooms(queueEntries)
      .filter(([, entry]) => entry.status === "waiting")
      .findIndex(([entryUid]) => entryUid === uid) + 1;
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">♡</div><h3>You’re in line, ${escapeText(name)}!</h3><p>Your private room is ready. You’re <strong>#${position}</strong> in line.<br>I’ll join your room when it’s your turn.</p>`;
    $("#visitor-heading").textContent = "Your room is ready";
    return;
  }
  if (isActive) {
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">✿</div><h3>We’re chatting, ${escapeText(name)}!</h3><p>This room is private between you and me.</p>`;
    $("#visitor-heading").textContent = "We’re chatting";
    return;
  }
  if (isEnded) {
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">♡</div><h3>Thanks for stopping by!</h3><p>This conversation has ended.</p><button id="rejoin-button" class="button button-primary" type="button">Join the line again <span aria-hidden="true">→</span></button>`;
    $("#visitor-heading").textContent = "Chat complete";
    return;
  }
  $("#visitor-heading").textContent = "Come say hello";
}

function escapeText(value) {
  const span = document.createElement("span");
  span.textContent = value;
  return span.innerHTML;
}

function syncVisitorMessages() {
  const active = visitorProfile?.status === "active" && Boolean(queueEntries[visitorUser?.uid]);
  $("#conversation").classList.toggle("hidden", !active);
  $("#message-form").classList.toggle("hidden", !active);
  if (active && !visitorMessageUnsubscribe) {
    visitorMessageUnsubscribe = onValue(
      ref(db, `chats/${visitorUser.uid}/messages`),
      (snapshot) => addMessages($("#conversation"), messagesForDisplay(snapshot)),
      (error) => showError($("#visitor-error"), error),
    );
  } else if (!active && visitorMessageUnsubscribe) {
    visitorMessageUnsubscribe();
    visitorMessageUnsubscribe = null;
    $("#conversation").replaceChildren();
    $("#conversation").dataset.signature = "";
  }
}

function listenToVisitor(user) {
  cleanup(visitorUnsubscribers);
  if (visitorMessageUnsubscribe) visitorMessageUnsubscribe();
  visitorMessageUnsubscribe = null;
  visitorUser = user;
  visitorProfile = null;
  queueEntries = {};
  visitorUnsubscribers.push(
    onValue(ref(db, `profiles/${user.uid}`), (snapshot) => {
      visitorProfile = snapshot.val();
      showVisitorState();
      syncVisitorMessages();
    }, (error) => showError($("#visitor-error"), error)),
    onValue(ref(db, "queue"), (snapshot) => {
      queueEntries = snapshot.val() || {};
      showVisitorState();
      syncVisitorMessages();
    }, (error) => showError($("#visitor-error"), error)),
  );
}

function makeRoomRow(uid, entry) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = `room-button${uid === selectedUid ? " selected" : ""}`;
  button.dataset.roomUid = uid;
  const name = document.createElement("span");
  name.className = "room-button-name";
  name.textContent = ownerProfiles[uid]?.name || "Visitor";
  const status = document.createElement("span");
  status.className = "room-status-pill";
  status.textContent = entry.status === "active" ? "In chat" : "Waiting";
  button.append(name, status);
  item.append(button);
  return item;
}

function renderOwner() {
  const rooms = sortedRooms(queueEntries);
  if (selectedUid && !queueEntries[selectedUid]) selectedUid = null;

  const roomList = $("#owner-rooms");
  roomList.replaceChildren(...rooms.map(([uid, entry]) => makeRoomRow(uid, entry)));
  $("#room-count").textContent = String(rooms.length);
  $("#rooms-empty").classList.toggle("hidden", rooms.length > 0);

  const selectedEntry = selectedUid ? queueEntries[selectedUid] : null;
  const profile = selectedUid ? ownerProfiles[selectedUid] : null;
  const roomOpen = Boolean(selectedEntry);
  const roomActive = roomOpen && profile?.status === "active";
  $("#room-empty").classList.toggle("hidden", roomOpen);
  $("#room-content").classList.toggle("hidden", !roomOpen);
  $("#room-badge").textContent = roomActive ? "In chat" : roomOpen ? "Waiting" : "Choose a room";
  $("#owner-message-form").classList.toggle("hidden", !roomActive);
  $("#end-room-button").classList.toggle("hidden", !roomOpen);
  if (roomOpen) {
    $("#room-name").textContent = profile?.name || "Visitor";
    $("#room-status").textContent = roomActive ? "Private room — you’re chatting" : "Private room — waiting for you";
  }
  syncOwnerMessages();
}

function syncOwnerMessages() {
  const canRead = Boolean(
    selectedUid &&
    queueEntries[selectedUid] &&
    ownerProfiles[selectedUid]?.status === "active",
  );
  const uid = canRead ? selectedUid : null;
  if (uid === ownerMessageUid) return;
  if (ownerMessageUnsubscribe) ownerMessageUnsubscribe();
  ownerMessageUnsubscribe = null;
  ownerMessageUid = uid;
  $("#owner-conversation").replaceChildren();
  $("#owner-conversation").dataset.signature = "";
  if (uid) {
    ownerMessageUnsubscribe = onValue(
      ref(db, `chats/${uid}/messages`),
      (snapshot) => addMessages($("#owner-conversation"), messagesForDisplay(snapshot)),
      (error) => showError($("#owner-error"), error),
    );
  }
}

function listenToOwner() {
  cleanup(ownerUnsubscribers);
  ownerUnsubscribers.push(
    onValue(ref(db, "queue"), (snapshot) => {
      queueEntries = snapshot.val() || {};
      renderOwner();
    }, (error) => showError($("#owner-error"), error)),
    onValue(ref(db, "profiles"), (snapshot) => {
      ownerProfiles = snapshot.val() || {};
      renderOwner();
    }, (error) => showError($("#owner-error"), error)),
  );
}

function showLogin() {
  $("#login-card").classList.remove("hidden");
  $("#owner-dashboard").classList.add("hidden");
  $("#logout-button").classList.add("hidden");
}

async function handleAuthState(user) {
  if (ownerMode) {
    if (user?.uid === OWNER_UID) {
      hideError($("#login-error"));
      $("#login-card").classList.add("hidden");
      $("#owner-dashboard").classList.remove("hidden");
      $("#logout-button").classList.remove("hidden");
      listenToOwner();
      return;
    }

    cleanup(ownerUnsubscribers);
    if (ownerMessageUnsubscribe) ownerMessageUnsubscribe();
    ownerMessageUnsubscribe = null;
    ownerMessageUid = null;
    showLogin();
    if (user && !user.isAnonymous) {
      await signOut(auth);
      showError($("#login-error"), new Error("This Google account is not configured as the owner."));
    }
    return;
  }

  if (!user) {
    try {
      await signInAnonymously(auth);
    } catch (error) {
      showError($("#visitor-error"), error);
    }
    return;
  }
  if (!user.isAnonymous) {
    $("#join-panel").classList.add("hidden");
    $("#queue-panel").classList.remove("hidden");
    showError($("#visitor-error"), new Error("You’re signed in as the owner. Use the private owner dashboard to manage rooms."));
    return;
  }
  listenToVisitor(user);
}

function setupFirebase() {
  if (!configured || typeof OWNER_UID !== "string" || OWNER_UID.length === 0) {
    const message = "Firebase settings are incomplete. Contact the site owner.";
    showError(ownerMode ? $("#login-error") : $("#visitor-error"), new Error(message));
    if (ownerMode) showLogin();
    return;
  }
  try {
    const app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getDatabase(app);
    if (ownerMode) $("#google-login-button").disabled = false;
    onAuthStateChanged(auth, (user) => {
      handleAuthState(user).catch((error) =>
        showError(ownerMode ? $("#login-error") : $("#visitor-error"), error));
    });
  } catch (error) {
    showError(ownerMode ? $("#login-error") : $("#visitor-error"), error);
  }
}

if (ownerMode) {
  $("#visitor-view").classList.add("hidden");
  $("#owner-view").classList.remove("hidden");

  $("#google-login-button").addEventListener("click", async () => {
    hideError($("#login-error"));
    if (!auth) {
      showError($("#login-error"), new Error("Firebase is still connecting. Please reload and try again."));
      return;
    }
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (error) {
      showError($("#login-error"), error);
    }
  });

  $("#owner-rooms").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-room-uid]");
    if (!button) return;
    const uid = button.dataset.roomUid;
    selectedUid = uid;
    hideError($("#owner-error"));
    renderOwner();
    if (queueEntries[uid]?.status !== "waiting") return;
    try {
      await update(ref(db), {
        [`profiles/${uid}/status`]: "active",
        [`queue/${uid}/status`]: "active",
      });
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#owner-message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!selectedUid || ownerProfiles[selectedUid]?.status !== "active") return;
    const input = $("#owner-message");
    const text = input.value.trim().slice(0, 1000);
    if (!text) {
      showError($("#owner-error"), new Error("Write a message before sending."));
      input.focus();
      return;
    }
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#owner-error"));
    try {
      await set(push(ref(db, `chats/${selectedUid}/messages`)), {
        from: "owner",
        text,
        sentAt: serverTimestamp(),
      });
      input.value = "";
    } catch (error) {
      showError($("#owner-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#end-room-button").addEventListener("click", async () => {
    if (!selectedUid) return;
    const uid = selectedUid;
    hideError($("#owner-error"));
    try {
      await update(ref(db), {
        [`queue/${uid}`]: null,
        [`profiles/${uid}/status`]: "ended",
      });
      selectedUid = null;
      renderOwner();
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#logout-button").addEventListener("click", async () => {
    try {
      await signOut(auth);
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });
} else {
  $("#join-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    hideError($("#visitor-error"));
    if (!visitorUser) return showError($("#visitor-error"), new Error("Connecting to chat. Please try again in a moment."));
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    const uid = visitorUser.uid;
    const name = String(new FormData(event.currentTarget).get("name") || "").trim().slice(0, 40);
    try {
      if (!name) throw new Error("Add a name before joining the line.");
      await update(ref(db), {
        [`profiles/${uid}`]: { name, status: "waiting" },
        [`queue/${uid}`]: { joinedAt: serverTimestamp(), status: "waiting" },
      });
      hideError($("#visitor-error"));
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#queue-state").addEventListener("click", async (event) => {
    if (!event.target.closest("#rejoin-button") || !visitorUser) return;
    $("#queue-panel").classList.add("hidden");
    $("#join-panel").classList.remove("hidden");
    $("#visitor-name").value = visitorProfile?.name || "";
    $("#visitor-name").focus();
  });

  $("#message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!visitorUser || visitorProfile?.status !== "active") return;
    const input = $("#visitor-message");
    const text = input.value.trim().slice(0, 1000);
    if (!text) {
      showError($("#visitor-error"), new Error("Write a message before sending."));
      input.focus();
      return;
    }
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#visitor-error"));
    try {
      await set(push(ref(db, `chats/${visitorUser.uid}/messages`)), {
        from: "visitor",
        text,
        sentAt: serverTimestamp(),
      });
      input.value = "";
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });
}

setupFirebase();
