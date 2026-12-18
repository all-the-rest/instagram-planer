/**
 * Event fragment: all UI mutations go through the existing local API routes.
 * Delegated listeners keep the dynamic DOM simple. Ends with the boot calls.
 */
export const EVENTS = `
  let captionTimer = null;
  let dragAssetId = null;

  async function loadDrafts() {
    const data = await api("/api/v1/drafts");
    state.drafts = await Promise.all(data.drafts.map(async (draft) => {
      try {
        const full = await api("/api/v1/drafts/" + encodeURIComponent(draft.id));
        return { ...draft, images: full.images, policy: full.policy };
      } catch { return { ...draft, images: [] }; }
    }));
    renderGallery();
  }

  async function reloadDraft() {
    const id = state.draft.id;
    const active = document.activeElement;
    const wasLighttable = active && typeof active.closest === "function" && active.closest("#lighttable");
    const [draft, comments, suggestions] = await Promise.all([
      api("/api/v1/drafts/" + encodeURIComponent(id)),
      api("/api/v1/drafts/" + encodeURIComponent(id) + "/comments"),
      api("/api/v1/drafts/" + encodeURIComponent(id) + "/suggestions"),
    ]);
    state.draft = draft;
    state.comments = comments.comments;
    state.suggestions = suggestions.suggestions;
    state.conflict = null;
    const galleryEntry = state.drafts.find((entry) => entry.id === draft.id);
    if (galleryEntry) {
      galleryEntry.images = draft.images;
      galleryEntry.policy = draft.policy;
      galleryEntry.caption = draft.caption;
      galleryEntry.revision = draft.revision;
    }
    if (!mainImages().some((image) => image.assetId === state.selectedAssetId)) {
      state.selectedAssetId = mainImages().length ? mainImages()[0].assetId : null;
    }
    renderGallery();
    renderEditor();
    if (wasLighttable) focusSelectedTile();
    startPolling();
  }

  async function openDraft(id) {
    setStatus("");
    clearTimeout(captionTimer);
    if (state.draft) await flushPending();
    const [draft, comments, suggestions] = await Promise.all([
      api("/api/v1/drafts/" + encodeURIComponent(id)),
      api("/api/v1/drafts/" + encodeURIComponent(id) + "/comments"),
      api("/api/v1/drafts/" + encodeURIComponent(id) + "/suggestions"),
    ]);
    state.draft = draft;
    state.comments = comments.comments;
    state.suggestions = suggestions.suggestions;
    state.selectedAssetId = mainImages().length ? mainImages()[0].assetId : null;
    state.inspectorTab = "image";
    state.reviewMode = "";
    state.conflict = null;
    state.reviewedAssets = {};
    state.pendingRemovals = {};
    state.undoStack = [];
    state.tagMode = false;
    state.captionExpanded = false;
    state.zoom = 100;
    state.fitFor = null;
    if (state.view !== "drafts") switchView("drafts");
    $("#draft-editor").classList.remove("hidden");
    await loadOperator();
    renderGallery();
    renderEditor();
    startPolling();
  }

  function switchView(view) {
    setStatus("");
    state.view = view;
    $$("nav button").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
    $("#drafts-view").classList.toggle("hidden", view !== "drafts");
    $("#archive-view").classList.toggle("hidden", view !== "archive");
    if (view === "archive") { stopPolling(); loadArchive().catch((error) => setStatus(error.message, true)); }
    else if (state.draft) startPolling();
    renderActionBar();
  }

  async function loadArchive() {
    const definition = $("#coverage-definition").value;
    const coverage = await api("/api/v1/archive/coverage?definition=" + encodeURIComponent(definition));
    state.coverageRows = coverage.rows;
    const ideas = await api("/api/v1/archive/ideas?max=6");
    state.ideas = ideas.ideas;
    renderArchive();
  }

  async function loadOperator() {
    if (state.operatorLoaded) return;
    try {
      state.operator = await api("/api/v1/operator");
      state.operatorLoaded = true;
      renderOperator();
    } catch (error) { setStatus(error.message, true); }
  }

  async function postComment(kind) {
    const area = kind === "image" ? $("#image-comment") : $("#post-comment");
    const body = area ? area.value.trim() : "";
    if (!body) return;
    const payload = { body, targetKind: kind, idempotencyKey: crypto.randomUUID() };
    if (kind === "image") {
      const image = currentImage();
      if (!image) return;
      payload.assetId = image.assetId;
    } else {
      const target = $("#comment-target");
      if (target) payload.targetKind = target.value;
      if (payload.targetKind === "field") payload.field = "caption";
    }
    try {
      await api("/api/v1/drafts/" + encodeURIComponent(state.draft.id) + "/comments", { method: "POST", body: JSON.stringify(payload) });
      await reloadDraft();
      setStatus("Notiz gespeichert");
    } catch (error) { setStatus(error.message, true); }
  }

  async function addPerson(role) {
    const input = role === "mention" ? $("#mention-handle") : $("#collab-handle");
    const handle = input ? input.value.trim().replace(/^@/, "") : "";
    if (!handle) return;
    try {
      await api("/api/v1/drafts/" + encodeURIComponent(state.draft.id) + "/people", {
        method: "POST", body: JSON.stringify({ handle, role }),
      });
      await reloadDraft();
      setStatus("Person hinzugefügt");
    } catch (error) { setStatus(error.message, true); }
  }

  async function insertMention(handle) {
    state.inspectorTab = "post";
    renderInspector();
    const caption = $("#caption");
    if (!caption) return;
    caption.value = (caption.value + " @" + handle).trim();
    try {
      state.draft = await api("/api/v1/drafts/" + encodeURIComponent(state.draft.id), {
        method: "PATCH",
        headers: { "if-match": '"' + state.draft.revision + '"' },
        body: JSON.stringify({ caption: caption.value }),
      });
      setStatus("Erwähnung eingefügt");
      renderActionBar();
    } catch (error) { setStatus(error.message, true); }
  }

  async function tagClick(img, event) {
    if (!state.tagMode) return;
    const image = currentImage();
    if (!image) return;
    const rect = img.getBoundingClientRect();
    const natural = img.naturalWidth / img.naturalHeight;
    const box = rect.width / rect.height;
    let w = rect.width, h = rect.height, ox = 0, oy = 0;
    if (natural > box) { h = rect.width / natural; oy = (rect.height - h) / 2; }
    else { w = rect.height * natural; ox = (rect.width - w) / 2; }
    const x = (event.clientX - rect.left - ox) / w;
    const y = (event.clientY - rect.top - oy) / h;
    if (x < 0 || x > 1 || y < 0 || y > 1) { setStatus("Klick außerhalb des Bildes", true); return; }
    const handle = window.prompt("Öffentlicher Handle (ohne @) – zählt erst nach Bestätigung:");
    if (!handle) return;
    try {
      await api("/api/v1/drafts/" + encodeURIComponent(state.draft.id) + "/people", {
        method: "POST",
        body: JSON.stringify({ handle, role: "image_tag", assetId: image.assetId, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 }),
      });
      state.tagMode = false;
      await reloadDraft();
    } catch (error) { setStatus(error.message, true); }
  }

  document.addEventListener("click", (event) => {
    const el = event.target;
    if (!el || typeof el.closest !== "function") return;
    const button = el.closest("button");
    const view = button && button.dataset.view;
    if (view) { switchView(view); return; }
    if (button && button.id === "operator-toggle") {
      const panel = $("#operator-panel");
      const open = panel.classList.toggle("hidden") === false;
      button.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) void loadOperator();
      return;
    }
    const draftButton = el.closest("[data-draft]");
    if (draftButton) { void openDraft(draftButton.dataset.draft); return; }
    const tile = el.closest(".lt-tile");
    if (tile && !button) {
      state.selectedAssetId = tile.dataset.asset;
      renderEditor();
      focusSelectedTile();
      return;
    }
    if (el.id === "main-image" || el.id === "zoom-image") { void tagClick(el, event); return; }
    if (!button || !state.draft) return;
    const mode = button.dataset.mode;
    if (mode) {
      if (mode === "image") { state.fitFor = null; state.zoom = 100; }
      state.reviewMode = mode;
      renderEditor();
      return;
    }
    if (button.id === "mode-close") { state.reviewMode = ""; renderEditor(); return; }
    const tab = button.dataset.tab;
    if (tab) { state.inspectorTab = tab; renderInspector(); return; }
    if (button.id === "prev-image" || button.id === "next-image") {
      const list = mainImages();
      const step = button.id === "prev-image" ? -1 : 1;
      const next = Math.max(0, Math.min(list.length - 1, currentIndex() + step));
      if (list[next]) { state.selectedAssetId = list[next].assetId; renderEditor(); }
      return;
    }
    if (button.dataset.op) {
      const assetId = button.dataset.asset;
      const index = mainImages().findIndex((image) => image.assetId === assetId);
      const op = button.dataset.op;
      if (op === "remove") removeImage(assetId);
      else if (op === "cover") void moveImage(assetId, 0);
      else if (op === "up" && index > 0) void moveImage(assetId, index - 1);
      else if (op === "down" && index >= 0 && index < mainImages().length - 1) void moveImage(assetId, index + 1);
      return;
    }
    if (button.id === "undo-btn") { void undo(); return; }
    if (button.id === "tag-mode") { state.tagMode = !state.tagMode; renderEditor(); return; }
    if (button.id === "expand-caption") { state.captionExpanded = !state.captionExpanded; renderEditor(); return; }
    if (button.dataset.zoom) {
      state.zoom = button.dataset.zoom === "100" ? 100 : Math.max(40, Math.min(300, state.zoom + Number(button.dataset.zoom)));
      renderEditor();
      return;
    }
    if (button.id === "coverage-toggle") {
      const detail = $("#coverage-detail");
      const open = detail.classList.toggle("hidden") === false;
      button.textContent = open ? "Tabelle verbergen" : "Tabelle anzeigen";
      return;
    }
    if (button.dataset.action) {
      const action = button.dataset.action;
      if (action === "image") {
        state.selectedAssetId = button.dataset.asset;
        state.inspectorTab = "image";
        state.reviewMode = "image";
        renderEditor();
      } else if (action === "people" || action === "suggestions") {
        state.inspectorTab = action;
        renderInspector();
      } else if (action === "conflict") {
        renderConflict();
        setStatus("Revision im Entwurf prüfen und bei Bedarf neu laden");
      } else if (action === "approve") {
        $("#approval-hint").classList.add("shown");
        setStatus("Freigabe ausschließlich im Terminal: igplan approve");
      }
      return;
    }
    if (button.dataset.send) { void postComment(button.dataset.send); return; }
    if (button.dataset.add) { void addPerson(button.dataset.add); return; }
    if (button.dataset.accept) {
      void api("/api/v1/suggestions/" + encodeURIComponent(button.dataset.accept) + "/accept", { method: "POST" })
        .then(() => reloadDraft()).then(() => setStatus("Vorschlag übernommen")).catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.discard) {
      void api("/api/v1/suggestions/" + encodeURIComponent(button.dataset.discard) + "/discard", { method: "POST" })
        .then(() => reloadDraft()).then(() => setStatus("Vorschlag verworfen")).catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.confirm) {
      void api("/api/v1/people/" + encodeURIComponent(button.dataset.confirm) + "/confirm", { method: "PATCH" })
        .then(() => reloadDraft()).catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.person) {
      void api("/api/v1/people/" + encodeURIComponent(button.dataset.person), { method: "DELETE" })
        .then(() => reloadDraft()).catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.insert) { void insertMention(button.dataset.insert); return; }
  });

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (!el || typeof el.matches !== "function") return;
    if (el.matches("[data-alt]")) {
      void api("/api/v1/drafts/" + encodeURIComponent(state.draft.id) + "/images/" + encodeURIComponent(el.dataset.alt), {
        method: "PATCH", body: JSON.stringify({ altText: el.value }),
      }).then(() => setStatus("Alt-Text gespeichert")).catch((error) => setStatus(error.message, true));
    } else if (el.id === "risk-toggle" || el.id === "pure-toggle") {
      state.pureImage = el.id === "pure-toggle" ? el.checked : state.pureImage;
      state.showRisk = el.id === "risk-toggle" ? el.checked : state.showRisk;
      renderEditor();
    } else if (el.id === "risk-top" || el.id === "risk-bottom") {
      const key = el.id === "risk-top" ? "top" : "bottom";
      state.riskZones = { ...state.riskZones, [key]: clamp(Number(el.value), state.riskZones[key], 60) };
      store.riskZones = state.riskZones;
      renderEditor();
    } else if (el.id === "reviewed-toggle") {
      const assetId = currentImage() ? currentImage().assetId : null;
      if (assetId) { state.reviewedAssets[assetId] = el.checked; renderActionBar(); }
    } else if (el.id === "coverage-definition") {
      loadArchive().catch((error) => setStatus(error.message, true));
    } else if (el.id === "coverage-filter") {
      applyCoverageFilter();
    }
  });

  document.addEventListener("input", (event) => {
    const el = event.target;
    if (!el || el.id !== "caption" || !state.draft) return;
    clearTimeout(captionTimer);
    const value = el.value;
    const draftId = state.draft.id;
    const revision = state.draft.revision;
    captionTimer = setTimeout(async () => {
      // Abort when the draft changed or was reloaded meanwhile: a late PATCH
      // would otherwise write this caption into another draft or a stale revision.
      if (!state.draft || state.draft.id !== draftId || state.draft.revision !== revision) return;
      try {
        const updated = await api("/api/v1/drafts/" + encodeURIComponent(draftId), {
          method: "PATCH",
          headers: { "if-match": '"' + revision + '"' },
          body: JSON.stringify({ caption: value }),
        });
        if (!state.draft || state.draft.id !== draftId) return;
        state.draft = updated;
        setStatus("gespeichert");
        renderActionBar();
      } catch (error) {
        setStatus(error.message, true);
        if (error.status === 409) { state.conflict = state.draft.revision + 1; renderConflict(); renderActionBar(); }
      }
    }, 500);
  });

  document.addEventListener("keydown", (event) => {
    const active = document.activeElement;
    if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
    if (!state.selectedAssetId || !event.target.closest("#lighttable")) return;
    const keys = ["ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const list = mainImages().map((image) => image.assetId);
    const index = list.indexOf(state.selectedAssetId);
    const target = event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : event.key === "ArrowUp" ? index - 1 : index + 1;
    void moveImage(state.selectedAssetId, target);
  });

  document.addEventListener("dragstart", (event) => {
    const tile = event.target.closest(".lt-tile");
    if (!tile) return;
    dragAssetId = tile.dataset.asset;
    tile.classList.add("dragging");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  document.addEventListener("dragover", (event) => {
    if (event.target.closest("#lighttable")) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    const tile = event.target.closest(".lt-tile");
    if (!tile || !dragAssetId) return;
    event.preventDefault();
    const target = mainImages().findIndex((image) => image.assetId === tile.dataset.asset);
    void moveImage(dragAssetId, target);
    dragAssetId = null;
  });
  document.addEventListener("dragend", () => {
    $$(".lt-tile.dragging").forEach((tile) => tile.classList.remove("dragging"));
    dragAssetId = null;
  });

  void loadDrafts().catch((error) => setStatus(error.message, true));
})();
`;
