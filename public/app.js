// plankit frontend — vanilla JS single-page app.
//
// State is trivial: we're either on the home view (list of folders) or inside
// one folder (its items). The composer at the top adds text or files to a
// folder. Everything talks to the /api/* endpoints. Sign-in is Cloudflare
// Access (Google), which the browser carries automatically; we just watch for
// signs that the session has ended.

import { renderMarkdown } from "/md.js";
import { icon } from "/icons.js";

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    // "aria-label", "data-id" etc. are attributes, not properties.
    if (k.includes("-") || k === "role") node.setAttribute(k, v);
    else node[k] = v;
  }
  // Icon-only buttons (🗑 ✎ 🔗) need a name screen readers can announce.
  if (tag === "button" && props.title && !props["aria-label"]) node.setAttribute("aria-label", props.title);
  for (const k of kids) node.append(k);
  return node;
};

// Make a non-button element act like one: focusable, and Enter/Space click it.
function clickable(node, label) {
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  if (label) node.setAttribute("aria-label", label);
  node.addEventListener("keydown", (e) => {
    if (e.target !== node) return; // not when typing in something inside it
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      node.click();
    }
  });
  return node;
}

const THUMB_MAX = 480; // px, longest edge of generated thumbnails


// When a folder modal is open, openFolderId/Name are set; otherwise null (home).
// `trash` is true when the modal is showing the trash view.
// `selecting` is true when the folder view is in multi-select mode.
let state = { openFolderId: null, openFolderName: null, trash: false, selecting: false };

// Images in the currently rendered view (folder or search results), in display
// order — used so clicking one opens the lightbox as a navigable gallery.
let currentImages = [];

// Folder view paging + selection. `folderView` holds live DOM refs so extra
// pages can be appended without re-rendering; `folderItems` is everything
// loaded so far; `selected` is the set of chosen item ids in select mode.
let folderView = null;
let folderItems = [];
let folderOffset = 0;
let folderHasMore = false;
let loadingMore = false;
const selected = new Set();
const PAGE_SIZE = 60;

// Bumped every time the main view (home grid or search results) starts to
// redraw. A slow response for an older search checks this and bows out
// instead of overwriting what you're looking at now.
let viewSeq = 0;

// Upload limit, learned from /api/me at startup (falls back to 25 MB).
let maxUploadBytes = 25 * 1024 * 1024;

// ── API helpers ──────────────────────────────────────────────────────────────

// Sign-in is Cloudflare Access. When its session ends, Access answers API
// calls with a redirect to the Google sign-in page (which fetch can't follow
// across sites), and the Worker answers 401 if a token is missing or invalid.
// Both mean "signed out": show the gate. `redirect: "manual"` turns the Access
// redirect into a recognisable "opaqueredirect" response instead of a vague
// network error.
class SignedOut extends Error {
  constructor() { super("signed out"); }
}
class Offline extends Error {
  constructor() { super("You're offline"); }
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { credentials: "same-origin", redirect: "manual", ...opts });
  } catch (err) {
    if (!navigator.onLine) { showGate("offline"); throw new Offline(); }
    throw err;
  }
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    showGate("signed-out");
    throw new SignedOut();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ── Toasts ─────────────────────────────────────────────────────────────────

// toast(msg)                      → info
// toast(msg, true)                → error (back-compat)
// toast(msg, { actionLabel, onAction, error }) → with an action button (e.g. Undo)
function toast(msg, opts) {
  const o = opts === true ? { error: true } : opts || {};
  const t = el("div", { className: "toast" + (o.error ? " err" : "") }, el("span", { textContent: msg }));
  if (o.actionLabel) {
    const b = el("button", { className: "toast-action", textContent: o.actionLabel });
    b.addEventListener("click", () => { t.remove(); o.onAction && o.onAction(); });
    t.append(b);
  }
  $("#toasts").append(t);
  setTimeout(() => {
    t.style.opacity = "0";
    setTimeout(() => t.remove(), 250);
  }, o.error ? 4000 : o.actionLabel ? 5500 : 2200);
}

// A styled replacement for window.confirm(). Returns a Promise<boolean>.
function confirmDialog({ title, message = "", confirmLabel = "Delete", danger = true }) {
  return new Promise((resolve) => {
    const box = $("#confirm");
    const ok = $("#confirm-ok");
    const cancel = $("#confirm-cancel");
    $("#confirm-title").textContent = title;
    $("#confirm-msg").textContent = message;
    ok.textContent = confirmLabel;
    ok.className = "btn " + (danger ? "btn--danger" : "btn--accent");
    box.classList.remove("hidden");
    ok.focus();

    const cleanup = (val) => {
      box.classList.add("hidden");
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onCancel);
      box.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey, true);
      resolve(val);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => { if (e.target.id === "confirm") cleanup(false); };
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); cleanup(false); }
      // Enter means "press the focused button". Tabbing to Cancel and pressing
      // Enter must cancel, never confirm a delete.
      if (e.key === "Enter") { e.preventDefault(); cleanup(document.activeElement !== cancel); }
    };
    ok.addEventListener("click", onOk);
    cancel.addEventListener("click", onCancel);
    box.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey, true); // capture so modal Esc doesn't also fire
  });
}

// ── Theme (dark default, light opt-in, remembered) ───────────────────────────

const THEME_COLORS = { dark: "#16130e", light: "#e8e6e1" }; // match --bg in styles.css

function applyTheme(theme) {
  const light = theme === "light";
  if (light) document.documentElement.setAttribute("data-theme", "light");
  else document.documentElement.removeAttribute("data-theme");
  try { localStorage.setItem("plankit-theme", light ? "light" : "dark"); } catch {}
  const btn = $("#theme-btn");
  // The button shows what you'd switch *to*.
  btn.replaceChildren(icon(light ? "moon" : "sun"));
  btn.setAttribute("aria-label", light ? "Switch to dark theme" : "Switch to light theme");
  btn.title = btn.getAttribute("aria-label");
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", light ? THEME_COLORS.light : THEME_COLORS.dark);
}
const isLight = () => document.documentElement.getAttribute("data-theme") === "light";
$("#theme-btn").addEventListener("click", () => applyTheme(isLight() ? "dark" : "light"));
applyTheme(isLight() ? "light" : "dark");

// ── Sign-in / offline gate ───────────────────────────────────────────────────

// Reloading the page sends the browser through Cloudflare Access, which (with
// "instant auth") goes straight to Google and back. We do that automatically
// once; if we land here again within a minute something is misconfigured, so
// we stop and show a button instead of looping.
const REAUTH_KEY = "plankit-reauth-at";

function showGate(kind) {
  const gate = $("#gate");
  const msg = $("#gate-msg");
  const btn = $("#gate-btn");
  if (kind === "offline") {
    msg.textContent = "You're offline. plank-it will reconnect when your connection is back.";
    btn.textContent = "Try again";
    btn.onclick = () => location.reload();
  } else {
    let last = 0;
    try { last = Number(sessionStorage.getItem(REAUTH_KEY)) || 0; } catch {}
    if (Date.now() - last > 60_000) {
      try { sessionStorage.setItem(REAUTH_KEY, String(Date.now())); } catch {}
      location.reload();
      return;
    }
    msg.textContent = "Your session has ended.";
    btn.textContent = "Sign in with Google";
    btn.onclick = () => location.reload();
  }
  gate.classList.remove("hidden");
  btn.focus();
}
function hideGate() {
  $("#gate").classList.add("hidden");
}
function showApp() {
  hideGate();
  $("#app").classList.remove("hidden");
}

window.addEventListener("online", () => {
  if ($("#gate-btn").textContent === "Try again") location.reload();
});

// Log out of Cloudflare Access (ends the Google-backed session for this app).
$("#logout").addEventListener("click", () => {
  location.href = "/cdn-cgi/access/logout";
});

// ── Navigation ─────────────────────────────────────────────────────────────

$("#brand-home").addEventListener("click", closeFolder);
$("#modal-close").addEventListener("click", closeFolder);
$("#folder-modal").addEventListener("click", (e) => {
  if (e.target.id === "folder-modal") closeFolder(); // click the backdrop, not the card
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    !$("#folder-modal").classList.contains("hidden") &&
    $("#confirm").classList.contains("hidden") &&
    // Esc in an image/PDF/video preview closes just the preview (its own
    // handler), not the folder behind it.
    $("#lightbox").classList.contains("hidden")
  ) {
    if (state.selecting) toggleSelectMode(false); // Esc exits select mode first
    else closeFolder();
  }
});
$("#trash-btn").addEventListener("click", openTrash);

// Search (debounced). Empty query restores the folder grid.
let searchTimer;
$("#search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => (q ? runSearch(q) : loadHome()), 200);
});

// Open a folder in the large modal. With focusId, scroll to that item and
// highlight it (used by search results).
async function openFolder(id, name, focusId = null) {
  state.openFolderId = id;
  state.openFolderName = name;
  state.trash = false;
  $("#folder-modal").classList.remove("modal--trash");
  $("#modal-title").textContent = name;
  $("#modal-text").value = "";
  $("#modal-body").innerHTML = "";
  $("#folder-modal").classList.remove("hidden");
  await loadFolder(id);
  if (focusId != null) await focusItem(focusId);
}

// Find an item's card, loading more pages if it isn't loaded yet, then scroll
// it into view and flash it so it's easy to spot.
async function focusItem(id) {
  for (let i = 0; i < 50 && folderView; i++) {
    const card = folderView.grid.querySelector(`.card[data-id="${id}"]`);
    if (card) {
      card.classList.remove("collapsed");
      card.scrollIntoView({ block: "center", behavior: "smooth" });
      card.classList.add("flash");
      setTimeout(() => card.classList.remove("flash"), 2000);
      return;
    }
    if (!folderHasMore) return;
    await loadPage();
  }
}

// Open the trash in the same modal (composer hidden via .modal--trash).
async function openTrash() {
  state.openFolderId = null;
  state.openFolderName = null;
  state.trash = true;
  state.selecting = false;
  folderView = null;
  $("#folder-modal").classList.remove("selecting");
  $("#folder-modal").classList.add("modal--trash");
  $("#modal-title").textContent = "Trash";
  $("#modal-body").innerHTML = "";
  $("#folder-modal").classList.remove("hidden");
  await loadTrash();
}

function closeFolder() {
  $("#folder-modal").classList.add("hidden");
  $("#folder-modal").classList.remove("modal--trash", "selecting");
  state.openFolderId = null;
  state.openFolderName = null;
  state.trash = false;
  state.selecting = false;
  selected.clear();
  folderView = null;
  $("#search").value = "";
  loadHome(); // refresh folder grid (counts may have changed)
}

// ── Home view (folders) ──────────────────────────────────────────────────────

async function loadHome() {
  const seq = ++viewSeq;
  const view = $("#view");
  let data;
  try {
    data = await api("/api/folders");
  } catch {
    return;
  }
  if (seq !== viewSeq) return; // something newer is drawing the view
  view.innerHTML = "";
  refreshFolderDatalist(data.folders);

  const grid = el("div", { className: "grid-folders" });
  const newBtn = el("button", { className: "btn btn--ghost new-folder-btn" }, icon("plus", 17), el("span", { textContent: "New folder" }));
  newBtn.addEventListener("click", () => newFolder(grid, data.folders));
  view.append(
    el("div", { className: "section-title" }, el("h2", { textContent: "Folders" }), newBtn)
  );

  if (!data.folders.length) {
    view.append(
      el("div", {
        className: "empty",
        textContent: "No folders yet. Use New folder to make one, or type a folder name above as you add something.",
      }),
      grid
    );
    return;
  }

  for (const f of data.folders) {
    // Each folder is drawn as a drawer front: a recess along the top where its
    // newest pictures stand up (or a few sheets of paper if it only holds
    // notes), a brass label holder with the name, and a pull handle.
    const recess = el("div", { className: "drawer-recess", "aria-hidden": "true" });
    const previews = f.previews || [];
    if (previews.length) {
      for (const id of previews) {
        const img = el("img", { className: "peek", src: `/api/thumbs/${id}`, alt: "", loading: "lazy", decoding: "async" });
        img.addEventListener("error", () => img.remove(), { once: true }); // never show a broken picture
        recess.append(img);
      }
    } else if (f.item_count > 0) {
      recess.append(el("span", { className: "sheet" }), el("span", { className: "sheet" }));
    }
    const count = `${f.item_count} item${f.item_count === 1 ? "" : "s"}`;
    const card = el(
      "div",
      { className: "folder-card" },
      recess,
      el(
        "div",
        { className: "drawer-face" },
        el("div", { className: "label-holder" }, el("div", { className: "fname", textContent: f.name })),
        el("span", { className: "pull", "aria-hidden": "true" }),
        el(
          "div",
          { className: "fmeta" },
          el("span", { textContent: count }),
          el("span", { textContent: f.last_item_at ? when(f.last_item_at, true) : "" })
        )
      )
    );
    const tools = el("div", { className: "folder-tools" });

    const ren = el("button", { className: "icon-btn", title: "Rename folder" }, icon("pencil", 16));
    ren.addEventListener("click", (e) => {
      e.stopPropagation();
      renameFolder(card, f);
    });

    const del = el("button", { className: "icon-btn icon-btn--danger", title: "Delete folder" }, icon("trash", 16));
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await confirmDialog({
        title: `Delete “${f.name}”?`,
        message: "This permanently deletes the folder and everything in it. This can't be undone.",
        confirmLabel: "Delete folder",
      });
      if (!ok) return;
      try {
        await api(`/api/folders/${f.id}`, { method: "DELETE" });
        toast("Folder deleted");
        loadHome();
      } catch (err) {
        toast(err.message, true);
      }
    });

    tools.append(ren, del);
    card.append(tools);
    card.addEventListener("click", () => openFolder(f.id, f.name));
    clickable(card, `Open folder ${f.name}, ${f.item_count} item${f.item_count === 1 ? "" : "s"}`);
    grid.append(card);
  }
  view.append(grid);
}

function refreshFolderDatalist(folders) {
  const list = $("#folder-list");
  list.innerHTML = "";
  for (const f of folders) list.append(el("option", { value: f.name }));
}

// Inline-rename a folder by swapping its name label for an input.
// "New folder": an empty drawer appears at the front of the grid with its
// label ready to type on. Enter (or tapping away) makes the folder and opens
// it, so you can put things straight in; Escape, or leaving it blank, cancels.
function newFolder(grid, folders) {
  const existingCard = grid.querySelector(".folder-card--new");
  if (existingCard) return existingCard.querySelector("input").focus();
  $("#view .empty")?.remove();

  const input = el("input", {
    className: "rename-input",
    placeholder: "Folder name",
    "aria-label": "New folder name",
    enterKeyHint: "done",
    autocomplete: "off",
  });
  const card = el(
    "div",
    { className: "folder-card folder-card--new" },
    el("div", { className: "drawer-recess", "aria-hidden": "true" }),
    el(
      "div",
      { className: "drawer-face" },
      el("div", { className: "label-holder" }, input),
      el("span", { className: "pull", "aria-hidden": "true" }),
      el("div", { className: "fmeta fmeta--hint", textContent: "Type a name, then press Enter" })
    )
  );
  grid.prepend(card);
  input.focus();

  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (!name) return loadHome();
    const already = folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
    try {
      const { folder } = await api("/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      toast(already ? `You already have a folder called “${folder.name}”` : "Folder created");
      await loadHome();
      openFolder(folder.id, folder.name);
    } catch (err) {
      toast(err.message, true);
      loadHome();
    }
  };

  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") { done = true; loadHome(); }
  });
}

function renameFolder(card, f) {
  const nameEl = card.querySelector(".fname");
  if (!nameEl || card.querySelector(".rename-input")) return;

  const input = el("input", { className: "rename-input", value: f.name });
  nameEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const newName = input.value.trim();
    if (!newName || newName === f.name) return loadHome();
    try {
      await api(`/api/folders/${f.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName }),
      });
      toast("Folder renamed");
    } catch (err) {
      toast(err.message, true);
    }
    loadHome();
  };

  input.addEventListener("click", (e) => e.stopPropagation()); // don't open the folder
  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") commit();
    if (e.key === "Escape") { done = true; loadHome(); }
  });
}

// ── Search results ───────────────────────────────────────────────────────────

async function runSearch(q) {
  const seq = ++viewSeq;
  const view = $("#view");
  let data;
  try {
    data = await api(`/api/search?q=${encodeURIComponent(q)}`);
  } catch {
    return;
  }
  if (seq !== viewSeq) return; // you've typed more since; a newer search owns the view
  view.innerHTML = "";
  view.append(
    el(
      "div",
      { className: "section-title" },
      el("h2", { textContent: `${data.items.length} result${data.items.length === 1 ? "" : "s"} for “${q}”` })
    )
  );
  if (!data.items.length) {
    view.append(el("div", { className: "empty", textContent: "No matches. Try different words." }));
    return;
  }
  const list = el("div", { className: "trash-list" });
  for (const item of data.items) list.append(renderResult(item));
  view.append(list);
}

function renderResult(item) {
  const label = item.type === "text" ? textTitle(item) : item.filename;
  const snippet =
    item.type === "text"
      ? (item.text_content || "").replace(/\s+/g, " ").trim().slice(0, 120)
      : `${item.mime_type || "file"} · ${humanSize(item.size_bytes)}`;
  const info = el(
    "div",
    { className: "trash-info" },
    el("div", { className: "trash-name", textContent: label }),
    el("div", { className: "trash-meta muted", textContent: `In ${item.folder_name}: ${snippet}` })
  );
  const row = el(
    "div",
    { className: "trash-row result-row" },
    info,
    el("div", { className: "trash-meta muted", textContent: when(item.created_at) })
  );
  row.addEventListener("click", () => openFolder(item.folder_id, item.folder_name, item.id));
  clickable(row, `${label}, in ${item.folder_name}`);
  return row;
}

// ── Folder view (items) ──────────────────────────────────────────────────────

async function loadFolder(id) {
  const body = $("#modal-body");
  body.innerHTML = "";
  folderItems = [];
  folderOffset = 0;
  folderHasMore = false;
  loadingMore = false;
  selected.clear();
  state.selecting = false;
  $("#folder-modal").classList.remove("selecting");

  const h2 = el("h2", { textContent: "…" });
  const selectBtn = el("button", { className: "btn btn--ghost", textContent: "Select" });
  selectBtn.addEventListener("click", toggleSelectMode);
  const dl = el("button", { className: "btn btn--ghost hidden", textContent: "Download files" });
  dl.addEventListener("click", () => downloadFolder(id));
  const header = el("div", { className: "section-title" }, h2, el("div", { className: "section-actions" }, selectBtn, dl));

  const bar = buildSelectionBar();
  const grid = el("div", { className: "grid-items" });
  const sentinel = el("div", { className: "load-sentinel" });
  const empty = el("div", { className: "empty hidden", textContent: "Empty folder. Add text above or drop files here." });

  body.append(header, bar, empty, grid, sentinel);
  folderView = { id, grid, h2, dl, selectBtn, sentinel, empty, bar };

  // In select mode a click anywhere on a card toggles its selection instead of
  // opening it. Capture phase so it beats the card's own handlers.
  grid.addEventListener("click", (e) => {
    if (!state.selecting) return;
    const card = e.target.closest(".card");
    if (!card || !card._item) return;
    e.stopPropagation();
    e.preventDefault();
    toggleItemSelect(card._item, card);
  }, true);

  await loadPage();
  observeSentinel(sentinel);
}

// Fetch the next page of the open folder and append it to the grid.
async function loadPage() {
  if (loadingMore || !folderView) return;
  loadingMore = true;
  let data;
  try {
    data = await api(`/api/folders/${folderView.id}/items?offset=${folderOffset}&limit=${PAGE_SIZE}`);
  } catch {
    loadingMore = false;
    return;
  }
  if (!folderView) { loadingMore = false; return; } // folder closed meanwhile
  folderOffset += data.items.length;
  folderHasMore = data.hasMore;
  folderItems.push(...data.items);
  for (const item of data.items) folderView.grid.append(renderItem(item));

  updateFolderMeta();
  if (!folderHasMore) folderView.sentinel.remove();
  loadingMore = false;
}

// Recompute everything derived from the loaded items: the gallery list, the
// "N items" heading, the download button and the empty message.
function updateFolderMeta() {
  if (!folderView) return;
  currentImages = folderItems.filter((i) => i.type === "file" && (i.mime_type || "").startsWith("image/"));
  folderView.h2.textContent = `${folderItems.length}${folderHasMore ? "+" : ""} item${
    folderItems.length === 1 ? "" : "s"
  }`;
  folderView.dl.classList.toggle("hidden", !folderItems.some((i) => i.type === "file"));
  folderView.empty.classList.toggle("hidden", folderItems.length > 0);
}

// ── Updating the open folder in place ────────────────────────────────────────
// Instead of reloading the whole folder after every change (which jumped you
// back to the top and dropped any extra pages you'd scrolled through), these
// patch the grid and keep the paging offset honest: the server pages by
// position, so if a card leaves, the next page must start one row earlier.

function isOpenFolder(folderId) {
  return !!folderView && !state.trash && folderView.id === folderId;
}

// A new item arrived in the open folder: it's the newest, so it goes first.
function prependItem(item) {
  if (!folderView) return;
  folderItems.unshift(item);
  folderOffset++;
  folderView.grid.prepend(renderItem(item));
  updateFolderMeta();
}

// Take an item's card out of the grid. Returns a function that puts it back
// exactly where it was (used by Undo).
function removeItemLocally(id) {
  if (!folderView) return () => {};
  const card = folderView.grid.querySelector(`.card[data-id="${id}"]`);
  const idx = folderItems.findIndex((i) => i.id === id);
  if (idx < 0 || !card) return () => {};
  const item = folderItems[idx];
  const next = card.nextSibling;
  const view = folderView;
  card.remove();
  folderItems.splice(idx, 1);
  folderOffset = Math.max(0, folderOffset - 1);
  selected.delete(id);
  updateFolderMeta();
  return () => {
    if (folderView !== view) return; // you've moved on to another folder
    folderItems.splice(Math.min(idx, folderItems.length), 0, item);
    folderOffset++;
    view.grid.insertBefore(card, next && next.parentNode === view.grid ? next : null);
    updateFolderMeta();
  };
}

// An item changed (e.g. edited): redraw just its card.
function replaceItemLocally(item) {
  if (!folderView) return;
  const card = folderView.grid.querySelector(`.card[data-id="${item.id}"]`);
  const idx = folderItems.findIndex((i) => i.id === item.id);
  if (idx >= 0) folderItems[idx] = item;
  if (card) card.replaceWith(renderItem(item));
  updateFolderMeta();
}

// Load more pages automatically as the sentinel scrolls into view.
function observeSentinel(sentinel) {
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting && folderHasMore && !loadingMore) loadPage();
  }, { root: $("#modal-body"), rootMargin: "300px" });
  io.observe(sentinel);
}

// ── Multi-select (bulk move / trash) ─────────────────────────────────────────

function buildSelectionBar() {
  const count = el("span", { className: "sel-count", textContent: "0 selected" });
  const all = el("button", { className: "btn btn--ghost", textContent: "Select all" });
  all.addEventListener("click", selectAllLoaded);
  const move = el("button", { className: "btn btn--ghost", textContent: "Move…" });
  move.addEventListener("click", moveSelected);
  const del = el("button", { className: "btn btn--danger", textContent: "Trash" });
  del.addEventListener("click", trashSelected);
  const done = el("button", { className: "btn btn--ghost", textContent: "Done" });
  done.addEventListener("click", () => toggleSelectMode(false));

  const bar = el(
    "div",
    { className: "selection-bar hidden" },
    count,
    el("div", { className: "sel-actions" }, all, move, del, done)
  );
  bar._count = count;
  bar._move = move;
  bar._del = del;
  return bar;
}

function toggleSelectMode(force) {
  const on = typeof force === "boolean" ? force : !state.selecting;
  state.selecting = on;
  $("#folder-modal").classList.toggle("selecting", on);
  if (folderView) {
    folderView.selectBtn.classList.toggle("hidden", on);
    if (folderView.bar) folderView.bar.classList.toggle("hidden", !on);
  }
  if (!on) {
    selected.clear();
    folderView && folderView.grid.querySelectorAll(".card.selected").forEach((c) => c.classList.remove("selected"));
  }
  updateSelectionBar();
}

function toggleItemSelect(item, card) {
  if (selected.has(item.id)) {
    selected.delete(item.id);
    card.classList.remove("selected");
  } else {
    selected.add(item.id);
    card.classList.add("selected");
  }
  updateSelectionBar();
}

// Select all loaded cards; if everything's already selected, clear instead.
function selectAllLoaded() {
  if (!folderView) return;
  const cards = [...folderView.grid.querySelectorAll(".card")];
  const allOn = cards.length > 0 && cards.every((c) => c._item && selected.has(c._item.id));
  selected.clear();
  for (const c of cards) {
    if (!c._item) continue;
    if (allOn) c.classList.remove("selected");
    else { selected.add(c._item.id); c.classList.add("selected"); }
  }
  updateSelectionBar();
}

function updateSelectionBar() {
  const bar = folderView && folderView.bar;
  if (!bar) return;
  const n = selected.size;
  bar._count.textContent = `${n} selected`;
  bar._move.disabled = n === 0;
  bar._del.disabled = n === 0;
}

async function trashSelected() {
  const ids = [...selected];
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: `Move ${ids.length} item${ids.length === 1 ? "" : "s"} to trash?`,
    message: "You can restore them from the trash.",
    confirmLabel: "Move to trash",
  });
  if (!ok) return;
  try {
    await api("/api/items/bulk-delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    toast(`Moved ${ids.length} to trash`);
    toggleSelectMode(false);
    for (const id of ids) removeItemLocally(id);
  } catch (err) {
    toast(err.message, true);
  }
}

async function moveSelected() {
  const ids = [...selected];
  if (!ids.length) return;
  let options = [];
  try {
    options = (await api("/api/folders")).folders.map((f) => f.name);
  } catch {}
  const dest = await promptDialog({
    title: `Move ${ids.length} item${ids.length === 1 ? "" : "s"}`,
    label: "Type a folder name (existing or new).",
    placeholder: "Folder…",
    confirmLabel: "Move",
    options,
  });
  if (!dest) return;
  try {
    const res = await api("/api/items/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, folder: dest }),
    });
    toast(`Moved ${ids.length} to “${dest}”`);
    toggleSelectMode(false);
    // Moving into the folder you're already in (any case) changes nothing.
    if (!isOpenFolder(res.folder.id)) for (const id of ids) removeItemLocally(id);
  } catch (err) {
    toast(err.message, true);
  }
}

// A styled text prompt (replacement for window.prompt). Returns Promise<string|null>.
function promptDialog({ title, label = "", placeholder = "", confirmLabel = "OK", options = [], value = "" }) {
  return new Promise((resolve) => {
    const input = el("input", { className: "prompt-input", type: "text", placeholder, value });
    const card = el("div", { className: "confirm-card" }, el("h3", { textContent: title }));
    if (label) card.append(el("p", { className: "muted", textContent: label }));
    if (options.length) {
      const dl = el("datalist", { id: "prompt-datalist" });
      for (const o of options) dl.append(el("option", { value: o }));
      input.setAttribute("list", "prompt-datalist");
      card.append(dl);
    }
    const ok = el("button", { className: "btn btn--accent", textContent: confirmLabel });
    const cancel = el("button", { className: "btn btn--ghost", textContent: "Cancel" });
    card.append(input, el("div", { className: "confirm-actions" }, cancel, ok));

    const overlay = el("div", { className: "confirm" }, card);
    document.body.append(overlay);
    setTimeout(() => { input.focus(); input.select(); }, 0);

    const finish = (val) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(val);
    };
    const submit = () => finish(input.value.trim() || null);
    ok.addEventListener("click", submit);
    cancel.addEventListener("click", () => finish(null));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); finish(null); }
      if (e.key === "Enter") {
        e.preventDefault();
        if (document.activeElement === cancel) finish(null);
        else submit();
      }
    };
    document.addEventListener("keydown", onKey, true);
  });
}

// Download all files in a folder as a zip (server streams it from R2).
function downloadFolder(id) {
  const a = el("a", { href: `/api/folders/${id}/download` });
  document.body.append(a);
  a.click();
  a.remove();
}

function highlightWithin(root) {
  if (!window.hljs) return;
  root.querySelectorAll("pre code").forEach((block) => {
    try { window.hljs.highlightElement(block); } catch {}
  });
}

function renderItem(item) {
  const card = el("div", { className: "card", "data-id": String(item.id) });
  card._item = item; // used by select-mode click handling
  const tools = el("div", { className: "card-tools" });

  // Selection checkbox (only visible when the folder is in select mode).
  const checkbox = el("div", { className: "select-box", "aria-hidden": "true" });
  card.append(checkbox);

  if (item.type === "text") {
    card.className = "card card--text"; // full-width, collapsible text block

    // Header: caret + name. Clicking it collapses/expands the body.
    const caret = el("span", { className: "caret" }, icon("chevron", 16));
    const titleEl = el("div", { className: "text-title", textContent: textTitle(item) });
    const head = el("div", { className: "text-head" }, caret, titleEl);
    head.addEventListener("click", () => {
      card.classList.toggle("collapsed");
      head.setAttribute("aria-expanded", String(!card.classList.contains("collapsed")));
    });
    clickable(head, `${textTitle(item)}: show or hide`);
    head.setAttribute("aria-expanded", "true");

    const body = el("div", { className: "text-body" });
    body.appendChild(renderMarkdown(item.text_content || ""));
    highlightWithin(body);
    const meta = el("div", { className: "meta" }, el("span", { className: "name", textContent: when(item.created_at) }));

    card.append(head, body, meta);

    // Edit: name + content, with Save / Cancel.
    const edit = el("button", { className: "icon-btn", title: "Edit" }, icon("pencil", 16));
    edit.addEventListener("click", (e) => {
      e.stopPropagation();
      enterTextEdit(card, item);
    });
    const copy = el("button", { className: "icon-btn", title: "Copy" }, icon("copy", 16));
    copy.addEventListener("click", async (e) => {
      e.stopPropagation();
      try { await navigator.clipboard.writeText(item.text_content); toast("Copied"); }
      catch { toast("Could not copy", true); }
    });
    tools.append(edit, copy);
  } else {
    const isImage = (item.mime_type || "").startsWith("image/");
    if (isImage) {
      // Use the thumbnail if we have one, else fall back to the full image
      // (e.g. images added via the phone share sheet have no thumbnail).
      const src = item.thumb_key ? `/api/thumbs/${item.id}` : `/api/files/${item.id}`;
      const img = el("img", { className: "thumb", src, alt: item.filename, loading: "lazy" });
      img.addEventListener("click", () => {
        const idx = currentImages.findIndex((x) => x.id === item.id);
        openImageGallery(currentImages.length ? currentImages : [item], idx < 0 ? 0 : idx);
      });
      clickable(img, `View ${item.filename}`);
      // No thumbnail yet (it came in via the phone's share sheet): once the
      // full image has loaded, shrink it here and save a thumbnail, so next
      // time the grid loads a few KB instead of the whole photo.
      if (!item.thumb_key) img.addEventListener("load", () => backfillThumbnail(item, img), { once: true });
      card.append(img);
    } else {
      const face = el("div", { className: "file-face" }, fileTag(item.filename));
      const mime = item.mime_type || "";
      if (mime === "application/pdf") face.addEventListener("click", () => openPdf(item));
      else if (mime.startsWith("audio/")) face.addEventListener("click", () => openAudio(item));
      else if (mime.startsWith("video/")) face.addEventListener("click", () => openVideo(item));
      else face.addEventListener("click", () => downloadFile(item.id));
      clickable(face, `Open ${item.filename}`);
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

  const share = el("button", { className: "icon-btn", title: "Share link" }, icon("link", 16));
  share.addEventListener("click", (e) => {
    e.stopPropagation();
    openShareDialog(item);
  });

  const del = el("button", { className: "icon-btn icon-btn--danger", title: "Delete" }, icon("trash", 16));
  del.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await api(`/api/items/${item.id}`, { method: "DELETE" }); // soft delete → trash
      const putBack = removeItemLocally(item.id);
      toast("Moved to trash", {
        actionLabel: "Undo",
        onAction: async () => {
          try {
            await api(`/api/items/${item.id}/restore`, { method: "POST" });
            putBack();
          } catch (err) {
            toast(err.message, true);
          }
        },
      });
    } catch (err) {
      toast(err.message, true);
    }
  });
  tools.append(share, del);
  card.append(tools);
  return card;
}

// ── Share dialog ─────────────────────────────────────────────────────────────

let shareItem = null;
let shareKeyHandler = null;

async function openShareDialog(item) {
  shareItem = item;
  const box = $("#share");
  $("#share-sub").textContent = `Anyone with the link can view “${
    item.type === "text" ? textTitle(item) : item.filename
  }”.`;
  box.classList.remove("hidden");
  await renderShares();

  $("#share-create-btn").onclick = async () => {
    const hours = Number($("#share-expiry").value);
    try {
      const res = await api(`/api/items/${item.id}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hours }),
      });
      try {
        await navigator.clipboard.writeText(res.url);
        toast("Link created & copied");
      } catch {
        toast("Link created");
      }
      await renderShares();
    } catch (err) {
      toast(err.message, true);
    }
  };
  $("#share-close").onclick = closeShareDialog;
  box.onclick = (e) => { if (e.target.id === "share") closeShareDialog(); };

  shareKeyHandler = (e) => { if (e.key === "Escape") { e.stopPropagation(); closeShareDialog(); } };
  document.addEventListener("keydown", shareKeyHandler, true);
}

function closeShareDialog() {
  $("#share").classList.add("hidden");
  shareItem = null;
  if (shareKeyHandler) {
    document.removeEventListener("keydown", shareKeyHandler, true);
    shareKeyHandler = null;
  }
}

async function renderShares() {
  const list = $("#share-list");
  list.innerHTML = "";
  if (!shareItem) return;
  let data;
  try {
    data = await api(`/api/items/${shareItem.id}/shares`);
  } catch {
    return;
  }
  if (!data.shares.length) {
    list.append(el("div", { className: "muted share-empty", textContent: "No links yet — create one above." }));
    return;
  }
  for (const s of data.shares) list.append(shareRow(s));
}

function shareRow(s) {
  const input = el("input", { className: "share-url", readOnly: true, value: s.url });
  input.addEventListener("focus", () => input.select());

  const copy = el("button", { className: "btn btn--ghost", textContent: "Copy" });
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(s.url);
      toast("Link copied");
    } catch {
      input.focus();
      toast("Press Ctrl/Cmd+C to copy");
    }
  };

  const revoke = el("button", { className: "icon-btn icon-btn--danger", title: "Revoke link" }, icon("trash", 16));
  revoke.onclick = async () => {
    try {
      await api(`/api/shares/${s.token}`, { method: "DELETE" });
      toast("Link revoked");
      await renderShares();
    } catch (err) {
      toast(err.message, true);
    }
  };

  const exp = el("div", {
    className: "share-exp muted",
    textContent: s.expires_at ? `Expires ${when(s.expires_at)}` : "Never expires",
  });
  return el("div", { className: "share-row" }, el("div", { className: "share-row-top" }, input, copy, revoke), exp);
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

  cancel.addEventListener("click", () => card.replaceWith(renderItem(item)));
  save.addEventListener("click", async () => {
    if (!textArea.value.trim()) return toast("Text can't be empty", true);
    try {
      const res = await api(`/api/items/${item.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: nameInput.value, text: textArea.value }),
      });
      toast("Saved");
      replaceItemLocally(res.item || { ...item, title: nameInput.value.trim() || null, text_content: textArea.value });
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
  if (state.openFolderId) return state.openFolderName.trim();
  // In the Trash view there's no folder to add to. (Falling back to the top
  // composer's box here used to send drops into whatever folder was named
  // there, unseen.) Uploads will ask instead.
  if (state.trash) return "";
  return $("#composer-folder").value.trim();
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
    const res = await api("/api/items/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder, text }),
    });
    ta.value = "";
    toast("Text added");
    if (res.item && isOpenFolder(res.folder.id)) prependItem(res.item);
    else await refreshCurrentView();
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

const UPLOAD_PARALLEL = 3;

// Upload files into the current folder, or (if none is named) ask which one.
// Each file gets a row in the upload panel with its own progress bar.
async function uploadFiles(files) {
  if (!files.length) return;
  let folder = currentFolderName();
  if (!folder) {
    // Dropped/pasted with no folder named: ask rather than throw them away.
    let options = [];
    try { options = (await api("/api/folders")).folders.map((f) => f.name); } catch {}
    folder = await promptDialog({
      title: `Upload ${files.length} file${files.length === 1 ? "" : "s"} to…`,
      label: "Pick a folder (existing or new).",
      placeholder: "Folder…",
      confirmLabel: "Upload",
      options,
      value: "Inbox",
    });
    if (!folder) return toast("Upload cancelled");
  }

  // Too big? Say so now, instead of after uploading 30 MB over mobile data.
  const limitMb = Math.round(maxUploadBytes / 1024 / 1024);
  const queue = [];
  for (const file of files) {
    if (file.size > maxUploadBytes) toast(`${file.name} is too large (max ${limitMb} MB)`, true);
    else queue.push({ file, row: uploadRow(file) });
  }
  if (!queue.length) return;

  let ok = 0;
  let touchedOtherFolder = false;
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        const form = new FormData();
        form.append("folder", folder);
        form.append("file", job.file);
        const thumb = await makeThumbnail(job.file);
        if (thumb) form.append("thumbnail", thumb, "thumb.jpg");
        const res = await uploadWithProgress(form, (frac) => job.row.progress(frac));
        job.row.done();
        ok++;
        if (res.item && isOpenFolder(res.folder.id)) prependItem(res.item);
        else touchedOtherFolder = true;
      } catch (err) {
        job.row.fail(err.message);
        if (err instanceof SignedOut || err instanceof Offline) return;
      }
    }
  };
  await Promise.all(Array.from({ length: UPLOAD_PARALLEL }, worker));

  if (ok) {
    toast(`Uploaded ${ok} file${ok === 1 ? "" : "s"}${folder !== currentFolderName() ? ` to “${folder}”` : ""}`);
    if (touchedOtherFolder && !state.trash && !state.openFolderId) await loadHome();
    if (state.trash) await loadTrash();
  }
}

// POST a form with XMLHttpRequest, because (unlike fetch) it reports upload
// progress. Resolves with the JSON response; rejects with a readable error.
function uploadWithProgress(form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/items/file");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      const data = xhr.response || {};
      if (xhr.status === 401 || xhr.status === 403) { showGate("signed-out"); return reject(new SignedOut()); }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      reject(new Error(data.error || `Upload failed (${xhr.status})`));
    };
    // Status 0 = the request never completed: no network, or Access
    // redirected it to Google because the session ended.
    xhr.onerror = () => {
      if (!navigator.onLine) { showGate("offline"); return reject(new Offline()); }
      api("/api/me").then(
        () => reject(new Error("Upload failed — network error")),
        (err) => reject(err)
      );
    };
    xhr.send(form);
  });
}

// One row in the floating upload panel.
function uploadRow(file) {
  const panel = $("#uploads");
  panel.classList.remove("hidden");
  const bar = el("div", { className: "up-bar" });
  const status = el("span", { className: "up-status", textContent: "Waiting…" });
  const row = el(
    "div",
    { className: "up-row" },
    el("div", { className: "up-top" }, el("span", { className: "up-name", textContent: file.name }), status),
    el("div", { className: "up-track", role: "progressbar", "aria-label": `Uploading ${file.name}` }, bar)
  );
  panel.append(row);
  const finish = (cls, text) => {
    row.classList.add(cls);
    status.textContent = text;
    setTimeout(() => {
      row.remove();
      if (!panel.children.length) panel.classList.add("hidden");
    }, cls === "up-failed" ? 6000 : 1500);
  };
  return {
    progress(frac) {
      const pct = Math.round(frac * 100);
      bar.style.width = `${pct}%`;
      status.textContent = pct < 100 ? `${pct}%` : "Saving…";
    },
    done: () => { bar.style.width = "100%"; finish("up-done", "Done"); },
    fail: (msg) => finish("up-failed", msg),
  };
}

// Make and save a thumbnail for an image that doesn't have one yet (see
// renderItem). Best-effort and silent: if anything fails, the grid simply
// keeps showing the full image as before.
const thumbBackfilled = new Set();
async function backfillThumbnail(item, img) {
  if (item.thumb_key || thumbBackfilled.has(item.id)) return;
  if ((item.mime_type || "") === "image/svg+xml") return;
  thumbBackfilled.add(item.id);
  try {
    const blob = await thumbnailFromSource(img, img.naturalWidth, img.naturalHeight);
    if (!blob) return;
    const form = new FormData();
    form.append("thumbnail", blob, "thumb.jpg");
    const res = await api(`/api/items/${item.id}/thumb`, { method: "POST", body: form });
    item.thumb_key = res.thumb_key;
  } catch {
    /* not important enough to bother you about */
  }
}

// Resize an image in the browser to a small JPEG thumbnail. Non-images → null.
async function makeThumbnail(file) {
  if (!file.type.startsWith("image/")) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const blob = await thumbnailFromSource(bitmap, bitmap.width, bitmap.height);
    bitmap.close?.();
    return blob;
  } catch {
    return null; // if the browser can't decode it, just skip the thumbnail
  }
}

// Draw any image source (a decoded file, or an <img> on the page) scaled
// down to THUMB_MAX on its longest edge, and encode it as a JPEG.
async function thumbnailFromSource(source, width, height) {
  if (!width || !height) return null;
  const scale = Math.min(1, THUMB_MAX / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = el("canvas", { width: w, height: h });
  canvas.getContext("2d").drawImage(source, 0, 0, w, h);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
}

async function refreshCurrentView() {
  if (state.trash) await loadTrash();
  else if (state.openFolderId) await loadFolder(state.openFolderId);
  else await loadHome();
}

// ── Trash view ───────────────────────────────────────────────────────────────

async function loadTrash() {
  const body = $("#modal-body");
  body.innerHTML = "";
  let data;
  try {
    data = await api("/api/trash");
  } catch {
    return;
  }

  const head = el(
    "div",
    { className: "section-title" },
    el("h2", { textContent: `${data.items.length} item${data.items.length === 1 ? "" : "s"} in trash` })
  );
  if (data.items.length) {
    const empty = el("button", { className: "btn btn--danger", textContent: "Empty trash" });
    empty.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "Empty trash?",
        message: `Permanently delete all ${data.items.length} item${data.items.length === 1 ? "" : "s"}. This can't be undone.`,
        confirmLabel: "Empty trash",
      });
      if (!ok) return;
      try {
        await api("/api/trash", { method: "DELETE" });
        toast("Trash emptied");
        await loadTrash();
      } catch (err) {
        toast(err.message, true);
      }
    });
    head.append(empty);
  }
  body.append(head);

  if (!data.items.length) {
    body.append(el("div", { className: "empty", textContent: "Trash is empty." }));
    return;
  }

  const list = el("div", { className: "trash-list" });
  for (const item of data.items) list.append(renderTrashItem(item));
  body.append(list);
}

function renderTrashItem(item) {
  const label = item.type === "text" ? textTitle(item) : item.filename;
  const info = el(
    "div",
    { className: "trash-info" },
    el("div", { className: "trash-name", textContent: label }),
    el("div", { className: "trash-meta muted", textContent: `${item.type} · ${item.folder_name}` })
  );

  const restore = el("button", { className: "btn btn--ghost", textContent: "Restore" });
  restore.addEventListener("click", async () => {
    try {
      await api(`/api/items/${item.id}/restore`, { method: "POST" });
      toast("Restored");
      await loadTrash();
    } catch (err) {
      toast(err.message, true);
    }
  });

  const forever = el("button", { className: "icon-btn icon-btn--danger", title: "Delete forever" }, icon("trash", 16));
  forever.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Delete forever?",
      message: "This permanently removes the item. This can't be undone.",
      confirmLabel: "Delete forever",
    });
    if (!ok) return;
    try {
      await api(`/api/items/${item.id}?purge`, { method: "DELETE" });
      toast("Deleted");
      await loadTrash();
    } catch (err) {
      toast(err.message, true);
    }
  });

  return el("div", { className: "trash-row" }, info, el("div", { className: "trash-actions" }, restore, forever));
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

// Paste an image (or file) from the clipboard → upload to the active folder.
window.addEventListener("paste", (e) => {
  if ($("#app").classList.contains("hidden")) return; // logged out
  const items = (e.clipboardData && e.clipboardData.items) || [];
  const files = [];
  for (const it of items) {
    if (it.kind === "file") {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    uploadFiles(files);
  }
});

// ── Preview overlay (images, PDF, audio) ─────────────────────────────────────
const lb = $("#lightbox");
const lbStage = $("#lb-stage");
const lbCounter = $("#lb-counter");

function openOverlay() {
  lb.classList.remove("hidden");
  lb.setAttribute("aria-hidden", "false");
}
function closeOverlay() {
  lb.classList.add("hidden");
  lb.setAttribute("aria-hidden", "true");
  lbStage.innerHTML = "";
  lbCounter.textContent = "";
  galleryItems = [];
  galleryIndex = -1;
}
function showNav(show) {
  $("#lb-prev").style.display = show ? "" : "none";
  $("#lb-next").style.display = show ? "" : "none";
}
// Show a single arbitrary node (PDF/audio); no gallery.
function openPreview(node) {
  lbStage.innerHTML = "";
  showNav(false);
  lbCounter.textContent = "";
  lbStage.appendChild(node);
  openOverlay();
}
function openPdf(item) {
  openPreview(el("iframe", { className: "lb-frame", src: `/api/files/${item.id}` }));
}
function openAudio(item) {
  openPreview(el("audio", { className: "lb-audio", controls: true, src: `/api/files/${item.id}` }));
}
function openVideo(item) {
  openPreview(el("video", { className: "lb-video", controls: true, autoplay: true, src: `/api/files/${item.id}` }));
}
let galleryItems = [];
let galleryIndex = -1;
let touchStartX = null;

function renderGalleryImage() {
  const item = galleryItems[galleryIndex];
  if (!item) return;
  lbStage.innerHTML = "";
  lbStage.appendChild(el("img", { className: "lb-img", src: `/api/files/${item.id}`, alt: item.filename }));
  lbCounter.textContent = galleryItems.length > 1 ? `${galleryIndex + 1} / ${galleryItems.length}` : "";
  showNav(galleryItems.length > 1);
}
function galleryStep(delta) {
  if (galleryItems.length < 2) return;
  galleryIndex = (galleryIndex + delta + galleryItems.length) % galleryItems.length;
  renderGalleryImage();
}
function openImageGallery(images, index) {
  galleryItems = images;
  galleryIndex = index;
  openOverlay();
  renderGalleryImage();
}
// Open a single image (used when there is no surrounding list).
function openImage(item) {
  openImageGallery([item], 0);
}

$("#lb-close").addEventListener("click", closeOverlay);
$("#lb-prev").addEventListener("click", (e) => { e.stopPropagation(); galleryStep(-1); });
$("#lb-next").addEventListener("click", (e) => { e.stopPropagation(); galleryStep(1); });
lb.addEventListener("click", (e) => { if (e.target === lb) closeOverlay(); }); // backdrop only
lbStage.addEventListener("touchstart", (e) => { touchStartX = e.changedTouches[0].clientX; }, { passive: true });
lbStage.addEventListener("touchend", (e) => {
  if (touchStartX === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) > 40) galleryStep(dx < 0 ? 1 : -1);
});
document.addEventListener("keydown", (e) => {
  if (lb.classList.contains("hidden")) return;
  if (e.key === "Escape") closeOverlay();
  else if (e.key === "ArrowLeft") galleryStep(-1);
  else if (e.key === "ArrowRight") galleryStep(1);
});

// ── Little formatters ─────────────────────────────────────────────────────────

function humanSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

// A file with no picture is shown as a luggage-style tag with its extension
// ("PDF", "ZIP"), which says more than a generic icon would.
function fileTag(filename = "") {
  const dot = filename.lastIndexOf(".");
  const ext = dot > 0 ? filename.slice(dot + 1).slice(0, 5).toUpperCase() : "FILE";
  return el("span", { className: "file-tag" }, el("span", { className: "file-tag-hole" }), el("span", { textContent: ext }));
}

function when(iso, dateOnly = false) {
  // D1 stores UTC "YYYY-MM-DD HH:MM:SS"; show a friendly local date.
  const d = new Date((iso || "").replace(" ", "T") + "Z");
  if (isNaN(d)) return iso || "";
  const opts = dateOnly
    ? { month: "short", day: "numeric" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  // Only spell out the year when it isn't this year, to keep cards tidy.
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleString(undefined, opts);
}

// ── Boot ───────────────────────────────────────────────────────────────────

// After a PWA share the Worker bounces us back here with the outcome in the
// URL (?shared=2&skipped=1, or ?share=login if the sign-in had expired).
// Turn that into a toast, then scrub the query string so a refresh or a
// bookmark doesn't repeat the message.
function reportShareOutcome() {
  const q = new URLSearchParams(location.search);
  if (!q.has("shared") && !q.has("skipped") && !q.has("share")) return;

  if (q.get("share") === "login") {
    toast("Sign in first — that share wasn't saved.", { error: true });
  } else {
    const saved = parseInt(q.get("shared") || "0", 10) || 0;
    const skipped = parseInt(q.get("skipped") || "0", 10) || 0;
    if (skipped > 0) {
      const noun = skipped === 1 ? "file was" : "files were";
      toast(`${skipped} ${noun} too large and ${skipped === 1 ? "wasn't" : "weren't"} saved.`, {
        error: true,
      });
    }
    if (saved > 0) toast(saved === 1 ? "Saved to Inbox" : `${saved} items saved to Inbox`);
    else if (skipped === 0) toast("Nothing to save from that share.", { error: true });
  }

  history.replaceState(null, "", location.pathname);
}

(async function boot() {
  try {
    const me = await api("/api/me");
    if (me.maxUploadBytes) maxUploadBytes = me.maxUploadBytes;
  } catch {
    // api() has already shown the right gate (signed out / offline). Anything
    // else is unexpected: say so rather than showing an empty app.
    if ($("#gate").classList.contains("hidden")) showGate("offline");
    return;
  }
  try { sessionStorage.removeItem(REAUTH_KEY); } catch {}
  showApp();
  loadHome();
  reportShareOutcome();
})();

// Register the service worker (makes the app installable + work offline).
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}

// ── Install hint (PWA) ───────────────────────────────────────────────────────

let deferredInstall = null;
const installDismissed = () => {
  try { return localStorage.getItem("plankit-install-dismissed") === "1"; } catch { return false; }
};
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function showInstall(text, withButton) {
  if (installDismissed() || isStandalone()) return;
  $("#install-text").textContent = text;
  $("#install-btn").classList.toggle("hidden", !withButton);
  $("#install-banner").classList.remove("hidden");
}
function hideInstall() {
  $("#install-banner").classList.add("hidden");
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e;
  showInstall("Install plank-it as an app for quick access.", true);
});
$("#install-btn").addEventListener("click", async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  hideInstall();
});
$("#install-dismiss").addEventListener("click", () => {
  try { localStorage.setItem("plankit-install-dismissed", "1"); } catch {}
  hideInstall();
});
window.addEventListener("appinstalled", hideInstall);
// iOS Safari has no beforeinstallprompt — show manual steps instead.
if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !isStandalone()) {
  showInstall("To install: tap Share, then “Add to Home Screen”.", false);
}
