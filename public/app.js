// plankit frontend — vanilla JS single-page app.
//
// State is trivial: we're either on the home view (list of folders) or inside
// one folder (its items). The composer at the top adds text or files to a
// folder. Everything talks to the /api/* endpoints; auth is a cookie the
// browser sends automatically, so we just watch for 401s.

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const k of kids) node.append(k);
  return node;
};

const THUMB_MAX = 480; // px, longest edge of generated thumbnails
const FILE_ICONS = {
  pdf: "📄", zip: "🗜️", doc: "📝", txt: "📄", csv: "📊", xls: "📊",
  mp3: "🎵", wav: "🎵", mp4: "🎬", mov: "🎬", default: "📎",
};

// When a folder modal is open, openFolderId/Name are set; otherwise null (home).
let state = { openFolderId: null, openFolderName: null };

// ── API helpers ──────────────────────────────────────────────────────────────

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 401) {
    showLogin();
    throw new Error("unauthenticated");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ── Toasts ─────────────────────────────────────────────────────────────────

function toast(msg, isError = false) {
  const t = el("div", { className: "toast" + (isError ? " err" : ""), textContent: msg });
  $("#toasts").append(t);
  setTimeout(() => {
    t.style.opacity = "0";
    setTimeout(() => t.remove(), 250);
  }, isError ? 4000 : 2200);
}

// ── Auth ─────────────────────────────────────────────────────────────────────

function showLogin() {
  $("#app").classList.add("hidden");
  $("#login").classList.remove("hidden");
  $("#password").focus();
}
function showApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = $("#login-error");
  errBox.classList.add("hidden");
  try {
    await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: $("#password").value }),
    });
    $("#password").value = "";
    showApp();
    loadHome();
  } catch (err) {
    errBox.textContent = err.message === "unauthenticated" ? "Incorrect password" : err.message;
    errBox.classList.remove("hidden");
  }
});

$("#logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// ── Navigation ─────────────────────────────────────────────────────────────

$("#brand-home").addEventListener("click", closeFolder);
$("#modal-close").addEventListener("click", closeFolder);
$("#folder-modal").addEventListener("click", (e) => {
  if (e.target.id === "folder-modal") closeFolder(); // click the backdrop, not the card
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#folder-modal").classList.contains("hidden")) closeFolder();
});

// Open a folder in the large modal.
async function openFolder(id, name) {
  state.openFolderId = id;
  state.openFolderName = name;
  $("#modal-title").textContent = name;
  $("#modal-text").value = "";
  $("#modal-body").innerHTML = "";
  $("#folder-modal").classList.remove("hidden");
  await loadFolder(id);
}

function closeFolder() {
  $("#folder-modal").classList.add("hidden");
  state.openFolderId = null;
  state.openFolderName = null;
  loadHome(); // refresh folder grid (counts may have changed)
}

// ── Home view (folders) ──────────────────────────────────────────────────────

async function loadHome() {
  const view = $("#view");
  view.innerHTML = "";
  let data;
  try {
    data = await api("/api/folders");
  } catch {
    return;
  }
  refreshFolderDatalist(data.folders);

  view.append(
    el("div", { className: "section-title" }, el("h2", { textContent: "Folders" }))
  );

  if (!data.folders.length) {
    view.append(
      el("div", {
        className: "empty",
        textContent: "Nothing here yet. Type a folder name above and add some text or drop a file.",
      })
    );
    return;
  }

  const grid = el("div", { className: "grid-folders" });
  for (const f of data.folders) {
    const card = el(
      "div",
      { className: "folder-card" },
      el("div", { className: "ficon", textContent: "📁" }),
      el("div", { className: "fname", textContent: f.name }),
      el("div", {
        className: "fmeta",
        textContent: `${f.item_count} item${f.item_count === 1 ? "" : "s"}`,
      })
    );
    const tools = el("div", { className: "folder-tools" });
    const del = el("button", { className: "icon-btn", title: "Delete folder", textContent: "🗑" });
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete folder "${f.name}" and everything in it?`)) return;
      try {
        await api(`/api/folders/${f.id}`, { method: "DELETE" });
        toast("Folder deleted");
        loadHome();
      } catch (err) {
        toast(err.message, true);
      }
    });
    tools.append(del);
    card.append(tools);
    card.addEventListener("click", () => openFolder(f.id, f.name));
    grid.append(card);
  }
  view.append(grid);
}

function refreshFolderDatalist(folders) {
  const list = $("#folder-list");
  list.innerHTML = "";
  for (const f of folders) list.append(el("option", { value: f.name }));
}

// ── Folder view (items) ──────────────────────────────────────────────────────

async function loadFolder(id) {
  const body = $("#modal-body");
  body.innerHTML = "";
  let data;
  try {
    data = await api(`/api/folders/${id}/items`);
  } catch {
    return;
  }

  body.append(
    el("div", { className: "section-title" }, el("h2", { textContent: `${data.items.length} item${data.items.length === 1 ? "" : "s"}` }))
  );

  if (!data.items.length) {
    body.append(el("div", { className: "empty", textContent: "Empty folder. Add text above or drop files here." }));
    return;
  }

  const grid = el("div", { className: "grid-items" });
  for (const item of data.items) grid.append(renderItem(item));
  body.append(grid);
}

function renderItem(item) {
  const card = el("div", { className: "card" });
  const tools = el("div", { className: "card-tools" });

  if (item.type === "text") {
    card.className = "card card--text"; // full-width, collapsible text block

    // Header: caret + name. Clicking it collapses/expands the body.
    const caret = el("span", { className: "caret", textContent: "▾" });
    const titleEl = el("div", { className: "text-title", textContent: textTitle(item) });
    const head = el("div", { className: "text-head" }, caret, titleEl);
    head.addEventListener("click", () => card.classList.toggle("collapsed"));

    const body = el("div", { className: "text-body", textContent: item.text_content });
    const meta = el("div", { className: "meta" }, el("span", { className: "name", textContent: when(item.created_at) }));

    card.append(head, body, meta);

    // Edit: name + content, with Save / Cancel.
    const edit = el("button", { className: "icon-btn edit", title: "Edit", textContent: "✎" });
    edit.addEventListener("click", (e) => {
      e.stopPropagation();
      enterTextEdit(card, item);
    });
    const copy = el("button", { className: "icon-btn copy", title: "Copy", textContent: "⧉" });
    copy.addEventListener("click", async (e) => {
      e.stopPropagation();
      try { await navigator.clipboard.writeText(item.text_content); toast("Copied"); }
      catch { toast("Could not copy", true); }
    });
    tools.append(edit, copy);
  } else {
    const isImage = (item.mime_type || "").startsWith("image/");
    if (isImage && item.thumb_key) {
      const img = el("img", { className: "thumb", src: `/api/thumbs/${item.id}`, alt: item.filename, loading: "lazy" });
      img.addEventListener("click", () => openLightbox(`/api/files/${item.id}`));
      card.append(img);
    } else {
      const face = el("div", { className: "file-face", textContent: iconFor(item.filename) });
      face.addEventListener("click", () => downloadFile(item.id));
      card.append(face);
    }
    card.append(
      el(
        "div",
        { className: "meta" },
        el("span", { className: "name", title: item.filename, textContent: item.filename }),
        el("span", { textContent: humanSize(item.size_bytes) })
      )
    );
  }

  const del = el("button", { className: "icon-btn", title: "Delete", textContent: "🗑" });
  del.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!confirm("Delete this item?")) return;
    try {
      await api(`/api/items/${item.id}`, { method: "DELETE" });
      card.remove();
      toast("Deleted");
    } catch (err) {
      toast(err.message, true);
    }
  });
  tools.append(del);
  card.append(tools);
  return card;
}

// The header label for a text note: its name, else the first line, else "Untitled".
function textTitle(item) {
  const name = (item.title || "").trim();
  if (name) return name;
  const firstLine = (item.text_content || "").split("\n").find((l) => l.trim());
  return firstLine ? firstLine.trim().slice(0, 80) : "Untitled note";
}

// Turn a text card into an inline editor for its name and content.
function enterTextEdit(card, item) {
  card.classList.remove("collapsed");
  card.innerHTML = "";

  const nameInput = el("input", {
    className: "text-name-input",
    type: "text",
    value: item.title || "",
    placeholder: "Name (optional)",
  });
  const textArea = el("textarea", { className: "text-edit" });
  textArea.value = item.text_content || "";

  const save = el("button", { className: "btn btn--accent", textContent: "Save" });
  const cancel = el("button", { className: "btn btn--ghost", textContent: "Cancel" });
  const actions = el("div", { className: "edit-actions" }, cancel, save);

  card.append(el("div", { className: "text-editor" }, nameInput, textArea, actions));
  textArea.focus();

  cancel.addEventListener("click", () => refreshCurrentView());
  save.addEventListener("click", async () => {
    if (!textArea.value.trim()) return toast("Text can't be empty", true);
    try {
      await api(`/api/items/${item.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: nameInput.value, text: textArea.value }),
      });
      toast("Saved");
      await refreshCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });
  // Ctrl/Cmd+Enter to save, Esc to cancel — without bubbling to the modal's Esc handler.
  textArea.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") save.click();
    if (e.key === "Escape") { e.stopPropagation(); cancel.click(); }
  });
}

function downloadFile(id) {
  const a = el("a", { href: `/api/files/${id}?download`, download: "" });
  document.body.append(a);
  a.click();
  a.remove();
}

// ── Composer: add text + upload files ────────────────────────────────────────

function currentFolderName() {
  return (state.openFolderId ? state.openFolderName : $("#composer-folder").value).trim();
}

// The active text box is the modal's when a folder is open, else the top one.
function activeTextarea() {
  return state.openFolderId ? $("#modal-text") : $("#composer-text");
}

$("#add-text-btn").addEventListener("click", addText);
$("#modal-add-text").addEventListener("click", addText);
for (const id of ["composer-text", "modal-text"]) {
  $("#" + id).addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") addText();
  });
}

async function addText() {
  const folder = currentFolderName();
  const ta = activeTextarea();
  const text = ta.value;
  if (!folder) return toast("Name a folder first", true);
  if (!text.trim()) return toast("Nothing to add", true);
  try {
    await api("/api/items/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder, text }),
    });
    ta.value = "";
    toast("Text added");
    await refreshCurrentView();
  } catch (err) {
    toast(err.message, true);
  }
}

function triggerUpload() {
  if (!currentFolderName()) return toast("Name a folder first", true);
  $("#file-input").click();
}
$("#upload-btn").addEventListener("click", triggerUpload);
$("#modal-upload").addEventListener("click", triggerUpload);
$("#file-input").addEventListener("change", (e) => {
  uploadFiles([...e.target.files]);
  e.target.value = "";
});

async function uploadFiles(files) {
  const folder = currentFolderName();
  if (!folder) return toast("Name a folder first", true);
  if (!files.length) return;

  let ok = 0;
  for (const file of files) {
    try {
      const form = new FormData();
      form.append("folder", folder);
      form.append("file", file);
      const thumb = await makeThumbnail(file);
      if (thumb) form.append("thumbnail", thumb, "thumb.jpg");
      await api("/api/items/file", { method: "POST", body: form });
      ok++;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, true);
    }
  }
  if (ok) {
    toast(`Uploaded ${ok} file${ok === 1 ? "" : "s"}`);
    await refreshCurrentView();
  }
}

// Resize an image in the browser to a small JPEG thumbnail. Non-images → null.
async function makeThumbnail(file) {
  if (!file.type.startsWith("image/")) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, THUMB_MAX / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = el("canvas", { width: w, height: h });
    canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
  } catch {
    return null; // if the browser can't decode it, just skip the thumbnail
  }
}

async function refreshCurrentView() {
  if (state.openFolderId) {
    await loadFolder(state.openFolderId);
  } else {
    await loadHome();
  }
}

// ── Drag & drop (anywhere on the page) ───────────────────────────────────────

const overlay = $("#drop-overlay");
let dragDepth = 0;

window.addEventListener("dragenter", (e) => {
  if (![...e.dataTransfer.types].includes("Files")) return;
  dragDepth++;
  if ($("#app").classList.contains("hidden")) return;
  overlay.classList.remove("hidden");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) overlay.classList.add("hidden");
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  overlay.classList.add("hidden");
  if ($("#app").classList.contains("hidden")) return;
  const files = [...(e.dataTransfer.files || [])];
  if (files.length) uploadFiles(files);
});

// ── Lightbox ─────────────────────────────────────────────────────────────────

function openLightbox(src) {
  $("#lightbox-img").src = src;
  $("#lightbox").classList.remove("hidden");
}
$("#lightbox").addEventListener("click", () => {
  $("#lightbox").classList.add("hidden");
  $("#lightbox-img").src = "";
});

// ── Little formatters ─────────────────────────────────────────────────────────

function humanSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

function iconFor(filename = "") {
  const ext = filename.split(".").pop().toLowerCase();
  return FILE_ICONS[ext] || FILE_ICONS.default;
}

function when(iso) {
  // D1 stores UTC "YYYY-MM-DD HH:MM:SS"; show a friendly local date.
  const d = new Date((iso || "").replace(" ", "T") + "Z");
  if (isNaN(d)) return iso || "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// ── Boot ───────────────────────────────────────────────────────────────────

(async function boot() {
  try {
    const { authenticated } = await api("/api/me");
    if (authenticated) {
      showApp();
      loadHome();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();
