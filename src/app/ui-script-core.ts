/**
 * Client core for the embedded, framework-free UI. This string is concatenated
 * with the render/event fragments into one inline <script> by ui-script.ts.
 * German UI, English identifiers. No backticks or template placeholders here:
 * the fragment is itself a JavaScript template literal.
 */
export const CORE = `
(() => {
  const csrf = document.querySelector("meta[name=csrf-token]").content;
  // Role of the acting person (#53). The server is authoritative; this only
  // hides actions a viewer may not perform (defense in depth).
  const role = document.body.dataset.role || "operator";
  const canEdit = role !== "viewer";
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const ICONS = {
    heart: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 20.8S4.3 16 2.3 11.5A5.3 5.3 0 0 1 12 6.2a5.3 5.3 0 0 1 9.7 5.3C19.7 16 12 20.8 12 20.8z"/></svg>',
    comment: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5z"/></svg>',
    share: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg>',
    save: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4z"/></svg>',
  };
  const LABELS = {
    format: { feed: "Feed", story: "Story", carousel: "Karussell", reel: "Reel" },
    draftStatus: { draft: "Entwurf", scheduled: "geplant", published: "veröffentlicht", failed: "fehlgeschlagen" },
    policy: { green: "grün", yellow: "gelb", red: "rot", unknown: "unbekannt" },
    role: { mention: "Erwähnung", collaborator: "Co-Autor", image_tag: "Bildmarkierung" },
    commentStatus: { open: "offen", resolved: "erledigt", dismissed: "verworfen" },
    target: { post: "Beitrag", image: "Bild", field: "Feld" },
    suggestionStatus: { proposed: "vorgeschlagen", accepted: "übernommen", discarded: "verworfen", stale: "veraltet" },
    ideaKind: { new: "neu", anniversary: "Jahrestag", season: "Saison", keyword: "Stichwort" },
    coverageState: {
      feed_published: "Feed-Beitrag veröffentlicht",
      story_reel_or_collab: "nur Story/Reel oder Kooperation",
      planned: "geplant",
      draft_exists: "Entwurf vorhanden",
      check_mapping: "Zuordnung prüfen",
      no_hit_in_checked_range: "kein Treffer im geprüften Bereich",
      coverage_unclear: "Abdeckung unklar",
      postponed_or_excluded: "zurückgestellt oder ausgeschlossen",
    },
    dataQuality: { ok: "ok", partial: "teilweise", unclear: "unklar" },
    login: { instagram_login: "Instagram-Login", unified_login: "Unified Login" },
  };
  const WARN_LABELS = { yellow: "gelb", red: "rot", unknown: "unbekannt" };
  const label = (map, value) => map[value] ?? String(value ?? "");
  const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
  const fmtDateTime = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso ?? "") : d.toLocaleString("de-AT", { dateStyle: "medium", timeStyle: "short" }); };
  const fmtDate = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso ?? "") : d.toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" }); };
  const ago = (iso) => {
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return "";
    const min = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (min < 60) return Math.max(1, min) + " Min.";
    const hours = Math.round(min / 60);
    if (hours < 24) return hours + " Std.";
    const days = Math.round(hours / 24);
    return days < 30 ? days + " Tg." : fmtDate(iso);
  };
  const clamp = (n, d, max) => typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : d;
  const store = {
    get riskZones() { try { const v = JSON.parse(localStorage.getItem("igplan.riskZones")); return v && typeof v === "object" ? { top: clamp(v.top, 10, 60), bottom: clamp(v.bottom, 18, 60) } : { top: 10, bottom: 18 }; } catch { return { top: 10, bottom: 18 }; } },
    set riskZones(v) { localStorage.setItem("igplan.riskZones", JSON.stringify(v)); },
  };

  const state = {
    drafts: [], draft: null, comments: [], suggestions: [],
    selectedAssetId: null, inspectorTab: "image", reviewMode: "", view: "drafts",
    tagMode: false, pureImage: false, showRisk: false, riskZones: store.riskZones, zoom: 100, fitFor: null,
    captionExpanded: false, conflict: null, pollTimer: null,
    operator: null, operatorLoaded: false, operatorError: false, globalError: false, agentOpen: false,
    oauth: null, oauthLoaded: false, oauthTimer: null,
    agentCompactOpen: false, reviewed: {}, markAllowed: {},
    undoStack: [], pendingRemovals: {}, coverageRows: [], ideas: [],
    decisions: [], decisionSuggestions: {}, decisionFilters: { kind: "all", draft: "all", state: "all" },
    decisionLoadSeq: 0, previewSuggestionId: null,
    archiveLinks: [], archivePicks: [], sheetOpen: false,
    sheetDraft: null, sheetIssues: [], sheetSuggestions: [], sheetStale: false, sheetTrigger: null, agentTrigger: null,
    proposals: [],
    // Profile preview (#102): account filter, reschedule dialog, compose form
    // and the lazily loaded Insights best-times answer.
    profile: {
      account: "all", format: "all", group: false, dialog: null, compose: null, insights: null,
      insightsLoaded: false, insightsLoading: false, lastRefresh: Date.now(),
    },
  };

  async function api(path, options = {}) {
    if (!canEdit && options.method && !["GET", "HEAD"].includes(String(options.method).toUpperCase())) {
      setStatus("Diese Rolle darf nur lesen.", true);
      throw new Error("role viewer is read-only");
    }
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: { "content-type": "application/json", "x-csrf-token": csrf, ...(options.headers || {}) },
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!response.ok) {
      const message = data && data.error ? data.error.code + ": " + data.error.message : "HTTP " + response.status;
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function setStatus(text, isError) {
    const el = $("#status");
    if (!el) return;
    el.textContent = text;
    el.className = isError ? "error" : "muted";
    if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ""; }, 4000);
  }

  // Short-lived confirmation toast: visible feedback for actions whose effect
  // is otherwise invisible (copy) or easy to miss in the small header status.
  // The element stays rendered as a visually hidden live region when idle, so
  // a text change is a real live-region update for screen readers.
  let toastTimer = null;
  function feedbackHost() {
    const sheet = $("#agent-sheet");
    return sheet && !sheet.classList.contains("hidden") ? $("#agent-content") : document.body;
  }
  function toast(text, isError) {
    const el = $("#toast");
    if (!el) return;
    // Feedback from inside a modal must live inside that modal's subtree.
    const host = feedbackHost();
    if (host && el.parentNode !== host) {
      // Never relocate a live region while it still holds its previous
      // message: insertion would announce that old message again.
      el.textContent = "";
      el.className = "toast idle";
      host.appendChild(el);
    }
    el.className = "toast" + (isError ? " error" : "");
    el.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.textContent = ""; el.className = "toast idle"; }, 2600);
  }

  function previewUrl(assetId) { return "/api/v1/media/" + encodeURIComponent(assetId) + "/preview"; }
  function archiveThumbUrl(mediaId) { return "/api/v1/archive/media/" + encodeURIComponent(mediaId) + "/thumbnail"; }

  // One pending caption edit, shared by the debounce timer and explicit flushes.
  let captionTimer = null;
  let pendingCaption = null;
  async function saveCaption(draftId, revision, value) {
    if (!state.draft || state.draft.id !== draftId || state.draft.revision !== revision) return false;
    if (state.draft.caption === value) return false;
    try {
      const updated = await api("/api/v1/drafts/" + encodeURIComponent(draftId), {
        method: "PATCH", headers: { "if-match": '"' + revision + '"' },
        body: JSON.stringify({ caption: value }),
      });
      if (!state.draft || state.draft.id !== draftId) return false;
      state.draft = updated;
      const entry = state.drafts.find((item) => item.id === draftId);
      if (entry) { entry.caption = value; if (entry.detail) entry.detail.caption = value; }
      setStatus("gespeichert");
      renderActionBar();
      return true;
    } catch (error) {
      setStatus(error.message, true);
      if (error.status === 409) {
        state.conflict = revision + 1;
        renderConflict(); renderActionBar(); renderDecisionPanel();
      }
      return false;
    }
  }
  async function flushCaption() {
    if (!pendingCaption) return;
    const pending = pendingCaption;
    clearTimeout(captionTimer);
    captionTimer = null;
    pendingCaption = null;
    await saveCaption(pending.draftId, pending.revision, pending.value);
  }

  function mainImages() {
    if (!state.draft) return [];
    return state.draft.images.filter((image) => image.role === "main" && !state.pendingRemovals[image.assetId]);
  }
  function alternativeIds() {
    if (!state.draft) return [];
    return state.draft.images.filter((image) => image.role !== "main" && !state.pendingRemovals[image.assetId]).map((image) => image.assetId);
  }
  function currentIndex() {
    const list = mainImages();
    const found = list.findIndex((image) => image.assetId === state.selectedAssetId);
    return found < 0 ? (list.length ? 0 : -1) : found;
  }
  function currentImage() { const list = mainImages(); const i = currentIndex(); return i < 0 ? null : list[i]; }
  function imageNumber(assetId) { return mainImages().findIndex((image) => image.assetId === assetId) + 1; }
  function isYellow() { return !!(state.draft && state.draft.policy.yellowAssetIds.length > 0); }
  function authorName(comment) { return comment.author === "agent" ? "Agent" : "Mensch"; }
  function sourceName(comment) { return comment.author === "agent" ? "API" : "UI"; }
  function draftTitle(draft) {
    const first = String(draft.caption || "").split("\\n")[0].trim();
    const title = first || label(LABELS.format, draft.format);
    return title.length > 52 ? title.slice(0, 51) + "…" : title;
  }
  function draftDecision(draft) {
    const policy = draft.policy;
    if (policy && policy.redAssetIds.length) return "Blockiert (rot)";
    if (policy && policy.yellowAssetIds.length) return "Sichtprüfung offen";
    if (draft.status === "scheduled") return "Terminiert";
    return "Bereit zur Prüfung";
  }
  function commentsFor(assetId) { return state.comments.filter((comment) => assetId ? comment.assetId === assetId : comment.targetKind !== "image"); }
  function peopleFor(assetId) { return (state.draft ? state.draft.people || [] : []).filter((person) => assetId ? person.assetId === assetId : true); }
  function noteCount(assetId) { return state.comments.filter((comment) => comment.assetId === assetId && comment.status === "open").length; }

  function openPoints() {
    if (!state.draft) return [];
    const points = [];
    for (const assetId of state.draft.policy.redAssetIds) {
      if (state.pendingRemovals[assetId]) continue;
      points.push({ tone: "red", text: "Bild " + imageNumber(assetId) + " ist rot blockiert", action: "image", assetId });
    }
    for (const assetId of state.draft.policy.yellowAssetIds) {
      if (state.pendingRemovals[assetId] || state.reviewed[state.draft.id + ":" + assetId]) continue;
      points.push({ tone: "yellow", text: "Bild " + imageNumber(assetId) + " braucht Sichtprüfung", action: "image", assetId });
    }
    const unconfirmed = (state.draft.people || []).filter((person) => !person.confirmed).length;
    if (unconfirmed) points.push({ tone: "orange", text: plural(unconfirmed, "Person", "Personen") + " unbestätigt", action: "people" });
    const proposed = state.suggestions.filter((suggestion) => suggestion.status === "proposed").length;
    if (proposed) points.push({ tone: "blue", text: plural(proposed, "Vorschlag", "Vorschläge") + " offen", action: "suggestions" });
    if (state.conflict !== null) points.push({ tone: "red", text: "Änderungskonflikt – Revision neu laden", action: "conflict" });
    if (!points.length) points.push({ tone: "green", text: "Keine offenen Blockaden – Freigabe vorbereiten", action: "approve" });
    return points;
  }

  function pushUndo(entry) {
    state.undoStack.push(entry);
    if (state.undoStack.length > 6) state.undoStack.shift();
    renderUndo();
  }
  function renderUndo() {
    const button = $("#undo-btn");
    if (button) button.disabled = state.undoStack.length === 0;
  }
  async function sendOrder(order) {
    const payload = [...order, ...alternativeIds()];
    await api("/api/v1/drafts/" + encodeURIComponent(state.draft.id) + "/reorder", { method: "POST", body: JSON.stringify({ orderedAssetIds: payload }) });
    await reloadDraft();
  }
  async function moveImage(assetId, targetIndex) {
    const list = mainImages().map((image) => image.assetId);
    const from = list.indexOf(assetId);
    if (from < 0 || targetIndex < 0 || targetIndex >= list.length || from === targetIndex) return;
    const next = [...list];
    next.splice(from, 1);
    next.splice(targetIndex, 0, assetId);
    pushUndo({ kind: "reorder", order: list });
    try { await flushPending(); await sendOrder(next); setStatus("Reihenfolge gespeichert"); }
    catch (error) { setStatus(error.message, true); }
  }
  async function commitRemoval(assetId, draftId) {
    const pending = state.pendingRemovals[assetId];
    // A timer from an earlier draft must never remove the same asset id here.
    if (!pending || pending.draftId !== draftId) return;
    delete state.pendingRemovals[assetId];
    if (pending.timer) clearTimeout(pending.timer);
    const index = state.undoStack.findIndex((entry) => entry.kind === "remove" && entry.assetId === assetId && entry.draftId === draftId);
    const entry = index >= 0 ? state.undoStack[index] : null;
    if (index >= 0) state.undoStack.splice(index, 1);
    renderUndo();
    try {
      await api("/api/v1/drafts/" + encodeURIComponent(draftId) + "/images/" + encodeURIComponent(assetId), { method: "DELETE" });
      await reloadDraft();
      setStatus("Bild entfernt");
    } catch (error) {
      // The image still exists server-side: keep the removal visible and undoable.
      if (state.draft && state.draft.id === draftId) {
        pending.timer = null;
        state.pendingRemovals[assetId] = pending;
        if (entry) { entry.timer = null; state.undoStack.splice(Math.min(index, state.undoStack.length), 0, entry); }
        renderUndo();
      }
      setStatus(error.message, true);
    }
  }
  function removeImage(assetId) {
    if (!window.confirm("Dieses Bild aus dem Entwurf entfernen?")) return;
    const list = mainImages().map((image) => image.assetId);
    if (state.selectedAssetId === assetId) state.selectedAssetId = list.find((id) => id !== assetId) || null;
    const entry = { kind: "remove", assetId, draftId: state.draft.id, timer: null };
    state.pendingRemovals[assetId] = entry;
    pushUndo(entry);
    entry.timer = setTimeout(() => { void commitRemoval(assetId, entry.draftId); }, 8000);
    renderEditor();
    setStatus("Bild entfernt – Rückgängig für 8 Sekunden möglich");
  }
  async function flushPending() {
    for (const assetId of Object.keys(state.pendingRemovals)) await commitRemoval(assetId, state.draft.id);
  }
  async function undo() {
    const entry = state.undoStack.pop();
    if (!entry) return;
    try {
      if (entry.kind === "reorder") { await sendOrder(entry.order); setStatus("Sortierung rückgängig gemacht"); }
      else {
        if (entry.timer) clearTimeout(entry.timer);
        delete state.pendingRemovals[entry.assetId];
        state.selectedAssetId = entry.assetId;
        renderEditor();
        focusSelectedTile();
        setStatus("Entfernen rückgängig gemacht");
      }
    } catch (error) { setStatus(error.message, true); }
    renderUndo();
  }

  function stopPolling() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }
  function startPolling() {
    stopPolling();
    const draftId = state.draft.id;
    state.pollTimer = setInterval(async () => {
      if (!state.draft || state.draft.id !== draftId || document.hidden) return;
      try {
        const fresh = await api("/api/v1/drafts/" + encodeURIComponent(draftId));
        if (fresh.revision !== state.draft.revision) {
          const active = document.activeElement;
          const editing = active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
          // An open print is a snapshot: never silently replace it with new data.
          if (state.sheetOpen) {
            state.conflict = fresh.revision; state.sheetStale = true;
            setStatus("Freigabeabzug veraltet – bitte neu laden");
            renderConflict(); renderActionBar(); renderDecisionPanel(); renderSheet();
          } else if (!editing) { await openDraft(draftId); setStatus("Entwurf wurde außerhalb geändert – neu geladen"); }
          else { state.conflict = fresh.revision; renderConflict(); renderActionBar(); renderDecisionPanel(); }
        }
      } catch { /* transient poll errors stay silent */ }
    }, 5000);
    state.pollTimer.unref && state.pollTimer.unref();
  }
`;
