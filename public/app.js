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
const ownerUidPlaceholder = "REPLACE_WITH_OWNER_UID";
const configured = ["apiKey", "appId", "databaseURL", "projectId"].every((key) => {
  const value = firebaseConfig[key];
  return typeof value === "string" && value.length > 0 && !value.startsWith("REPLACE_");
});
let auth;
let db;
let visitorUnsubscribers = [];
let ownerUnsubscribers = [];
let messageUnsubscribe;
let visitorUser;
let visitorProfile = null;
let queueEntries = {};
let activeUid = null;
let ownerProfiles = {};
let lastMessagesSignature = "";

function showError(element, error) {
  element.textContent = error?.message || String(error);
  element.classList.remove("hidden");
}

function hideError(element) {
  element.textContent = "";
  element.classList.add("hidden");
}

function friendlyTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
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
    const bubble = document.createElement("div");
    bubble.className = `bubble ${message.from === "visitor" ? "visitor" : "owner"}`;
    const meta = document.createElement("span");
    meta.className = "bubble-meta";
    meta.textContent = message.from === "visitor" ? "Visitor" : "Me";
    const text = document.createElement("span");
    text.textContent = message.text;
    bubble.append(meta, text);
    container.append(bubble);
  }
  container.dataset.signature = signature;
  container.scrollTop = container.scrollHeight;
}

function visitorWaitingList() {
  return Object.entries(queueEntries)
    .filter(([uid]) => uid !== activeUid)
    .sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0) || a[0].localeCompare(b[0]));
}

function showVisitorState() {
  const uid = visitorUser?.uid;
  if (!uid) return;
  const queued = Boolean(queueEntries[uid]);
  const isActive = queued && activeUid === uid;
  const isWaiting = queued && !isActive;
  const isEnded = !queued && visitorProfile?.status === "ended";
  const joined = isActive || isWaiting;

  $("#join-panel").classList.toggle("hidden", joined || isEnded);
  $("#queue-panel").classList.toggle("hidden", !joined && !isEnded);
  $("#conversation").classList.toggle("hidden", !isActive);
  $("#message-form").classList.toggle("hidden", !isActive);

  const state = $("#queue-state");
  const name = visitorProfile?.name || "friend";
  if (isWaiting) {
    const position = visitorWaitingList().findIndex(([entryUid]) => entryUid === uid) + 1;
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">♡</div><h3>You’re in line, ${escapeText(name)}!</h3><p>You’re <strong>#${position}</strong> in line.<br>I’ll open our chat as soon as it’s your turn.</p>`;
    $("#visitor-heading").textContent = "Your place is saved";
    return;
  }
  if (isActive) {
    state.innerHTML = `<div class="queue-icon" aria-hidden="true">✿</div><h3>It’s your turn, ${escapeText(name)}!</h3><p>This chat is just between you and me.<br>Say hi whenever you’re ready.</p>`;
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

function cleanup(unsubscribers) {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers.length = 0;
}

function listenToVisitor(user) {
  cleanup(visitorUnsubscribers);
  if (messageUnsubscribe) messageUnsubscribe();
  visitorUser = user;
  visitorProfile = null;
  queueEntries = {};
  activeUid = null;

  visitorUnsubscribers.push(
    onValue(ref(db, `profiles/${user.uid}`), (snapshot) => {
      visitorProfile = snapshot.val();
      showVisitorState();
    }, (error) => showError($("#visitor-error"), error)),
    onValue(ref(db, "queue"), (snapshot) => {
      queueEntries = snapshot.val() || {};
      showVisitorState();
    }, (error) => showError($("#visitor-error"), error)),
    onValue(ref(db, "activeUid"), (snapshot) => {
      activeUid = snapshot.val();
      showVisitorState();
      const active = activeUid === user.uid && Boolean(queueEntries[user.uid]);
      $("#conversation").classList.toggle("hidden", !active);
      $("#message-form").classList.toggle("hidden", !active);
      if (active && !messageUnsubscribe) {
        messageUnsubscribe = onValue(ref(db, `chats/${user.uid}/messages`), (messageSnapshot) => {
          addMessages($("#conversation"), messagesForDisplay(messageSnapshot));
        }, (error) => showError($("#visitor-error"), error));
      } else if (!active && messageUnsubscribe) {
        messageUnsubscribe();
        messageUnsubscribe = null;
        $("#conversation").replaceChildren();
        $("#conversation").dataset.signature = "";
      }
    }, (error) => showError($("#visitor-error"), error)),
  );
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
  label.textContent = person.name || "Visitor";
  name.append(number, label);
  const time = document.createElement("span");
  time.className = "queue-time";
  time.textContent = friendlyTime(person.joinedAt);
  item.append(name, time);
  return item;
}

function renderOwner() {
  const waiting = Object.entries(queueEntries)
    .filter(([uid]) => uid !== activeUid)
    .sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0) || a[0].localeCompare(b[0]));
  const queue = $("#owner-queue");
  queue.replaceChildren(...waiting.map(([uid, entry], index) => {
    const person = ownerProfiles[uid] || {};
    return queueItem({ ...entry, name: person.name }, index);
  }));
  $("#queue-count").textContent = String(waiting.length);
  $("#queue-empty").classList.toggle("hidden", waiting.length > 0);
  $("#next-button").disabled = Boolean(activeUid) || waiting.length === 0;

  const activeProfile = activeUid ? ownerProfiles[activeUid] : null;
  const hasActiveChat = Boolean(activeUid && queueEntries[activeUid]);
  $("#active-empty").classList.toggle("hidden", hasActiveChat);
  $("#active-chat").classList.toggle("hidden", !hasActiveChat);
  $("#active-badge").textContent = hasActiveChat ? "Live now" : "No active chat";
  if (hasActiveChat) $("#active-name").textContent = activeProfile?.name || "Visitor";
}

function listenToOwner() {
  cleanup(ownerUnsubscribers);
  if (messageUnsubscribe) messageUnsubscribe();
  ownerUnsubscribers.push(
    onValue(ref(db, "queue"), (snapshot) => {
      queueEntries = snapshot.val() || {};
      renderOwner();
    }, (error) => showError($("#owner-error"), error)),
    onValue(ref(db, "profiles"), (snapshot) => {
      ownerProfiles = snapshot.val() || {};
      renderOwner();
    }, (error) => showError($("#owner-error"), error)),
    onValue(ref(db, "activeUid"), (snapshot) => {
      activeUid = snapshot.val();
      renderOwner();
      if (messageUnsubscribe) {
        messageUnsubscribe();
        messageUnsubscribe = null;
      }
      if (activeUid && queueEntries[activeUid]) {
        messageUnsubscribe = onValue(ref(db, `chats/${activeUid}/messages`), (messagesSnapshot) => {
          addMessages($("#owner-conversation"), messagesForDisplay(messagesSnapshot));
        }, (error) => showError($("#owner-error"), error));
      } else {
        $("#owner-conversation").replaceChildren();
        $("#owner-conversation").dataset.signature = "";
      }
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
    if (messageUnsubscribe) messageUnsubscribe();
    messageUnsubscribe = null;
    showLogin();
    if (user && !user.isAnonymous) {
      const message = OWNER_UID === ownerUidPlaceholder
        ? `Signed in successfully. Copy this Firebase UID into OWNER_UID in firebase-config.js and database.rules.json: ${user.uid}`
        : "This Google account is not configured as the owner.";
      await signOut(auth);
      showError($("#login-error"), new Error(message));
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
    showError($("#visitor-error"), new Error("You’re signed in as the owner. Use the private owner dashboard to manage chats."));
    return;
  }
  listenToVisitor(user);
}

function setupFirebase() {
  const missing = !configured || typeof OWNER_UID !== "string" || OWNER_UID.length === 0;
  if (missing) {
    const message = "Add your Firebase web app settings to public/firebase-config.js before deploying.";
    showError(ownerMode ? $("#login-error") : $("#visitor-error"), new Error(message));
    if (ownerMode) showLogin();
    return;
  }
  try {
    const app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getDatabase(app);
    onAuthStateChanged(auth, (user) => {
      handleAuthState(user).catch((error) => showError(ownerMode ? $("#login-error") : $("#visitor-error"), error));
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
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (error) {
      showError($("#login-error"), error);
    }
  });

  $("#owner-message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#owner-message");
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#owner-error"));
    try {
      await set(push(ref(db, `chats/${activeUid}/messages`)), {
        from: "owner",
        text: input.value.trim().slice(0, 1000),
        sentAt: serverTimestamp(),
      });
      input.value = "";
    } catch (error) {
      showError($("#owner-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#next-button").addEventListener("click", async () => {
    hideError($("#owner-error"));
    const waiting = Object.entries(queueEntries)
      .filter(([uid]) => uid !== activeUid)
      .sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0) || a[0].localeCompare(b[0]));
    if (!waiting.length || activeUid) return;
    const [uid] = waiting[0];
    try {
      await update(ref(db), {
        activeUid: uid,
        [`profiles/${uid}/status`]: "active",
        [`chats/${uid}/messages`]: null,
      });
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#end-chat-button").addEventListener("click", async () => {
    hideError($("#owner-error"));
    if (!activeUid) return;
    const uid = activeUid;
    try {
      await update(ref(db), {
        activeUid: null,
        [`queue/${uid}`]: null,
        [`profiles/${uid}/status`]: "ended",
      });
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
    const name = String(new FormData(event.currentTarget).get("name") || "").trim().slice(0, 40);
    try {
      if (!name) throw new Error("Add a name before joining the line.");
      await set(ref(db, `profiles/${visitorUser.uid}`), { name, status: "waiting" });
      await set(ref(db, `queue/${visitorUser.uid}`), { joinedAt: serverTimestamp() });
      $("#join-panel").classList.add("hidden");
      $("#queue-panel").classList.remove("hidden");
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#queue-state").addEventListener("click", (event) => {
    if (!event.target.closest("#rejoin-button")) return;
    $("#queue-panel").classList.add("hidden");
    $("#join-panel").classList.remove("hidden");
    $("#visitor-name").value = visitorProfile?.name || "";
    $("#visitor-name").focus();
  });

  $("#message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#visitor-message");
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#visitor-error"));
    try {
      await set(push(ref(db, `chats/${visitorUser.uid}/messages`)), {
        from: "visitor",
        text: input.value.trim().slice(0, 1000),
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
