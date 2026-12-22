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
const MAX_COMPRESSED_IMAGE_SIZE = 250 * 1024;
const MAX_IMAGE_DATA_LENGTH = 400000;
const configured = ["apiKey", "appId", "databaseURL", "projectId"].every((key) => {
  const value = firebaseConfig[key];
  return typeof value === "string" && value.length > 0 && !value.startsWith("REPLACE_");
});
let auth;
let db;
let songLoopEnabled = true;
let loopButtonResetTimer;
const slotSymbols = [
  { src: "/favicon.jpg", name: "Pink-eyed portrait" },
  { src: "/slot-symbol-blue.webp", name: "Blue portrait" },
  { src: "/slot-symbol-flower.webp", name: "Flower portrait" },
  { src: "/slot-symbol-portrait.jpg", name: "Red-eyed portrait" },
  { src: "/slot-symbol-gold.webp", name: "Golden portrait" },
];
let visitorSelectedImage = null;
let ownerSelectedImage = null;
let visitorUnsubscribers = [];
let ownerUnsubscribers = [];
let visitorMessageUnsubscribe;
let visitorReactionUnsubscribe;
let ownerMessageUnsubscribe;
let ownerReactionUnsubscribe;
let ownerMessageUid = null;
let visitorUser;
let visitorProfile = null;
let visitorMessages = [];
let visitorReactions = {};
let ownerProfiles = {};
let ownerMessages = [];
let ownerReactions = {};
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

function clearSelectedImage(preview, onRemove) {
  const image = preview.querySelector("img");
  if (image?.src.startsWith("blob:")) URL.revokeObjectURL(image.src);
  preview.replaceChildren();
  preview.classList.add("hidden");
  onRemove();
}

function selectChatImage(file, previewId, errorElement, onRemove) {
  if (!file) return null;
  const preview = document.querySelector(previewId);
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    clearSelectedImage(preview, onRemove);
    showError(errorElement, new Error("Choose a JPG, PNG, or WebP image."));
    return null;
  }
  if (file.size > 5 * 1024 * 1024) {
    clearSelectedImage(preview, onRemove);
    showError(errorElement, new Error("Choose an image smaller than 5 MB."));
    return null;
  }

  hideError(errorElement);
  clearSelectedImage(preview, onRemove);
  preview.replaceChildren();
  const image = document.createElement("img");
  const url = URL.createObjectURL(file);
  image.src = url;
  image.alt = "Selected image preview";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove-image";
  remove.setAttribute("aria-label", "Remove selected image");
  remove.textContent = "×";
  remove.addEventListener("click", () => {
    clearSelectedImage(preview, onRemove);
  });
  preview.append(image, remove);
  preview.classList.remove("hidden");
  return { file, url };
}

function canvasBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("This image could not be compressed. Try another image."));
    }, "image/jpeg", quality);
  });
}

async function compressChatImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    let width = Math.max(1, Math.round(bitmap.width * scale));
    let height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image compression is unavailable in this browser.");
    canvas.width = width;
    canvas.height = height;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      const blob = await canvasBlob(canvas, 0.72);
      if (blob.size <= MAX_COMPRESSED_IMAGE_SIZE) {
        return blob;
      }
      width = Math.max(1, Math.floor(width * 0.8));
      height = Math.max(1, Math.floor(height * 0.8));
      canvas.width = width;
      canvas.height = height;
    }
  } finally {
    bitmap.close();
  }
  throw new Error("This image is too detailed to compress for free chat storage. Try a smaller image.");
}

function blobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(new Error("Could not read the compressed image.")));
    reader.readAsDataURL(blob);
  });
}

async function sendChatImage(roomUid, from, text, selectedImage) {
  if (!selectedImage) return;
  const compressed = await compressChatImage(selectedImage.file);
  const data = await blobAsDataUrl(compressed);
  if (data.length > MAX_IMAGE_DATA_LENGTH) {
    throw new Error("This image is too large for free chat storage. Try a smaller image.");
  }
  await set(push(ref(db, `chats/${roomUid}/messages`)), {
    from,
    text,
    sentAt: serverTimestamp(),
    image: {
      data,
      name: selectedImage.file.name.slice(0, 255),
      type: compressed.type,
      size: compressed.size,
    },
  });
}

function messagesForDisplay(snapshot) {
  const values = snapshot.val() || {};
  return Object.entries(values)
    .map(([id, message]) => ({ ...message, id }))
    .sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0) || a.id.localeCompare(b.id));
}

function addMessages(container, messages, reactions, currentUid) {
  const signature = JSON.stringify({ messages, reactions });
  if (container.dataset.signature === signature) return;
  container.replaceChildren();
  for (const message of messages) {
    const ownMessage = message.from === (ownerMode ? "owner" : "visitor");
    const hasAvatar = !ownMessage && message.from === "owner";
    const row = document.createElement("div");
    row.className = `message-row ${message.from}${hasAvatar ? " with-avatar" : ""}`;
    const bubble = document.createElement("div");
    bubble.className = `bubble ${message.from === "visitor" ? "visitor" : "owner"}`;
    const meta = document.createElement("span");
    meta.className = "bubble-meta";
    meta.textContent = ownMessage
      ? "You"
      : message.from === "owner"
        ? "Kawaii Girl"
        : ownerProfiles[ownerMessageUid]?.name || visitorProfile?.name || "Visitor";
    bubble.append(meta);
    if (message.text) {
      const text = document.createElement("span");
      text.className = "bubble-text";
      text.textContent = message.text;
      bubble.append(text);
    }
    const imageUrl = message.image?.data || message.image?.url;
    if (imageUrl) {
      const image = document.createElement("img");
      image.className = "message-image";
      image.src = imageUrl;
      image.alt = message.image.name || "Shared image";
      image.loading = "lazy";
      image.title = "Open image";
      image.addEventListener("click", () => window.open(imageUrl, "_blank", "noopener,noreferrer"));
      bubble.append(image);
    }
    const messageReactions = reactions[message.id] || {};
    const heartCount = Object.values(messageReactions).filter((value) => value === true).length;
    const hasHeart = messageReactions[currentUid] === true;
    const reaction = document.createElement("button");
    reaction.type = "button";
    reaction.className = `heart-reaction${hasHeart ? " reacted" : ""}`;
    reaction.dataset.reactionMessage = message.id;
    reaction.setAttribute("aria-pressed", String(hasHeart));
    reaction.setAttribute("aria-label", `${hasHeart ? "Remove" : "Add"} heart reaction${heartCount ? `, ${heartCount} total` : ""}`);
    reaction.textContent = hasHeart ? "♥" : "♡";
    if (heartCount > 0) {
      const count = document.createElement("span");
      count.className = "heart-count";
      count.textContent = String(heartCount);
      reaction.append(count);
    }
    if (hasAvatar) {
      const avatar = document.createElement("span");
      avatar.className = "message-avatar owner-avatar";
      avatar.setAttribute("aria-hidden", "true");
      const image = document.createElement("img");
      image.src = "/owner-avatar.jpg?v=2";
      image.alt = "";
      avatar.append(image);
      row.append(avatar);
    }
    bubble.append(reaction);
    row.append(bubble);
    container.append(row);
  }
  container.dataset.signature = signature;
  container.scrollTop = container.scrollHeight;
}

function renderVisitorMessages() {
  addMessages($("#conversation"), visitorMessages, visitorReactions, visitorUser?.uid);
}

function renderOwnerMessages() {
  addMessages($("#owner-conversation"), ownerMessages, ownerReactions, auth?.currentUser?.uid);
}

function toggleChatZoom(cardSelector, buttonSelector) {
  const card = $(cardSelector);
  const button = $(buttonSelector);
  const expanded = !card.classList.contains("chat-expanded");
  document.querySelectorAll(".chat-expanded").forEach((item) => item.classList.remove("chat-expanded"));
  document.querySelectorAll(".chat-expand-button").forEach((item) => {
    item.setAttribute("aria-expanded", "false");
    item.setAttribute("aria-label", "Enlarge chat");
    item.classList.remove("is-expanded");
  });
  card.classList.toggle("chat-expanded", expanded);
  document.body.classList.toggle("chat-zoomed", expanded);
  button.setAttribute("aria-expanded", String(expanded));
  button.setAttribute("aria-label", expanded ? "Shrink chat" : "Enlarge chat");
  button.classList.toggle("is-expanded", expanded);
}

function closeChatZoom() {
  document.querySelectorAll(".chat-expanded").forEach((item) => item.classList.remove("chat-expanded"));
  document.body.classList.remove("chat-zoomed");
  document.querySelectorAll(".chat-expand-button").forEach((button) => {
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", "Enlarge chat");
    button.classList.remove("is-expanded");
  });
}

async function toggleHeartReaction(event, ownerView) {
  const button = event.target.closest("[data-reaction-message]");
  if (!button) return;
  const roomUid = ownerView ? ownerMessageUid : visitorUser?.uid;
  const currentUser = auth?.currentUser;
  const roomActive = ownerView
    ? ownerProfiles[roomUid]?.status === "active"
    : visitorProfile?.status === "active";
  if (!roomUid || !currentUser || !roomActive) return;

  const reactions = ownerView ? ownerReactions : visitorReactions;
  const messageId = button.dataset.reactionMessage;
  const hasHeart = reactions[messageId]?.[currentUser.uid] === true;
  button.disabled = true;
  hideError(ownerView ? $("#owner-error") : $("#visitor-error"));
  try {
    await set(
      ref(db, `chats/${roomUid}/reactions/${messageId}/${currentUser.uid}`),
      hasHeart ? null : true,
    );
  } catch (error) {
    showError(ownerView ? $("#owner-error") : $("#visitor-error"), error);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

$("#music-toggle").addEventListener("click", async () => {
  const audio = $("#background-music");
  hideError($("#music-error"));
  if (audio.paused) {
    try {
      await audio.play();
    } catch (error) {
      showError($("#music-error"), new Error("Could not play the song. Please try again."));
    }
  } else {
    audio.pause();
  }
});

$("#music-loop").addEventListener("click", async () => {
  const audio = $("#background-music");
  songLoopEnabled = !songLoopEnabled;
  const loopButton = $("#music-loop");
  loopButton.setAttribute("aria-pressed", String(songLoopEnabled));
  loopButton.setAttribute("aria-label", songLoopEnabled ? "Turn song looping off" : "Turn song looping on");
  loopButton.classList.add("is-pressed");
  clearTimeout(loopButtonResetTimer);
  loopButtonResetTimer = setTimeout(() => loopButton.classList.remove("is-pressed"), 1000);
  hideError($("#music-error"));
  if (songLoopEnabled) {
    audio.currentTime = 0;
    try {
      await audio.play();
    } catch (error) {
      showError($("#music-error"), new Error("Could not play the song. Please try again."));
    }
  }
});

$("#slot-toggle").addEventListener("click", () => {
  const machine = $("#slot-machine");
  const open = machine.classList.contains("hidden");
  machine.classList.toggle("hidden", !open);
  $("#slot-toggle").setAttribute("aria-expanded", String(open));
  if (open) machine.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

$("#slot-close").addEventListener("click", () => {
  $("#slot-machine").classList.add("hidden");
  $("#slot-toggle").setAttribute("aria-expanded", "false");
  $("#slot-toggle").focus();
});

$("#slot-spin").addEventListener("click", () => {
  const spinButton = $("#slot-spin");
  const reels = $(".slot-reels");
  const result = $("#slot-result");
  if (spinButton.disabled) return;

  spinButton.disabled = true;
  reels.classList.add("is-spinning");
  result.classList.remove("is-win");
  result.textContent = "Spinning, sweetie…";

  const winningIndices = Array.from({ length: 3 }, () =>
    Math.floor(Math.random() * slotSymbols.length));
  const isWin = winningIndices.every((index) => index === winningIndices[0]);

  window.setTimeout(() => {
    reels.querySelectorAll("img").forEach((image, index) => {
      image.src = slotSymbols[winningIndices[index]].src;
      image.alt = slotSymbols[winningIndices[index]].name;
    });
    reels.classList.remove("is-spinning");
    spinButton.disabled = false;
    if (isWin) {
      result.textContent = "Jackpot! Your surprise is ready…";
      result.classList.add("is-win");
      window.setTimeout(() => {
        window.location.assign("https://youtu.be/dQw4w9WgXcQ?si=QsG0sZuxYYzl9-bF");
      }, 1200);
    } else {
      result.textContent = "So close! Give it another spin.";
    }
  }, 1100);
});

$("#background-music").addEventListener("ended", () => {
  if (!songLoopEnabled) return;
  const audio = $("#background-music");
  audio.currentTime = 0;
  audio.play().catch(() => showError($("#music-error"), new Error("Could not replay the song. Please try again.")));
});

$("#background-music").addEventListener("play", () => {
  $("#music-toggle").textContent = "Ⅱ";
  $("#music-toggle").setAttribute("aria-label", "Pause background music");
  $("#music-toggle").setAttribute("aria-pressed", "true");
  $(".music-player").classList.add("is-playing");
});

$("#background-music").addEventListener("pause", () => {
  $("#music-toggle").textContent = "▶";
  $("#music-toggle").setAttribute("aria-label", "Play background music");
  $("#music-toggle").setAttribute("aria-pressed", "false");
  $(".music-player").classList.remove("is-playing");
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !document.body.classList.contains("chat-zoomed")) return;
  const expandedButton = $(".chat-expand-button[aria-expanded='true']");
  if (expandedButton) expandedButton.click();
  else closeChatZoom();
});

function showVisitorState() {
  const uid = visitorUser?.uid;
  if (!uid) return;
  const status = visitorProfile?.status;
  const isWaiting = status === "waiting";
  const isActive = status === "active";
  const isEnded = status === "ended";
  const joined = isWaiting || isActive;

  if (!isActive) closeChatZoom();
  $("#join-panel").classList.toggle("hidden", joined || isEnded);
  $("#room-panel").classList.toggle("hidden", !joined && !isEnded);
  $("#conversation").classList.toggle("hidden", !isActive);
  $("#message-form").classList.toggle("hidden", !isActive);

  const state = $("#room-state");
  const name = visitorProfile?.name || "friend";
  if (isWaiting) {
    state.innerHTML = `<div class="room-icon" aria-hidden="true">♡</div><h3>Your room is ready, ${escapeText(name)}!</h3><p>Your private room is open. I’ll join you when I’m ready to chat.</p>`;
    $("#visitor-heading").textContent = "Your room is ready";
    return;
  }
  if (isActive) {
    state.innerHTML = `<div class="room-icon" aria-hidden="true">✿</div><h3>We’re chatting, ${escapeText(name)}!</h3><p>This room is private between you and me.</p>`;
    $("#visitor-heading").textContent = "We’re chatting";
    return;
  }
  if (isEnded) {
    state.innerHTML = `<div class="room-icon" aria-hidden="true">♡</div><h3>Thanks for stopping by!</h3><p>This conversation has ended.</p><button id="rejoin-button" class="button button-primary" type="button">Request another chat <span aria-hidden="true">→</span></button>`;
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
  const active = visitorProfile?.status === "active";
  $("#conversation").classList.toggle("hidden", !active);
  $("#message-form").classList.toggle("hidden", !active);
  if (active && !visitorMessageUnsubscribe) {
    visitorMessageUnsubscribe = onValue(
      ref(db, `chats/${visitorUser.uid}/messages`),
      (snapshot) => {
        visitorMessages = messagesForDisplay(snapshot);
        renderVisitorMessages();
      },
      (error) => showError($("#visitor-error"), error),
    );
  }
  if (active && !visitorReactionUnsubscribe) {
    visitorReactionUnsubscribe = onValue(
      ref(db, `chats/${visitorUser.uid}/reactions`),
      (snapshot) => {
        visitorReactions = snapshot.val() || {};
        renderVisitorMessages();
      },
      (error) => showError($("#visitor-error"), error),
    );
  } else if (!active && (visitorMessageUnsubscribe || visitorReactionUnsubscribe)) {
    visitorMessageUnsubscribe?.();
    visitorReactionUnsubscribe?.();
    visitorMessageUnsubscribe = null;
    visitorReactionUnsubscribe = null;
    visitorMessages = [];
    visitorReactions = {};
    $("#conversation").replaceChildren();
    $("#conversation").dataset.signature = "";
  }
}

function listenToVisitor(user) {
  cleanup(visitorUnsubscribers);
  visitorMessageUnsubscribe?.();
  visitorReactionUnsubscribe?.();
  visitorMessageUnsubscribe = null;
  visitorReactionUnsubscribe = null;
  visitorUser = user;
  visitorProfile = null;
  visitorMessages = [];
  visitorReactions = {};
  $("#conversation").replaceChildren();
  $("#conversation").dataset.signature = "";
  visitorUnsubscribers.push(onValue(
    ref(db, `profiles/${user.uid}`),
    (snapshot) => {
      visitorProfile = snapshot.val();
      showVisitorState();
      syncVisitorMessages();
    },
    (error) => showError($("#visitor-error"), error),
  ));
}

function makeRoomRow(uid, profile) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = `room-button${uid === selectedUid ? " selected" : ""}`;
  button.dataset.roomUid = uid;
  const name = document.createElement("span");
  name.className = "room-button-name";
  name.textContent = profile.name || "Visitor";
  const status = document.createElement("span");
  status.className = "room-status-pill";
  status.textContent = profile.status === "active" ? "In chat" : "Ready";
  button.append(name, status);
  item.append(button);
  return item;
}

function renderOwner() {
  const rooms = Object.entries(ownerProfiles)
    .filter(([, profile]) => profile.status === "waiting" || profile.status === "active")
    .sort((a, b) => (a[1].name || "Visitor").localeCompare(b[1].name || "Visitor"));
  if (selectedUid && !rooms.some(([uid]) => uid === selectedUid)) selectedUid = null;

  const roomList = $("#owner-rooms");
  roomList.replaceChildren(...rooms.map(([uid, entry]) => makeRoomRow(uid, entry)));
  $("#room-count").textContent = String(rooms.length);
  $("#rooms-empty").classList.toggle("hidden", rooms.length > 0);

  const profile = selectedUid ? ownerProfiles[selectedUid] : null;
  const roomOpen = Boolean(profile && (profile.status === "waiting" || profile.status === "active"));
  const roomActive = roomOpen && profile.status === "active";
  if (!roomOpen) closeChatZoom();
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
    ownerProfiles[selectedUid]?.status === "active",
  );
  const uid = canRead ? selectedUid : null;
  if (uid === ownerMessageUid) return;
  ownerMessageUnsubscribe?.();
  ownerReactionUnsubscribe?.();
  ownerMessageUnsubscribe = null;
  ownerReactionUnsubscribe = null;
  ownerMessageUid = uid;
  ownerMessages = [];
  ownerReactions = {};
  $("#owner-conversation").replaceChildren();
  $("#owner-conversation").dataset.signature = "";
  if (uid) {
    ownerMessageUnsubscribe = onValue(
      ref(db, `chats/${uid}/messages`),
      (snapshot) => {
        ownerMessages = messagesForDisplay(snapshot);
        renderOwnerMessages();
      },
      (error) => showError($("#owner-error"), error),
    );
    ownerReactionUnsubscribe = onValue(
      ref(db, `chats/${uid}/reactions`),
      (snapshot) => {
        ownerReactions = snapshot.val() || {};
        renderOwnerMessages();
      },
      (error) => showError($("#owner-error"), error),
    );
  }
}

function listenToOwner() {
  cleanup(ownerUnsubscribers);
  ownerUnsubscribers.push(onValue(
    ref(db, "profiles"),
    (snapshot) => {
      ownerProfiles = snapshot.val() || {};
      renderOwner();
    },
    (error) => showError($("#owner-error"), error),
  ));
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
    if (ownerReactionUnsubscribe) ownerReactionUnsubscribe();
    ownerMessageUnsubscribe = null;
    ownerReactionUnsubscribe = null;
    ownerMessageUid = null;
    ownerMessages = [];
    ownerReactions = {};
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
    if (user.uid === OWNER_UID) {
      window.location.replace("/admin");
      return;
    }
    try {
      await signOut(auth);
    } catch (error) {
      showError($("#visitor-error"), error);
    }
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
  $("#owner-expand-chat").addEventListener("click", () => {
    toggleChatZoom(".active-card", "#owner-expand-chat");
  });

  $("#google-login-button").addEventListener("click", async () => {
    hideError($("#login-error"));
    if (!auth) {
      showError($("#login-error"), new Error("Firebase is still connecting. Please reload and try again."));
      return;
    }
    const button = $("#google-login-button");
    button.disabled = true;
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (error) {
      showError($("#login-error"), error);
      button.disabled = false;
    }
  });

  $("#owner-rooms").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-room-uid]");
    if (!button) return;
    const uid = button.dataset.roomUid;
    selectedUid = uid;
    hideError($("#owner-error"));
    renderOwner();
    if (ownerProfiles[uid]?.status !== "waiting") return;
    try {
      await update(ref(db, `profiles/${uid}`), { status: "active" });
    } catch (error) {
      showError($("#owner-error"), error);
    }
  });

  $("#owner-conversation").addEventListener("click", (event) => {
    toggleHeartReaction(event, true);
  });

  $("#owner-image").addEventListener("change", (event) => {
    const selected = selectChatImage(
      event.target.files[0],
      "#owner-image-preview",
      $("#owner-error"),
      () => {
        ownerSelectedImage = null;
        $("#owner-image").value = "";
      },
    );
    if (selected) ownerSelectedImage = selected;
  });

  $("#owner-message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!selectedUid || ownerProfiles[selectedUid]?.status !== "active") return;
    const input = $("#owner-message");
    const text = input.value.trim().slice(0, 1000);
    if (!text && !ownerSelectedImage) {
      showError($("#owner-error"), new Error("Write a message or add an image before sending."));
      input.focus();
      return;
    }
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#owner-error"));
    try {
      if (ownerSelectedImage) {
        await sendChatImage(selectedUid, "owner", text, ownerSelectedImage);
        URL.revokeObjectURL(ownerSelectedImage.url);
        ownerSelectedImage = null;
        $("#owner-image").value = "";
        $("#owner-image-preview").replaceChildren();
        $("#owner-image-preview").classList.add("hidden");
      } else {
        await set(push(ref(db, `chats/${selectedUid}/messages`)), {
          from: "owner",
          text,
          sentAt: serverTimestamp(),
        });
      }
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
        [`profiles/${uid}/status`]: "ended",
      });
      closeChatZoom();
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
  $("#visitor-expand-chat").addEventListener("click", () => {
    toggleChatZoom("#visitor-chat-card", "#visitor-expand-chat");
  });

  $("#conversation").addEventListener("click", (event) => {
    toggleHeartReaction(event, false);
  });

  $("#join-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    hideError($("#visitor-error"));
    if (!visitorUser) return showError($("#visitor-error"), new Error("Connecting to chat. Please try again in a moment."));
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    const uid = visitorUser.uid;
    const name = String(new FormData(event.currentTarget).get("name") || "").trim().slice(0, 40);
    try {
      if (!name) throw new Error("Add a name to open your private room.");
      await set(ref(db, `profiles/${uid}`), { name, status: "waiting" });
      hideError($("#visitor-error"));
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });

  $("#room-state").addEventListener("click", async (event) => {
    if (!event.target.closest("#rejoin-button") || !visitorUser) return;
    $("#room-panel").classList.add("hidden");
    $("#join-panel").classList.remove("hidden");
    $("#visitor-name").value = visitorProfile?.name || "";
    $("#visitor-name").focus();
  });

  $("#visitor-image").addEventListener("change", (event) => {
    const selected = selectChatImage(
      event.target.files[0],
      "#visitor-image-preview",
      $("#visitor-error"),
      () => {
        visitorSelectedImage = null;
        $("#visitor-image").value = "";
      },
    );
    if (selected) visitorSelectedImage = selected;
  });

  $("#message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!visitorUser || visitorProfile?.status !== "active") return;
    const input = $("#visitor-message");
    const text = input.value.trim().slice(0, 1000);
    if (!text && !visitorSelectedImage) {
      showError($("#visitor-error"), new Error("Write a message or add an image before sending."));
      input.focus();
      return;
    }
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    hideError($("#visitor-error"));
    try {
      if (visitorSelectedImage) {
        await sendChatImage(visitorUser.uid, "visitor", text, visitorSelectedImage);
        URL.revokeObjectURL(visitorSelectedImage.url);
        visitorSelectedImage = null;
        $("#visitor-image").value = "";
        $("#visitor-image-preview").replaceChildren();
        $("#visitor-image-preview").classList.add("hidden");
      } else {
        await set(push(ref(db, `chats/${visitorUser.uid}/messages`)), {
          from: "visitor",
          text,
          sentAt: serverTimestamp(),
        });
      }
      input.value = "";
    } catch (error) {
      showError($("#visitor-error"), error);
    } finally {
      button.disabled = false;
    }
  });
}

setupFirebase();
