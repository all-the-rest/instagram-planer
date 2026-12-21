/**
 * Event fragment: all UI mutations go through the existing local API routes.
 * Delegated listeners keep the dynamic DOM simple. Ends with the boot calls.
 */
export const EVENTS = `
  let dragAssetId = null;

  async function loadDrafts() {
    const data = await api("/api/v1/drafts");
    state.drafts = await Promise.all(data.drafts.map(async (draft) => {
      try {
        const full = await api("/api/v1/drafts/" + encodeURIComponent(draft.id));
        return { ...draft, images: full.images, policy: full.policy, accountId: full.accountId };
      } catch { return { ...draft, images: [] }; }
    }));
    renderGallery();
    void loadDecisions(); void loadProposals().catch(() => {});
  }

  /** Refresh the shared inbox from the existing draft/suggestion routes. */
  async function loadDecisions() {
    const seq = ++state.decisionLoadSeq;
    const loaded = await Promise.all(state.drafts.map(async (draft) => {
      try {
        const [full, suggestions] = await Promise.all([
          api("/api/v1/drafts/" + encodeURIComponent(draft.id)),
          api("/api/v1/drafts/" + encodeURIComponent(draft.id) + "/suggestions"),
        ]);
        return { id: draft.id, full, suggestions: suggestions.suggestions };
      } catch { return { id: draft.id, full: null, suggestions: [] }; }
    }));
    if (seq !== state.decisionLoadSeq) return;
    for (const entry of loaded) {
      state.decisionSuggestions[entry.id] = entry.suggestions;
      const draft = state.drafts.find((item) => item.id === entry.id);
      if (draft && entry.full) draft.detail = entry.full;
    }
    // nextStepFor() reads detail/suggestions, so the home must follow the data.
    renderGallery();
    renderDecisionPanel();
    updateDecisionBadge();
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
    if (state.sheetOpen) renderSheet();
    if (wasLighttable) focusSelectedTile();
    void loadDecisions();
    startPolling();
  }

  async function openDraft(id) {
    setStatus("");
    closeSheet();
    if (state.draft) { await flushCaption(); await flushPending(); }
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
    state.previewSuggestionId = null;
    state.pendingRemovals = {};
    state.undoStack = [];
    state.tagMode = false;
    state.captionExpanded = false;
    state.zoom = 100;
    state.fitFor = null;
    if (state.view !== "drafts") switchView("drafts");
    $("#hero").classList.add("hidden"); hideProfileSection();
    $("#gallery-section").classList.add("hidden-way");
    $("#draft-editor").classList.remove("hidden");
    await loadOperator();
    renderGallery();
    renderEditor();
    $("#back-to-gallery").focus({ preventScroll: true });
    void loadDecisions();
    startPolling();
  }

  async function backToGallery() {
    if (state.draft) { await flushCaption(); await flushPending(); }
    stopPolling();
    state.draft = null;
    state.reviewMode = "";
    state.sheetOpen = false;
    $("#approval-sheet").classList.add("hidden");
    $("#draft-editor").classList.add("hidden");
    $("#gallery-section").classList.remove("hidden-way"); showProfileSection();
    renderGallery();
    renderActionBar();
    renderAccountChip();
    $("#hero").scrollIntoView({ block: "start" });
    $("#gallery-heading").focus({ preventScroll: true });
  }

  async function focusDecision(entry) {
    setStatus("");
    if (!state.draft || state.draft.id !== entry.draftId) await openDraft(entry.draftId);
    if (entry.kind === "suggestion") {
      state.inspectorTab = "suggestions";
      state.previewSuggestionId = entry.suggestion && !isStale(entry.suggestion, entry.revision) ? entry.suggestion.id : null;
      renderEditor();
    } else if (entry.kind === "sight") {
      state.selectedAssetId = entry.assetId;
      state.inspectorTab = "image";
      state.reviewMode = "image";
      renderEditor();
    } else if (entry.kind === "person") {
      state.inspectorTab = "people";
      renderInspector();
    } else if (entry.kind === "conflict") {
      renderConflict();
      setStatus("Revision im geöffneten Entwurf prüfen");
    }
    $("#draft-editor").scrollIntoView({ block: "start" });
    const target = $("#inspector input:not(:disabled), #inspector button:not(:disabled), #conflict-banner button:not(:disabled)");
    if (target) target.focus({ preventScroll: true });
  }

  function switchView(view) {
    setStatus(""); state.view = view;
    $$("nav button").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
    $("#drafts-view").classList.toggle("hidden", view !== "drafts");
    $("#archive-view").classList.toggle("hidden", view !== "archive");
    if (view === "archive") {
      $("#decision-panel").classList.add("hidden");
      $("#decision-toggle").setAttribute("aria-expanded", "false");
      closeAccountPanel(); closeAgent();
      stopPolling(); loadArchive().catch((error) => setStatus(error.message, true));
    } else if (state.draft) startPolling();
    renderActionBar();
    const nav = $("#tab-" + view);
    if (nav) nav.focus({ preventScroll: true });
  }

  async function loadArchive() {
    const definition = $("#coverage-definition").value;
    const coverage = await api("/api/v1/archive/coverage?definition=" + encodeURIComponent(definition));
    state.coverageRows = coverage.rows;
    const [ideas, links] = await Promise.all([
      api("/api/v1/archive/ideas?max=6"),
      api("/api/v1/archive/links"),
    ]);
    state.ideas = ideas.ideas;
    state.archiveLinks = links.links; renderNewDraftForm();
    renderArchive();
    renderSeries();
    renderPickBar();
  }

  function openSheet() {
    dismissFallback(); if (!state.draft) return;
    if (!state.sheetTrigger) {
      const active = document.activeElement;
      state.sheetTrigger = active && active !== document.body && active.id ? "#" + active.id : "#sheet-open";
    }
    state.sheetOpen = true;
    state.sheetDraft = JSON.parse(JSON.stringify(state.draft));
    state.sheetIssues = openPoints().filter((point) => point.action !== "approve");
    state.sheetSuggestions = state.suggestions.slice();
    state.sheetStale = false;
    $("#approval-sheet").classList.remove("hidden");
    renderSheet();
    $("#sheet-close").focus({ preventScroll: true });
    if (!state.operatorLoaded && !state.operatorError) {
      api("/api/v1/operator").then((data) => {
        state.operator = data;
        state.operatorLoaded = true;
        if (state.sheetOpen) renderSheet();
      }).catch(() => {});
    }
  }
  function closeSheet() {
    state.sheetOpen = false;
    state.sheetDraft = null;
    state.sheetIssues = [];
    state.sheetSuggestions = [];
    state.sheetStale = false;
    $("#approval-sheet").classList.add("hidden");
    const trigger = $(state.sheetTrigger || "#sheet-open") || $("#sheet-open");
    if (trigger) trigger.focus({ preventScroll: true });
    state.sheetTrigger = null;
  }
  async function reloadSheet() {
    const id = state.draft.id;
    const trigger = state.sheetTrigger;
    closeSheet();
    await openDraft(id);
    state.sheetTrigger = trigger;
    openSheet();
  }

  async function loadOperator(force) {
    if (state.operatorLoaded && !force) return;
    try {
      state.operator = await api("/api/v1/operator");
      const recovered = state.operatorError;
      state.operatorLoaded = true;
      state.operatorError = false;
      // A successful load clears the outage hint it caused; a drafts failure keeps it.
      if (recovered) state.globalError = false;
      renderOperator();
      renderAccountChip();
      renderAccountPanel();
      if (recovered) renderGlobalHint();
    } catch (error) {
      state.operatorError = true;
      state.globalError = true;
      renderAccountChip();
      renderAccountPanel();
      renderGlobalHint();
      setStatus(error.message, true);
    }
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
    if (handleInfraClick(el, button)) return;
    if (button && button.id === "back-to-gallery") { void backToGallery(); return; }
    const view = button && button.dataset.view;
    if (view) { switchView(view); return; }
    if (button && button.id === "sheet-open") { openSheet(); return; }
    if (button && button.id === "sheet-close") { closeSheet(); return; }
    if (button && button.id === "sheet-reload") { void reloadSheet(); return; }
    if (el.id === "approval-sheet") { closeSheet(); return; }
    if (button && button.dataset.pick) {
      const id = button.dataset.pick;
      state.archivePicks = state.archivePicks.includes(id)
        ? state.archivePicks.filter((entry) => entry !== id) : [...state.archivePicks, id];
      renderSeries();
      renderPickBar();
      return;
    }
    if (button && button.dataset.copySeries) {
      copyIds(seriesIds([button.dataset.copySeries]).join(", "), "IDs für CLI/API kopiert");
      return;
    }
    if (button && button.id === "pick-copy") {
      copyIds(seriesIds(state.archivePicks).join(", "), "IDs für CLI/API kopiert");
      return;
    }
    if (button && button.id === "pick-clear") {
      state.archivePicks = [];
      renderSeries();
      renderPickBar();
      return;
    }
    if (button && button.id === "operator-toggle") {
      const panel = $("#operator-panel");
      const open = panel.classList.toggle("hidden") === false;
      button.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        $("#decision-panel").classList.add("hidden");
        $("#decision-toggle").setAttribute("aria-expanded", "false");
        closeAccountPanel();
        closeAgent();
        void loadOperator();
      }
      return;
    }
    if (button && button.id === "decision-toggle") {
      const panel = $("#decision-panel");
      const open = panel.classList.toggle("hidden") === false;
      button.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        $("#operator-panel").classList.add("hidden");
        $("#operator-toggle").setAttribute("aria-expanded", "false");
        closeAccountPanel();
        closeAgent();
        if (state.view !== "drafts") switchView("drafts");
        void loadDecisions();
      }
      return;
    }
    if (button && button.dataset.decision) {
      const entry = state.decisions.find((item) => item.id === button.dataset.decision);
      if (entry) void focusDecision(entry);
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
    if (mode !== undefined) {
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
        openSheet();
      }
      return;
    }
    if (button.dataset.send) { void postComment(button.dataset.send); return; }
    if (button.dataset.add) { void addPerson(button.dataset.add); return; }
    if (button.dataset.previewSuggestion) {
      state.previewSuggestionId = button.dataset.previewSuggestion;
      state.reviewMode = "post";
      state.inspectorTab = "suggestions";
      renderEditor();
      return;
    }
    if (button.id === "preview-back") { state.previewSuggestionId = null; renderEditor(); return; }
    if (button.dataset.accept) {
      state.previewSuggestionId = null;
      void api("/api/v1/suggestions/" + encodeURIComponent(button.dataset.accept) + "/accept", { method: "POST" })
        .then(() => reloadDraft()).then(() => afterDecision("Vorschlag übernommen"))
        .catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.discard) {
      state.previewSuggestionId = null;
      void api("/api/v1/suggestions/" + encodeURIComponent(button.dataset.discard) + "/discard", { method: "POST" })
        .then(() => reloadDraft()).then(() => afterDecision("Vorschlag verworfen"))
        .catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.allow) {
      const id = button.dataset.allow;
      state.markAllowed[id] = true;
      renderInspector();
      const card = $$("#inspector .person-decision").find((node) => node.dataset.personId === id);
      const next = card && card.querySelector("button:not(:disabled)");
      if (next) next.focus({ preventScroll: true });
      setStatus("Markierung für diese Ansicht zugelassen");
      return;
    }
    if (button.dataset.confirm) {
      void api("/api/v1/people/" + encodeURIComponent(button.dataset.confirm) + "/confirm", { method: "PATCH" })
        .then(() => reloadDraft()).then(() => afterDecision("Identität bestätigt"))
        .catch((error) => setStatus(error.message, true));
      return;
    }
    if (button.dataset.person) {
      void api("/api/v1/people/" + encodeURIComponent(button.dataset.person), { method: "DELETE" })
        .then(() => reloadDraft()).then(() => afterDecision("Markierung entfernt"))
        .catch((error) => setStatus(error.message, true));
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
      const image = currentImage();
      if (image) {
        state.reviewed[state.draft.id + ":" + image.assetId] = el.checked;
        renderActionBar();
        renderDecisionPanel();
        if (el.checked) void afterDecision("Für mich gemerkt", false);
      }
    } else if (el.id === "decision-kind" || el.id === "decision-draft" || el.id === "decision-state") {
      const key = el.id === "decision-kind" ? "kind" : el.id === "decision-draft" ? "draft" : "state";
      state.decisionFilters[key] = el.value;
      renderDecisionPanel();
    } else if (el.id === "coverage-definition") {
      loadArchive().catch((error) => setStatus(error.message, true));
    } else if (el.id === "coverage-filter") {
      applyCoverageFilter();
      renderSeries();
    } else if (el.id === "series-filter") {
      renderSeries();
    }
  });

  document.addEventListener("input", (event) => {
    const el = event.target;
    if (!el || el.id !== "caption" || !state.draft) return;
    clearTimeout(captionTimer);
    // Keep the value so an explicit flush can still save it before navigation.
    pendingCaption = { draftId: state.draft.id, revision: state.draft.revision, value: el.value };
    captionTimer = setTimeout(() => { void flushCaption(); }, 500);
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

  renderAccountChip();
  renderGlobalHint();
  void loadOperator();
  void loadDrafts().catch((error) => {
    state.globalError = true;
    renderGlobalHint();
    setStatus(error.message, true);
  });
})();
`;
