// Loaded as a browser ES module (see index.html) rather than via Node's
// require() - requiring "firebase/*" from Node inside Electron makes the
// SDK use Node's own networking, which several antivirus/firewall setups
// silently black-hole (the request just hangs forever, no error). Loading
// it the same way a normal webpage would - straight from Firebase's CDN -
// makes it use Chromium's networking instead, exactly like the public
// events.html page, which is already known to work.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
// "lite" build: plain one-off HTTPS requests instead of a persistent
// streaming connection - avoids both the Node-networking hang and getting
// flagged by ad blockers/security software as tracking traffic. We only
// ever do get/add/update/delete/query here, no realtime listeners.
import {
  getFirestore, collection, doc, addDoc, updateDoc, deleteDoc, setDoc, getDoc,
  getDocs, orderBy, query, Timestamp, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-lite.js";
import {
  getAuth, signInWithEmailAndPassword, onAuthStateChanged, signOut, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
// Images are stored directly in your Firestore database as compressed WebP
// data URLs - no Firebase Storage (and no paid plan) required. Each photo is
// resized and re-encoded inside the app before saving, so it stays small.

import { firebaseConfig } from "./firebase-config.js";


// ---------- GitHub publishing (browser version) ----------
// The token is kept in this browser's localStorage (per device).
const GH_OWNER = "kemetiantours", GH_REPO = "kemetian-tours-website", GH_BRANCH = "main";
const GH_KEY = "kt-admin-gh-token";
const RESERVED_SLUGS = ["index", "events", "booking", "contact", "terms", "privacy", "event-detail", "404", "admin",
  "giza", "luxor", "aswan", "cairo", "siwa", "faiyum", "dahab", "white-desert",
  "css", "js", "img", "fonts", "vendor", "preview", "sitemap", "robots"];
const ghToken = () => { try { return localStorage.getItem(GH_KEY); } catch { return null; } };
async function gh(method, apiPath, body, token = ghToken()) {
  if (!token) throw new Error("No GitHub token saved yet. Click 'GitHub settings' first.");
  const res = await fetch(`https://api.github.com/repos/${GH_OWNER}/${GH_REPO}${apiPath}`, {
    method, cache: "no-store",
    headers: { "Authorization": `Bearer ${token}`, "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null; try { data = await res.json(); } catch { data = null; }
  if (res.status === 404 && method === "GET") return { status: 404, data };
  if (!res.ok) {
    const msg = (data && data.message) || `GitHub error ${res.status}`;
    if (res.status === 401) throw new Error("GitHub rejected the token (expired or wrong). Save a new one in 'GitHub settings'.");
    if (res.status === 403 || res.status === 404) throw new Error(`GitHub refused access: ${msg}. Check the token has 'Contents: Read and write' on ${GH_OWNER}/${GH_REPO}.`);
    throw new Error(msg);
  }
  return { status: res.status, data };
}
function checkSlug(slug) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug || "")) throw new Error("Page link may only use lowercase letters, numbers and dashes (e.g. egypt-2027).");
  if (RESERVED_SLUGS.includes(slug)) throw new Error(`"${slug}" is one of the website's own pages and can't be replaced from here.`);
}
function toBase64(bytes) {
  const u8 = new Uint8Array(bytes); let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
window.githubAPI = {
  status: async () => ({ hasToken: !!ghToken(), repo: `${GH_OWNER}/${GH_REPO}` }),
  saveToken: async (token) => {
    token = String(token || "").trim();
    if (!token) throw new Error("Paste a token first.");
    await gh("GET", "", null, token);
    localStorage.setItem(GH_KEY, token); return true;
  },
  clearToken: async () => { try { localStorage.removeItem(GH_KEY); } catch {} return true; },
  pageExists: async (slug) => { checkSlug(slug); return (await gh("GET", `/contents/${slug}.html?ref=${GH_BRANCH}`)).status !== 404; },
  uploadPage: async (slug, bytes) => {
    checkSlug(slug);
    if (!bytes || !bytes.byteLength) throw new Error("The HTML file is empty.");
    if (bytes.byteLength > 50 * 1024 * 1024) throw new Error("The HTML file is larger than 50 MB.");
    const existing = await gh("GET", `/contents/${slug}.html?ref=${GH_BRANCH}`);
    const sha = existing.status !== 404 && existing.data ? existing.data.sha : undefined;
    await gh("PUT", `/contents/${slug}.html`, {
      message: `${sha ? "Update" : "Add"} event page ${slug}.html (from Events Admin web)`,
      content: toBase64(bytes), branch: GH_BRANCH, ...(sha ? { sha } : {})
    });
    return { url: `/${slug}`, updated: !!sha };
  }
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

// ---------- Image compression helpers ----------

// Firestore caps a single document at ~1 MB total, so every image we embed
// has to stay well under that (an event can hold a cover + several day
// photos in one doc).
const IMG_COVER = { maxDim: 1280, maxBytes: 200 * 1024 };
const IMG_SITE = { maxDim: 1600, maxBytes: 320 * 1024 };

// Load a File into an <img> we can draw onto a canvas.
function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("couldn't read image")); };
    img.src = url;
  });
}

// Resize (longest side <= maxDim) and re-encode to a WebP data URL, dialling
// quality - then dimensions - down until the result fits under maxBytes.
// WebP preserves transparency and is far smaller than PNG/JPEG at equal
// quality. The returned string's length is ~its byte cost in Firestore.
async function compressToDataUrl(file, { maxDim = 1280, maxBytes = 200 * 1024 } = {}) {
  const img = await loadImageFromFile(file);
  let dim = maxDim;
  let quality = 0.82;
  const render = () => {
    const scale = Math.min(1, dim / Math.max(img.width, img.height));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    canvas.getContext("2d").drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/webp", quality);
  };
  let out = render();
  while (out.length > maxBytes && quality > 0.4) { quality -= 0.1; out = render(); }
  while (out.length > maxBytes && dim > 480) { dim = Math.round(dim * 0.8); quality = 0.7; out = render(); }
  return out;
}

// Wires a <input type="file"> so picking an image compresses it in-app and
// drops the resulting data URL into `urlInput`, with a live preview and a
// short status message. Reused for the cover image, each itinerary day, and
// the website editor. `opts` (maxDim/maxBytes) sets the size budget.
function wireImageUpload({ fileInput, urlInput, previewImg, statusEl, opts, onDone }) {
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    if (!file.type || !file.type.startsWith("image/")) {
      if (statusEl) statusEl.textContent = "Please choose an image file.";
      fileInput.value = "";
      return;
    }
    if (statusEl) statusEl.textContent = "Processing…";
    fileInput.disabled = true;
    try {
      const dataUrl = await compressToDataUrl(file, opts || {});
      if (urlInput) urlInput.value = dataUrl;
      if (previewImg) { previewImg.src = dataUrl; previewImg.hidden = false; }
      if (statusEl) statusEl.textContent = `Ready ✓ (${Math.round(dataUrl.length / 1024)} KB)`;
      if (typeof onDone === "function") onDone(dataUrl);
    } catch (err) {
      if (statusEl) statusEl.textContent = "Couldn't process image: " + (err.message || err);
    } finally {
      fileInput.disabled = false;
      fileInput.value = "";
    }
  });
}

// ---------- DOM refs ----------
const loginView = document.getElementById("login-view");
const appView = document.getElementById("app-view");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const userEmailEl = document.getElementById("user-email");
const logoutBtn = document.getElementById("logout-btn");

const tabButtons = document.querySelectorAll(".tab-btn");
const tabPanels = document.querySelectorAll(".tab-panel");

const eventsList = document.getElementById("events-list");
const promosList = document.getElementById("promos-list");

const eventModal = document.getElementById("event-modal");
const eventForm = document.getElementById("event-form");
const eventFormError = document.getElementById("event-form-error");
const promoModal = document.getElementById("promo-modal");
const promoForm = document.getElementById("promo-form");
const promoFormError = document.getElementById("promo-form-error");

// ---------- Auth ----------
document.getElementById("forgot-btn").addEventListener("click", async () => {
  const email = document.getElementById("login-email").value.trim();
  const msg = document.getElementById("forgot-msg");
  loginError.hidden = true;
  if (!email) { msg.textContent = "Type your admin email above first, then tap this again."; msg.hidden = false; return; }
  try { await sendPasswordResetEmail(auth, email); } catch (err) { if (err && err.code === "auth/invalid-email") { msg.textContent = "That email address isn't valid."; msg.hidden = false; return; } }
  msg.textContent = "If " + email + " is the admin account, a reset link is on its way. Check the inbox and spam.";
  msg.hidden = false;
});

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    loginError.textContent = "Sign in failed: " + friendlyAuthError(err);
    loginError.hidden = false;
  }
});

logoutBtn.addEventListener("click", () => signOut(auth));

function friendlyAuthError(err) {
  const code = err && err.code ? err.code : "";
  if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) {
    return "invalid email or password.";
  }
  return err.message || "unknown error.";
}

onAuthStateChanged(auth, (user) => {
  if (user) {
    loginView.hidden = true;
    appView.hidden = false;
    userEmailEl.textContent = user.email;
    loadEvents();
    loadPromos();
    loadPhotos();
  } else {
    loginView.hidden = false;
    appView.hidden = true;
  }
});

// ---------- Tabs ----------
tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    tabButtons.forEach((b) => b.classList.remove("active"));
    tabPanels.forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
  });
});

// ================= EVENTS =================

async function loadEvents() {
  eventsList.innerHTML = `<p class="empty-msg">Loading...</p>`;
  try {
    const snap = await getDocs(query(collection(db, "events"), orderBy("startDate", "asc")));
    const events = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderEvents(events);
  } catch (err) {
    eventsList.innerHTML = `<p class="empty-msg">Failed to load events: ${escapeHtml(err.message)}</p>`;
  }
}

function renderEvents(events) {
  if (!events.length) {
    eventsList.innerHTML = `<p class="empty-msg">No events yet. Click "New Event" to add one.</p>`;
    return;
  }
  eventsList.innerHTML = events.map((ev) => {
    const dateStr = ev.startDate && ev.startDate.toDate
      ? ev.startDate.toDate().toLocaleString()
      : "";
    return `
      <div class="data-row" data-id="${ev.id}">
        <div class="data-row-info">
          <div class="data-row-title">${escapeHtml(ev.title || "(untitled)")}</div>
          <div class="data-row-meta">${dateStr}${ev.location ? " &middot; " + escapeHtml(ev.location) : ""} &middot; $${Number(ev.price || 0).toFixed(2)}</div>
        </div>
        <div class="data-row-actions">
          ${ev.pageUrl ? `<span class="badge badge-html" title="Published page ${escapeHtml(ev.pageUrl)}">HTML page</span>` : ""}
          <span class="badge ${ev.active ? "badge-active" : "badge-inactive"}">${ev.active ? "Active" : "Hidden"}</span>
          <button class="btn-secondary event-edit-btn" data-id="${ev.id}">Edit</button>
          <button class="btn-danger event-delete-btn" data-id="${ev.id}">Delete</button>
        </div>
      </div>
    `;
  }).join("");

  eventsList.querySelectorAll(".event-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ev = events.find((e) => e.id === btn.dataset.id);
      if (ev && ev.pageUrl) openHtmlModal(ev); else openEventModal(ev);
    });
  });
  eventsList.querySelectorAll(".event-delete-btn").forEach((btn) => {
    btn.addEventListener("click", () => deleteEvent(btn.dataset.id));
  });
}

function toDatetimeLocalValue(ts) {
  if (!ts || !ts.toDate) return "";
  const d = ts.toDate();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openEventModal(event) {
  eventFormError.hidden = true;
  document.getElementById("event-modal-title").textContent = event ? "Edit Event" : "New Event";
  document.getElementById("event-id").value = event ? event.id : "";
  document.getElementById("event-title").value = event ? event.title || "" : "";
  document.getElementById("event-description").value = event ? event.description || "" : "";
  document.getElementById("event-start").value = event ? toDatetimeLocalValue(event.startDate) : "";
  document.getElementById("event-location").value = event ? event.location || "" : "";
  document.getElementById("event-price").value = event ? event.price || 0 : "";
  document.getElementById("event-capacity").value = event && event.capacity != null ? event.capacity : "";
  document.getElementById("event-image").value = event ? event.imageUrl || "" : "";
  document.getElementById("event-image-status").textContent = "";
  updateImagePreview();
  loadDayRows(event);
  document.getElementById("event-remarks").value = event ? event.remarks || "" : "";
  document.getElementById("event-active").checked = event ? !!event.active : true;
  eventModal.hidden = false;
}

function updateImagePreview() {
  const url = document.getElementById("event-image").value.trim();
  const preview = document.getElementById("event-image-preview");
  if (url) {
    preview.src = url;
    preview.hidden = false;
  } else {
    preview.hidden = true;
  }
}

// ---------- Itinerary day rows ----------

function daysFromEvent(event) {
  if (!event) return [];
  if (Array.isArray(event.days) && event.days.length) return event.days;
  // Back-compat: older events stored a single "itinerary" text block (one
  // line per day) and a separate "galleryImages" list, paired by index.
  const lines = (event.itinerary || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const images = event.galleryImages || [];
  if (!lines.length) return [];
  return lines.map((line, i) => {
    const match = line.match(/^(Day\s*\d+[:\-]?)\s*(.*)$/i);
    return {
      label: match ? match[1].replace(/[:\-]$/, "") : `Day ${i + 1}`,
      text: match ? match[2] : line,
      image: images[i] || ""
    };
  });
}

function dayRowTemplate(day, index) {
  const wrap = document.createElement("div");
  wrap.className = "day-row";
  wrap.innerHTML = `
    <div class="day-row-header">
      <span class="day-row-label">${day.label || "Day " + (index + 1)}</span>
      <button type="button" class="btn-danger day-remove-btn">Remove</button>
    </div>
    <input type="text" class="day-label-input" placeholder="Day label (e.g. Day 1)" value="${escapeHtml(day.label || "Day " + (index + 1))}">
    <input type="text" class="day-image-input" placeholder="Image URL for this day (or use Upload below)" value="${escapeHtml(day.image || "")}">
    <div class="upload-row">
      <input type="file" class="day-image-file" accept="image/*">
      <span class="day-image-status upload-status"></span>
    </div>
    <img class="day-image-preview" ${day.image ? "" : "hidden"} src="${escapeHtml(day.image || "")}">
    <textarea class="day-text-input" rows="2" placeholder="What happens this day...">${escapeHtml(day.text || "")}</textarea>
  `;

  const labelInput = wrap.querySelector(".day-label-input");
  const labelSpan = wrap.querySelector(".day-row-label");
  labelInput.addEventListener("input", () => { labelSpan.textContent = labelInput.value || "Day"; });

  const imageInput = wrap.querySelector(".day-image-input");
  const imagePreview = wrap.querySelector(".day-image-preview");
  imageInput.addEventListener("input", () => {
    const url = imageInput.value.trim();
    if (url) { imagePreview.src = url; imagePreview.hidden = false; }
    else { imagePreview.hidden = true; }
  });
  imagePreview.addEventListener("error", () => { imagePreview.hidden = true; });

  wireImageUpload({
    fileInput: wrap.querySelector(".day-image-file"),
    urlInput: imageInput,
    previewImg: imagePreview,
    statusEl: wrap.querySelector(".day-image-status"),
    opts: IMG_COVER
  });

  wrap.querySelector(".day-remove-btn").addEventListener("click", () => wrap.remove());

  return wrap;
}

function addDayRow(day) {
  const list = document.getElementById("event-days-list");
  list.appendChild(dayRowTemplate(day || { label: "", image: "", text: "" }, list.children.length));
}

function loadDayRows(event) {
  const list = document.getElementById("event-days-list");
  list.innerHTML = "";
  daysFromEvent(event).forEach((day) => addDayRow(day));
}

function collectDayRows() {
  return Array.from(document.querySelectorAll("#event-days-list .day-row")).map((row) => ({
    label: row.querySelector(".day-label-input").value.trim(),
    image: row.querySelector(".day-image-input").value.trim(),
    text: row.querySelector(".day-text-input").value.trim()
  })).filter((d) => d.label || d.image || d.text);
}

document.getElementById("event-add-day-btn").addEventListener("click", () => addDayRow());

document.getElementById("new-event-btn").addEventListener("click", () => openEventModal(null));
document.getElementById("event-image").addEventListener("input", updateImagePreview);
document.getElementById("event-image-preview").addEventListener("error", () => {
  document.getElementById("event-image-preview").hidden = true;
});
wireImageUpload({
  fileInput: document.getElementById("event-image-file"),
  urlInput: document.getElementById("event-image"),
  previewImg: document.getElementById("event-image-preview"),
  statusEl: document.getElementById("event-image-status"),
  opts: IMG_COVER
});
document.getElementById("event-cancel-btn").addEventListener("click", () => { eventModal.hidden = true; });

eventForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  eventFormError.hidden = true;

  const id = document.getElementById("event-id").value;
  const startVal = document.getElementById("event-start").value;
  if (!startVal) {
    eventFormError.textContent = "Please choose a date & time.";
    eventFormError.hidden = false;
    return;
  }

  const payload = {
    title: document.getElementById("event-title").value.trim(),
    description: document.getElementById("event-description").value.trim(),
    location: document.getElementById("event-location").value.trim(),
    startDate: Timestamp.fromDate(new Date(startVal)),
    price: Number(document.getElementById("event-price").value) || 0,
    capacity: document.getElementById("event-capacity").value === "" ? null : Number(document.getElementById("event-capacity").value),
    imageUrl: document.getElementById("event-image").value.trim(),
    days: collectDayRows(),
    remarks: document.getElementById("event-remarks").value.trim(),
    active: document.getElementById("event-active").checked,
    updatedAt: serverTimestamp()
  };

  // Firestore rejects any document over ~1 MB. Embedded photos are by far
  // the biggest part, so catch it here with a friendly message instead of a
  // cryptic write error.
  if (JSON.stringify(payload).length > 950000) {
    eventFormError.textContent = "This event's photos are too large to save together (about 1 MB max per event). Please use fewer images, or smaller ones.";
    eventFormError.hidden = false;
    return;
  }

  try {
    if (id) {
      await updateDoc(doc(db, "events", id), payload);
    } else {
      payload.createdAt = serverTimestamp();
      await addDoc(collection(db, "events"), payload);
    }
    eventModal.hidden = true;
    loadEvents();
  } catch (err) {
    eventFormError.textContent = "Couldn't save event: " + err.message;
    eventFormError.hidden = false;
  }
});

async function deleteEvent(id) {
  if (!confirm("Delete this event? This can't be undone.")) return;
  try {
    await deleteDoc(doc(db, "events", id));
    loadEvents();
  } catch (err) {
    alert("Couldn't delete event: " + err.message);
  }
}

// ================= PROMO CODES =================

async function loadPromos() {
  promosList.innerHTML = `<p class="empty-msg">Loading...</p>`;
  try {
    const snap = await getDocs(collection(db, "promoCodes"));
    const promos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    promos.sort((a, b) => (a.id > b.id ? 1 : -1));
    renderPromos(promos);
  } catch (err) {
    promosList.innerHTML = `<p class="empty-msg">Failed to load promo codes: ${escapeHtml(err.message)}</p>`;
  }
}

function renderPromos(promos) {
  if (!promos.length) {
    promosList.innerHTML = `<p class="empty-msg">No promo codes yet. Click "New Promo Code" to add one.</p>`;
    return;
  }
  promosList.innerHTML = promos.map((p) => {
    const discountLabel = p.discountType === "percent" ? `${p.discountValue}% off` : `$${Number(p.discountValue).toFixed(2)} off`;
    const expiresStr = p.expiresAt && p.expiresAt.toDate ? " &middot; expires " + p.expiresAt.toDate().toLocaleDateString() : "";
    const timesUsed = p.timesUsed || 0;
    const usageStr = p.usageLimit ? ` &middot; used ${timesUsed}/${p.usageLimit}` : (timesUsed ? ` &middot; used ${timesUsed}` : "");

    const dateExpired = p.expiresAt && p.expiresAt.toDate && p.expiresAt.toDate() < new Date();
    const usedUp = p.usageLimit != null && timesUsed >= p.usageLimit;
    let statusLabel, statusClass;
    if (!p.active) { statusLabel = "Stopped"; statusClass = "badge-inactive"; }
    else if (dateExpired || usedUp) { statusLabel = "Expired"; statusClass = "badge-inactive"; }
    else { statusLabel = "Active"; statusClass = "badge-active"; }

    return `
      <div class="data-row" data-id="${p.id}">
        <div class="data-row-info">
          <div class="data-row-title">${escapeHtml(p.id)}</div>
          <div class="data-row-meta">${discountLabel}${expiresStr}${usageStr}</div>
        </div>
        <div class="data-row-actions">
          <span class="badge ${statusClass}">${statusLabel}</span>
          <button class="btn-secondary promo-toggle-btn" data-id="${p.id}" data-active="${p.active}">${p.active ? "Stop" : "Reactivate"}</button>
          <button class="btn-secondary promo-edit-btn" data-id="${p.id}">Edit</button>
          <button class="btn-danger promo-delete-btn" data-id="${p.id}">Delete</button>
        </div>
      </div>
    `;
  }).join("");

  promosList.querySelectorAll(".promo-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => openPromoModal(promos.find((p) => p.id === btn.dataset.id)));
  });
  promosList.querySelectorAll(".promo-delete-btn").forEach((btn) => {
    btn.addEventListener("click", () => deletePromo(btn.dataset.id));
  });
  promosList.querySelectorAll(".promo-toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => togglePromo(btn.dataset.id, btn.dataset.active === "true"));
  });
}

function openPromoModal(promo) {
  promoFormError.hidden = true;
  document.getElementById("promo-modal-title").textContent = promo ? "Edit Promo Code" : "New Promo Code";
  const codeInput = document.getElementById("promo-code");
  document.getElementById("promo-id").value = promo ? promo.id : "";
  codeInput.value = promo ? promo.id : "";
  codeInput.disabled = !!promo; // code is the doc ID - can't change on edit
  document.getElementById("promo-type").value = promo ? promo.discountType || "percent" : "percent";
  document.getElementById("promo-value").value = promo ? promo.discountValue || "" : "";
  document.getElementById("promo-expires").value = promo && promo.expiresAt && promo.expiresAt.toDate
    ? promo.expiresAt.toDate().toISOString().slice(0, 10)
    : "";
  document.getElementById("promo-limit").value = promo && promo.usageLimit != null ? promo.usageLimit : "";
  document.getElementById("promo-active").checked = promo ? !!promo.active : true;
  promoModal.hidden = false;
}

document.getElementById("new-promo-btn").addEventListener("click", () => openPromoModal(null));
document.getElementById("promo-cancel-btn").addEventListener("click", () => { promoModal.hidden = true; });

promoForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  console.log("[promo-form] submit fired");
  promoFormError.hidden = true;

  const existingId = document.getElementById("promo-id").value;
  const code = document.getElementById("promo-code").value.trim().toUpperCase();
  if (!code) {
    promoFormError.textContent = "Please enter a code.";
    promoFormError.hidden = false;
    return;
  }

  const expiresVal = document.getElementById("promo-expires").value;
  const payload = {
    discountType: document.getElementById("promo-type").value,
    discountValue: Number(document.getElementById("promo-value").value) || 0,
    expiresAt: expiresVal ? Timestamp.fromDate(new Date(expiresVal + "T23:59:59")) : null,
    usageLimit: document.getElementById("promo-limit").value === "" ? null : Number(document.getElementById("promo-limit").value),
    active: document.getElementById("promo-active").checked,
    updatedAt: serverTimestamp()
  };

  console.log("[promo-form] saving...", { existingId, code, payload });
  try {
    if (existingId) {
      await updateDoc(doc(db, "promoCodes", existingId), payload);
    } else {
      payload.timesUsed = 0;
      payload.createdAt = serverTimestamp();
      await setDocSafe(code, payload);
    }
    console.log("[promo-form] saved ok");
    promoModal.hidden = true;
    loadPromos();
  } catch (err) {
    console.error("[promo-form] save failed", err);
    promoFormError.textContent = "Couldn't save promo code: " + err.message;
    promoFormError.hidden = false;
  }
});

window.addEventListener("unhandledrejection", (e) => {
  console.error("[unhandled rejection]", e.reason);
});

async function setDocSafe(code, payload) {
  const ref = doc(db, "promoCodes", code);
  const existing = await getDoc(ref);
  if (existing.exists()) {
    throw new Error(`Code "${code}" already exists.`);
  }
  await setDoc(ref, payload);
}

async function togglePromo(id, currentlyActive) {
  try {
    await updateDoc(doc(db, "promoCodes", id), { active: !currentlyActive, updatedAt: serverTimestamp() });
    loadPromos();
  } catch (err) {
    alert("Couldn't update promo code: " + err.message);
  }
}

async function deletePromo(id) {
  if (!confirm(`Delete promo code "${id}"? This can't be undone.`)) return;
  try {
    await deleteDoc(doc(db, "promoCodes", id));
    loadPromos();
  } catch (err) {
    alert("Couldn't delete promo code: " + err.message);
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}

// ================= PHOTOS (website city photos + traveller gallery) =================
// Each photo is its own document so no single document gets near Firestore's
// 1 MB limit:  siteContent/media_<id> = { thumb, full }  (compressed WebP data URLs)
// and one small index document lists them all:
//   siteContent/media = { items: [{ id, group, role: "cover"|"gallery", caption, order }] }
// group is "home" (homepage traveller gallery) or a destination slug.
// The public site (js/kt.js) reads these; siteContent is already publicly
// readable and only the signed-in admin can write to it.

const IMG_PHOTO_FULL = { maxDim: 1600, maxBytes: 300 * 1024 };
const IMG_PHOTO_THUMB = { maxDim: 800, maxBytes: 70 * 1024 };
const PHOTO_GROUP_LABELS = {
  home: "Homepage – Our travellers", giza: "Giza", luxor: "Luxor", aswan: "Aswan", cairo: "Cairo",
  siwa: "Siwa", faiyum: "Faiyum", dahab: "Dahab", "white-desert": "The White Desert"
};

const photosSelect = document.getElementById("photos-group-select");
const photosGrid = document.getElementById("photos-grid");
const photosError = document.getElementById("photos-error");
const photosCoverBlock = document.getElementById("photos-cover-block");
const photosCoverCurrent = document.getElementById("photos-cover-current");
const photosCoverRemove = document.getElementById("photos-cover-remove");
const photosCoverFile = document.getElementById("photos-cover-file");
const photosCoverStatus = document.getElementById("photos-cover-status");
const photosGalleryFiles = document.getElementById("photos-gallery-files");
const photosGalleryStatus = document.getElementById("photos-gallery-status");

let mediaItems = [];          // the index, as last loaded/saved
const thumbCache = {};        // id -> thumb data URL

function photosShowError(msg) { photosError.textContent = msg; photosError.hidden = !msg; }
function newPhotoId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

async function readMediaIndex() {
  const snap = await getDoc(doc(db, "siteContent", "media"));
  const items = snap.exists() && Array.isArray(snap.data().items) ? snap.data().items : [];
  return items.filter((it) => it && it.id && it.group);
}
async function writeMediaIndex(items) {
  await setDoc(doc(db, "siteContent", "media"), { items, updatedAt: serverTimestamp() });
  mediaItems = items;
}
function groupItems(group, role) {
  return mediaItems.filter((it) => it.group === group && it.role === role).sort((a, b) => (a.order || 0) - (b.order || 0));
}
async function thumbFor(id) {
  if (thumbCache[id]) return thumbCache[id];
  const snap = await getDoc(doc(db, "siteContent", "media_" + id));
  const t = snap.exists() ? (snap.data().thumb || snap.data().full || "") : "";
  thumbCache[id] = t;
  return t;
}

async function loadPhotos() {
  photosShowError("");
  try {
    mediaItems = await readMediaIndex();
    await renderPhotos();
  } catch (err) {
    photosShowError("Couldn't load photos: " + err.message);
  }
}

async function renderPhotos() {
  const group = photosSelect.value;
  const isHome = group === "home";
  photosCoverBlock.hidden = isHome;
  document.getElementById("photos-gallery-title").textContent = isHome ? "Our travellers gallery" : PHOTO_GROUP_LABELS[group] + " gallery";
  document.getElementById("photos-hint").textContent = isHome
    ? "Photos of your travellers on the homepage. The section stays hidden on the website until you add at least one photo."
    : "Photos for the " + PHOTO_GROUP_LABELS[group] + " page. The gallery section appears on the website once it has photos.";

  // Cover
  if (!isHome) {
    const cover = groupItems(group, "cover")[0];
    photosCoverRemove.hidden = !cover;
    if (cover) {
      photosCoverCurrent.textContent = "";
      photosCoverCurrent.style.backgroundImage = `url("${await thumbFor(cover.id)}")`;
    } else {
      photosCoverCurrent.style.backgroundImage = "";
      photosCoverCurrent.textContent = "Using the website's default photo";
    }
  }

  // Gallery
  const list = groupItems(group, "gallery");
  if (!list.length) {
    photosGrid.innerHTML = `<p class="photos-empty">No photos yet. Use the button above to add some.</p>`;
    return;
  }
  photosGrid.innerHTML = list.map((it, i) => `
    <div class="photo-card" data-id="${escapeHtml(it.id)}">
      <img alt="">
      <input type="text" class="photo-caption" value="${escapeHtml(it.caption || "")}" placeholder="Caption (optional)" maxlength="120">
      <div class="photo-card-actions">
        <div class="order-btns">
          <button type="button" class="btn-secondary photo-up" ${i === 0 ? "disabled" : ""} title="Move earlier">&#8592;</button>
          <button type="button" class="btn-secondary photo-down" ${i === list.length - 1 ? "disabled" : ""} title="Move later">&#8594;</button>
        </div>
        <button type="button" class="btn-danger photo-delete">Delete</button>
      </div>
    </div>`).join("");
  for (const card of photosGrid.querySelectorAll(".photo-card")) {
    thumbFor(card.dataset.id).then((t) => { card.querySelector("img").src = t; });
  }
}

photosSelect.addEventListener("change", () => {
  photosShowError("");
  photosGalleryStatus.textContent = "";
  photosCoverStatus.textContent = "";
  renderPhotos();
});

// Make one photo document from a File, then return its id.
async function savePhotoFile(file) {
  if (!file.type || !file.type.startsWith("image/")) throw new Error(`"${file.name}" isn't an image.`);
  const [full, thumb] = await Promise.all([compressToDataUrl(file, IMG_PHOTO_FULL), compressToDataUrl(file, IMG_PHOTO_THUMB)]);
  const id = newPhotoId();
  await setDoc(doc(db, "siteContent", "media_" + id), { full, thumb, name: file.name || "", createdAt: serverTimestamp() });
  thumbCache[id] = thumb;
  return id;
}

photosGalleryFiles.addEventListener("change", async () => {
  const files = Array.from(photosGalleryFiles.files || []);
  if (!files.length) return;
  const group = photosSelect.value;
  photosShowError("");
  photosGalleryFiles.disabled = true;
  let done = 0;
  try {
    const items = await readMediaIndex();
    let order = items.filter((it) => it.group === group && it.role === "gallery").reduce((m, it) => Math.max(m, it.order || 0), 0);
    for (const file of files) {
      photosGalleryStatus.textContent = `Uploading ${done + 1} of ${files.length}…`;
      const id = await savePhotoFile(file);
      items.push({ id, group, role: "gallery", caption: "", order: ++order });
      await writeMediaIndex(items);   // save after each photo so nothing is lost if one fails
      done++;
    }
    photosGalleryStatus.textContent = `Added ${done} photo${done === 1 ? "" : "s"} ✓`;
  } catch (err) {
    photosShowError(`Stopped after ${done} photo(s): ` + err.message);
    photosGalleryStatus.textContent = "";
  } finally {
    photosGalleryFiles.disabled = false;
    photosGalleryFiles.value = "";
    renderPhotos();
  }
});

photosCoverFile.addEventListener("change", async () => {
  const file = photosCoverFile.files && photosCoverFile.files[0];
  if (!file) return;
  const group = photosSelect.value;
  photosShowError("");
  photosCoverFile.disabled = true;
  photosCoverStatus.textContent = "Uploading…";
  try {
    const id = await savePhotoFile(file);
    const items = await readMediaIndex();
    const old = items.filter((it) => it.group === group && it.role === "cover");
    const next = items.filter((it) => !(it.group === group && it.role === "cover"));
    next.push({ id, group, role: "cover", caption: "", order: 0 });
    await writeMediaIndex(next);
    for (const o of old) await deleteDoc(doc(db, "siteContent", "media_" + o.id)).catch(() => {});
    photosCoverStatus.textContent = "Saved ✓ — live on the website";
  } catch (err) {
    photosShowError("Couldn't save the photo: " + err.message);
    photosCoverStatus.textContent = "";
  } finally {
    photosCoverFile.disabled = false;
    photosCoverFile.value = "";
    renderPhotos();
  }
});

photosCoverRemove.addEventListener("click", async () => {
  const group = photosSelect.value;
  if (!confirm(`Remove the main photo for ${PHOTO_GROUP_LABELS[group]}? The website goes back to its default photo.`)) return;
  try {
    const items = await readMediaIndex();
    const old = items.filter((it) => it.group === group && it.role === "cover");
    await writeMediaIndex(items.filter((it) => !(it.group === group && it.role === "cover")));
    for (const o of old) await deleteDoc(doc(db, "siteContent", "media_" + o.id)).catch(() => {});
    photosCoverStatus.textContent = "";
  } catch (err) { photosShowError("Couldn't remove: " + err.message); }
  renderPhotos();
});

// Caption edits save when you leave the field (or press Enter).
photosGrid.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.classList.contains("photo-caption")) e.target.blur(); });
photosGrid.addEventListener("focusout", async (e) => {
  if (!e.target.classList.contains("photo-caption")) return;
  const card = e.target.closest(".photo-card");
  const id = card.dataset.id, caption = e.target.value.trim();
  const current = mediaItems.find((it) => it.id === id);
  if (!current || (current.caption || "") === caption) return;
  card.classList.add("saving");
  try {
    const items = await readMediaIndex();
    const it = items.find((x) => x.id === id);
    if (it) { it.caption = caption; await writeMediaIndex(items); }
  } catch (err) { photosShowError("Couldn't save caption: " + err.message); }
  card.classList.remove("saving");
});

photosGrid.addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const card = btn.closest(".photo-card");
  const id = card.dataset.id;
  const group = photosSelect.value;
  photosShowError("");
  try {
    if (btn.classList.contains("photo-delete")) {
      if (!confirm("Delete this photo from the website? This can't be undone.")) return;
      card.classList.add("saving");
      const items = await readMediaIndex();
      await writeMediaIndex(items.filter((it) => it.id !== id));
      await deleteDoc(doc(db, "siteContent", "media_" + id)).catch(() => {});
      delete thumbCache[id];
    } else if (btn.classList.contains("photo-up") || btn.classList.contains("photo-down")) {
      card.classList.add("saving");
      const items = await readMediaIndex();
      const list = items.filter((it) => it.group === group && it.role === "gallery").sort((a, b) => (a.order || 0) - (b.order || 0));
      const i = list.findIndex((it) => it.id === id);
      const j = btn.classList.contains("photo-up") ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
      list.forEach((it, k) => { it.order = k + 1; });
      await writeMediaIndex(items);
    } else return;
  } catch (err) {
    photosShowError("Couldn't update: " + err.message);
  }
  renderPhotos();
});

// ================= WEBSITE EDITOR =================

const websiteWebview = document.getElementById("website-webview");
const websitePageSelect = document.getElementById("website-page-select");
const websiteEditPanel = document.getElementById("website-edit-panel");
const websiteEditEmpty = document.getElementById("website-edit-empty");
const websiteEditTitle = document.getElementById("website-edit-title");
const websiteEditValue = document.getElementById("website-edit-value");
const websiteEditPreview = document.getElementById("website-edit-preview");
const websiteEditWidthRow = document.getElementById("website-edit-width-row");
const websiteEditWidth = document.getElementById("website-edit-width");
const websiteEditError = document.getElementById("website-edit-error");
const websiteEditUploadRow = document.getElementById("website-edit-upload-row");

wireImageUpload({
  fileInput: document.getElementById("website-edit-file"),
  urlInput: websiteEditValue,
  previewImg: websiteEditPreview,
  statusEl: document.getElementById("website-edit-upload-status"),
  opts: IMG_SITE
});

let currentEditKey = null;
let currentEditType = "text";

function humanizeKey(key) {
  const part = key.includes(".") ? key.split(".").slice(1).join(" ") : key;
  return part.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function loadWebviewPage() {
  const pageId = websitePageSelect.value;
  websiteWebview.src = "../" + pageId + ".html";
  websiteEditPanel.hidden = true;
  websiteEditEmpty.hidden = false;
  currentEditKey = null;
}

websitePageSelect.addEventListener("change", loadWebviewPage);

// The preview is the live site on the same domain, so we can wire up the
// click-to-edit outlines directly (replaces the desktop app's webview preload).
websiteWebview.addEventListener("load", () => {
  let d; try { d = websiteWebview.contentDocument; } catch { return; }
  if (!d || !d.head) return;
  const style = d.createElement("style");
  style.textContent = "[data-edit]{outline:2px dashed transparent;cursor:pointer;transition:outline-color .15s ease}[data-edit]:hover{outline-color:#FFCB36;outline-offset:2px}";
  d.head.appendChild(style);
  d.addEventListener("click", (ev) => {
    const el = ev.target.closest("[data-edit]");
    if (!el) return;
    ev.preventDefault(); ev.stopPropagation();
    const isImage = el.tagName === "IMG";
    websiteWebview.dispatchEvent(Object.assign(new Event("ipc-message"), { channel: "edit-click", args: [{
      key: el.getAttribute("data-edit"),
      value: isImage ? el.src : el.textContent.trim(),
      width: isImage ? (el.style.width || el.getAttribute("width") || "") : "",
      type: isImage ? "image" : "text"
    }] }));
  }, true);
});

websiteWebview.addEventListener("ipc-message", (e) => {
  if (e.channel !== "edit-click") return;
  const { key, value, width, type } = e.args[0];

  currentEditKey = key;
  currentEditType = type;
  websiteEditError.hidden = true;
  websiteEditTitle.textContent = "Edit: " + humanizeKey(key) + (type === "image" ? " (image)" : "");
  websiteEditValue.value = value;

  if (type === "image") {
    websiteEditPreview.src = value;
    websiteEditPreview.hidden = false;
    websiteEditWidthRow.hidden = false;
    websiteEditWidth.value = width || "";
    websiteEditUploadRow.hidden = false;
    document.getElementById("website-edit-upload-status").textContent = "";
  } else {
    websiteEditPreview.hidden = true;
    websiteEditWidthRow.hidden = true;
    websiteEditUploadRow.hidden = true;
  }

  websiteEditEmpty.hidden = true;
  websiteEditPanel.hidden = false;
});

websiteEditValue.addEventListener("input", () => {
  if (currentEditType === "image") websiteEditPreview.src = websiteEditValue.value.trim();
});

document.getElementById("website-edit-cancel").addEventListener("click", () => {
  websiteEditPanel.hidden = true;
  websiteEditEmpty.hidden = false;
  currentEditKey = null;
});

document.getElementById("website-edit-save").addEventListener("click", async () => {
  if (!currentEditKey) return;
  const pageId = websitePageSelect.value;
  const newValue = websiteEditValue.value;
  const newWidth = websiteEditWidth.value.trim();
  const isImage = currentEditType === "image";
  const saveBtn = document.getElementById("website-edit-save");
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving…";

  try {
    const payload = { [currentEditKey]: newValue };
    if (isImage) payload[currentEditKey + "__width"] = newWidth;
    await setDoc(doc(db, "siteContent", pageId), payload, { merge: true });

    // Reflect the change immediately in the preview without a full reload.
    try {
      websiteWebview.contentDocument.querySelectorAll("[data-edit]").forEach((el) => {
        if (el.getAttribute("data-edit") !== currentEditKey) return;
        if (el.tagName === "IMG") { el.removeAttribute("srcset"); el.src = newValue; el.style.width = newWidth; }
        else el.textContent = newValue;
      });
    } catch {}
    websiteEditPanel.hidden = true;
    websiteEditEmpty.hidden = false;
    currentEditKey = null;
  } catch (err) {
    websiteEditError.textContent = "Couldn't save: " + err.message;
    websiteEditError.hidden = false;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save";
  }
});

// Load the Home page preview once the dashboard is ready to show it.
document.querySelector('[data-tab="website"]').addEventListener("click", () => {
  if (!websiteWebview.getAttribute("src")) loadWebviewPage();
}, { once: true });


// ================= HTML EVENT PAGES =================
// "Upload HTML Event": publishes a finished HTML page (built elsewhere) to
// the website's GitHub repo as <slug>.html, then saves an event document
// with pageUrl = "/<slug>" so the public events page shows a card that
// links straight to it instead of the built-in event-detail page.

const htmlModal = document.getElementById("html-modal");
const htmlForm = document.getElementById("html-form");
const htmlError = document.getElementById("html-form-error");
const htmlProgress = document.getElementById("html-form-progress");
const htmlFileInput = document.getElementById("html-file");
const htmlFileStatus = document.getElementById("html-file-status");
const htmlSubmitBtn = document.getElementById("html-submit-btn");
let htmlFileBytes = null;

function slugify(str) {
  return String(str || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\.html?$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function showHtmlError(msg) { htmlError.textContent = msg; htmlError.hidden = false; htmlProgress.hidden = true; }
function showHtmlProgress(msg) { htmlProgress.textContent = msg; htmlProgress.hidden = false; }

function updateHtmlImagePreview() {
  const url = document.getElementById("html-image").value.trim();
  const preview = document.getElementById("html-image-preview");
  if (url) { preview.src = url; preview.hidden = false; } else { preview.hidden = true; }
}

function openHtmlModal(event) {
  htmlError.hidden = true; htmlProgress.hidden = true;
  htmlFileBytes = null; htmlFileInput.value = "";
  htmlSubmitBtn.disabled = false;
  document.getElementById("html-modal-title").textContent = event ? "Edit HTML Event" : "Upload HTML Event";
  htmlFileStatus.textContent = event ? `Current page: ${event.pageUrl}. Choose a file only if you want to replace it.` : "";
  document.getElementById("html-event-id").value = event ? event.id : "";
  const slugInput = document.getElementById("html-slug");
  slugInput.value = event ? String(event.pageUrl || "").replace(/^\//, "") : "";
  slugInput.disabled = !!event; // changing the link would break shared URLs
  document.getElementById("html-title").value = event ? event.title || "" : "";
  document.getElementById("html-description").value = event ? event.description || "" : "";
  document.getElementById("html-start").value = event ? toDatetimeLocalValue(event.startDate) : "";
  document.getElementById("html-location").value = event ? event.location || "" : "";
  document.getElementById("html-price").value = event ? event.price || 0 : "";
  document.getElementById("html-image").value = event ? event.imageUrl || "" : "";
  document.getElementById("html-image-status").textContent = "";
  updateHtmlImagePreview();
  document.getElementById("html-active").checked = event ? !!event.active : true;
  htmlModal.hidden = false;
}

htmlFileInput.addEventListener("change", async () => {
  const file = htmlFileInput.files && htmlFileInput.files[0];
  htmlFileBytes = null;
  if (!file) return;
  if (!/\.html?$/i.test(file.name)) { htmlFileStatus.textContent = "Please choose an .html file."; htmlFileInput.value = ""; return; }
  const buf = await file.arrayBuffer();
  htmlFileBytes = new Uint8Array(buf);
  htmlFileStatus.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB ✓`;
  // Pre-fill from the file: link from the file name, title from <title>.
  const slugInput = document.getElementById("html-slug");
  if (!slugInput.disabled && !slugInput.value) slugInput.value = slugify(file.name);
  const titleInput = document.getElementById("html-title");
  if (!titleInput.value) {
    const head = new TextDecoder().decode(htmlFileBytes.slice(0, 20000));
    const m = head.match(/<title>([\s\S]*?)<\/title>/i);
    if (m) {
      const t = document.createElement("textarea"); t.innerHTML = m[1];
      titleInput.value = t.value.split("|")[0].trim();
    }
  }
});

document.getElementById("html-slug").addEventListener("blur", (e) => { e.target.value = slugify(e.target.value); });
document.getElementById("upload-html-btn").addEventListener("click", () => openHtmlModal(null));
document.getElementById("html-cancel-btn").addEventListener("click", () => { htmlModal.hidden = true; });
document.getElementById("html-image").addEventListener("input", updateHtmlImagePreview);
document.getElementById("html-image-preview").addEventListener("error", () => {
  document.getElementById("html-image-preview").hidden = true;
});
wireImageUpload({
  fileInput: document.getElementById("html-image-file"),
  urlInput: document.getElementById("html-image"),
  previewImg: document.getElementById("html-image-preview"),
  statusEl: document.getElementById("html-image-status"),
  opts: IMG_COVER
});

htmlForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  htmlError.hidden = true;
  const id = document.getElementById("html-event-id").value;
  const slug = slugify(document.getElementById("html-slug").value);
  const startVal = document.getElementById("html-start").value;

  if (!id && !htmlFileBytes) return showHtmlError("Please choose the HTML file.");
  if (!slug) return showHtmlError("Please enter the page link (e.g. egypt-2027).");
  if (!startVal) return showHtmlError("Please choose the start date.");

  htmlSubmitBtn.disabled = true;
  try {
    if (htmlFileBytes) {
      const status = await window.githubAPI.status();
      if (!status.hasToken) { htmlSubmitBtn.disabled = false; return showHtmlError("Add your GitHub token first (GitHub settings button)."); }
      if (!id) {
        showHtmlProgress("Checking the website…");
        const exists = await window.githubAPI.pageExists(slug);
        if (exists && !confirm(`A page already exists at kemetiantours.com/${slug}. Replace it with this file?`)) {
          htmlSubmitBtn.disabled = false; htmlProgress.hidden = true; return;
        }
      }
      showHtmlProgress("Uploading the page to the website…");
      await window.githubAPI.uploadPage(slug, htmlFileBytes);
    }

    showHtmlProgress("Adding the event card…");
    const payload = {
      title: document.getElementById("html-title").value.trim(),
      description: document.getElementById("html-description").value.trim(),
      location: document.getElementById("html-location").value.trim(),
      startDate: Timestamp.fromDate(new Date(startVal)),
      price: Number(document.getElementById("html-price").value) || 0,
      imageUrl: document.getElementById("html-image").value.trim(),
      pageUrl: "/" + slug,
      active: document.getElementById("html-active").checked,
      updatedAt: serverTimestamp()
    };
    if (JSON.stringify(payload).length > 950000) throw new Error("The card image is too large. Please use a smaller photo.");
    if (id) await updateDoc(doc(db, "events", id), payload);
    else { payload.createdAt = serverTimestamp(); await addDoc(collection(db, "events"), payload); }

    htmlModal.hidden = true;
    loadEvents();
    alert(htmlFileBytes
      ? `Published ✓\n\nThe page will be live at kemetiantours.com/${slug} in about 1–2 minutes (GitHub Pages needs a moment to update).`
      : "Event card updated ✓");
  } catch (err) {
    showHtmlError("Couldn't publish: " + (err && err.message ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : err));
  } finally {
    htmlSubmitBtn.disabled = false;
  }
});

// ---------- GitHub settings ----------
const ghModal = document.getElementById("gh-modal");
const ghError = document.getElementById("gh-form-error");
function cleanIpcError(err) {
  return (err && err.message ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}
async function refreshGhStatus() {
  const s = await window.githubAPI.status();
  document.getElementById("gh-repo-name").textContent = s.repo;
  document.getElementById("gh-status-line").textContent = s.hasToken ? "✓ A token is saved and working." : "No token saved yet.";
  document.getElementById("gh-clear-btn").hidden = !s.hasToken;
}
document.getElementById("gh-settings-btn").addEventListener("click", async () => {
  ghError.hidden = true; document.getElementById("gh-token").value = "";
  await refreshGhStatus(); ghModal.hidden = false;
});
document.getElementById("gh-cancel-btn").addEventListener("click", () => { ghModal.hidden = true; });
document.getElementById("gh-clear-btn").addEventListener("click", async () => {
  if (!confirm("Remove the saved GitHub token from this computer?")) return;
  await window.githubAPI.clearToken(); await refreshGhStatus();
});
document.getElementById("gh-form").addEventListener("submit", async (e) => {
  e.preventDefault(); ghError.hidden = true;
  const btn = document.getElementById("gh-save-btn"); btn.disabled = true; btn.textContent = "Checking…";
  try {
    await window.githubAPI.saveToken(document.getElementById("gh-token").value);
    document.getElementById("gh-token").value = "";
    await refreshGhStatus();
  } catch (err) {
    ghError.textContent = cleanIpcError(err); ghError.hidden = false;
  } finally { btn.disabled = false; btn.textContent = "Save token"; }
});
