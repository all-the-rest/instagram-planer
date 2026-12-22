import { SLOTS } from "./ui-script-slots.ts";

/**
 * Profile preview fragment (issue #102): the 3-column 1:1 grid of planned and
 * delivered posts, the story list, drag-and-drop rescheduling with automatic
 * slot distribution, local compose and Graph Insights hints.
 *
 * Rescheduling only writes draft schedule fields through the existing
 * PATCH /api/v1/drafts/:id route; approval and publishing stay terminal
 * actions. Every data value goes through esc(), every time through the
 * existing formatters. No DOM access at load time beyond listener wiring.
 */
export const PROFILE = SLOTS + `
  const PROFILE_STATES = {
    draft: { symbol: "○", text: "Entwurf", tone: "muted" },
    planned: { symbol: "◷", text: "geplant", tone: "planned" },
    scheduled: { symbol: "◷", text: "terminiert", tone: "planned" },
    publishing: { symbol: "↻", text: "läuft", tone: "live" },
    published: { symbol: "✓", text: "veröffentlicht", tone: "published" },
    published_with_warnings: { symbol: "✓", text: "veröffentlicht · Hinweise", tone: "warning" },
    failed: { symbol: "!", text: "fehlgeschlagen", tone: "error" },
    needs_reconcile: { symbol: "?", text: "Abgleich nötig", tone: "attention" },
    missed: { symbol: "⏱", text: "verpasst", tone: "error" },
    manual_finish: { symbol: "✎", text: "manuell fertigstellen", tone: "attention" },
    stopped: { symbol: "■", text: "gestoppt", tone: "muted" },
  };
  // A running publish already uses its signed approval: reordering it would
  // only take effect on the next run, so it is not reschedulable.
  const PROFILE_RESCHEDULABLE_STATES = ["planned", "scheduled"];

  function profileAccounts() { return state.operator && !state.operatorError ? state.operator.accounts : []; }
  function hideProfileSection() { const node = $("#profile-section"); if (node) node.classList.add("hidden"); }
  function showProfileSection() { const node = $("#profile-section"); if (node) node.classList.remove("hidden"); }
  function profileEntries() { return (state.operator && state.operator.delivery) || []; }
  function profileVisible() {
    const account = state.profile.account;
    return account === "all" ? profileEntries() : profileEntries().filter((entry) => entry.accountId === account);
  }
  function profilePosts() { return profileVisible().filter((entry) => entry.kind !== "story"); }
  function profileStories() { return profileVisible().filter((entry) => entry.kind === "story"); }
  function profileAt(entry) { return entry.publishedAt || entry.dueAt || entry.scheduledUtc || ""; }
  function profileTime(entry) {
    const at = profileAt(entry);
    return at ? fmtDateTime(at) : "kein Termin";
  }
  function findProfileEntry(draftId, mediaId) {
    return profileEntries().find((entry) => draftId
      ? entry.draftId === draftId
      : mediaId ? entry.mediaId === mediaId : false) || null;
  }
  /**
   * A tile can only be rescheduled when the action really is executable: it
   * is a future, timed draft in a state the reschedule dialog understands.
   */
  function reschedulable(entry) {
    return !!(entry.draftId && PROFILE_RESCHEDULABLE_STATES.includes(entry.state)
      && entry.scheduledUtc && new Date(entry.scheduledUtc).getTime() > Date.now());
  }

  function savedSlots() {
    try { return normalizeSlots(JSON.parse(localStorage.getItem("igplan.slots"))); }
    catch { return defaultSlots(); }
  }
  function saveSlots(slots) {
    try { localStorage.setItem("igplan.slots", JSON.stringify(normalizeSlots(slots))); } catch { /* private mode */ }
  }
  function localStampFromIso(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? localStamp(new Date()) : localStamp(date);
  }
  function nowStamp() { return localStamp(new Date()); }

  function profileInsightsLine() {
    const insights = state.profile.insights;
    if (!state.profile.insightsLoaded) {
      if (!state.profile.insightsLoading) void loadProfileInsights();
      return '<p class="muted small">Beste Zeiten werden geladen …</p>';
    }
    if (!insights || !insights.available) {
      const reason = insights && insights.reason;
      const text = reason === "not_configured" ? "keine Graph-Verbindung eingerichtet"
        : reason === "no_data" ? "keine Online-Follower-Daten vom Konto"
        : "nicht abrufbar (Berechtigung oder Verbindung)";
      return '<p class="muted small">Beste Zeiten: ' + esc(text) + ' – das Grid nutzt neutrale Slots. Keine erfundenen Zeiten.</p>';
    }
    return '<p class="muted small">Beste Zeiten laut Instagram: <strong>' +
      esc(insights.best.map((hour) => pad2(hour) + ":00").join(", ")) +
      '</strong> (online_followers, Stundenangaben von Meta) · nur Planungshilfe, keine automatische Veröffentlichung.</p>';
  }

  async function loadProfileInsights(force) {
    if (state.profile.insightsLoading) return;
    if (state.profile.insightsLoaded && !force) return;
    state.profile.insightsLoading = true;
    try {
      state.profile.insights = await api("/api/v1/insights/best-times");
    } catch {
      state.profile.insights = { available: false, reason: "graph_error", hours: [], best: [] };
    }
    state.profile.insightsLoading = false;
    state.profile.insightsLoaded = true;
    renderProfile();
  }

  function profileCompose() {
    const compose = state.profile.compose;
    if (!compose) return "";
    const ids = availableAssetIds();
    const accounts = profileAccounts();
    const formats = Object.keys(LABELS.format);
    return '<div class="profile-compose" role="region" aria-label="Neuer Beitrag aus lokalen Bildern">' +
      '<div class="profile-compose-head"><strong>Neuer Beitrag aus lokalen Bildern</strong>' +
      '<button class="btn small-btn" data-compose-close>Schließen</button></div>' +
      (compose.error ? '<p class="nd-error" role="alert">' + esc(compose.error) + '</p>' : "") +
      '<div class="row"><label for="profile-compose-format">Format</label>' +
      '<select id="profile-compose-format" class="compact">' + formats.map((format) =>
        '<option value="' + esc(format) + '"' + (compose.format === format ? " selected" : "") + '>' +
        esc(label(LABELS.format, format)) + '</option>').join("") + '</select>' +
      '<label for="profile-compose-time">Termin</label>' +
      '<input id="profile-compose-time" type="datetime-local" value="' + esc(compose.time) + '">' +
      (accounts.length ? '<label for="profile-compose-account">Konto</label>' +
        '<select id="profile-compose-account" class="compact">' + accounts.map((account) =>
          '<option value="' + esc(account.id) + '"' + (compose.accountId === account.id ? " selected" : "") +
          '>@' + esc(account.username) + '</option>').join("") + '</select>' : "") + '</div>' +
      '<fieldset class="profile-compose-media"><legend>Vorhandene lokale Bilder</legend>' +
      (ids.length ? ids.map((id) => '<label class="nd-media"><input type="checkbox" value="' + esc(id) + '"' +
        (compose.assetIds.includes(id) ? " checked" : "") + ' aria-label="Bild ' + esc(id) + ' auswählen">' +
        '<img src="' + previewUrl(id) + '" alt="" loading="lazy">' +
        '<span class="muted small">#' + esc(id.slice(-6)) + '</span></label>').join("")
        : '<p class="muted small">Keine lokalen Bilder bekannt – zuerst im Archiv oder per Upload Bilder anlegen.</p>') +
      '</fieldset>' +
      '<div class="row"><button class="btn primary" data-compose-create' +
      (compose.creating ? " disabled" : "") + '>Beitrag einplanen</button>' +
      '<span class="muted small">Legt einen Entwurf an (optional mit Termin). Freigabe und Veröffentlichung bleiben im Terminal.</span></div></div>';
  }

  function dialogSlotsFromForm() {
    const days = $$("#slot-days input:checked").map((el) => Number(el.value));
    const raw = $("#slot-times") ? $("#slot-times").value : "";
    const times = String(raw || "").split(",").map((value) => value.trim())
      .filter((value) => /^([01]\\d|2[0-3]):[0-5]\\d$/.test(value));
    if (!days.length || !times.length) return normalizeSlots([]);
    return times.map((time) => ({ days, time }));
  }

  function slotPreviewList(dialog) {
    const entries = dialog.order.map((id) => findProfileEntry(id, null));
    return dialog.preview.map((stamp, index) => {
      const entry = entries[index];
      return '<li><span class="slot-time">' + esc(stamp) + '</span> ' +
        '<span class="muted small">' + esc(entry ? entry.title : "Beitrag") + '</span></li>';
    }).join("");
  }
  function refreshSlotPreview() {
    const dialog = state.profile.dialog;
    if (!dialog) return;
    dialog.slots = dialogSlotsFromForm();
    dialog.preview = allocateSlots(nowStamp(), dialog.slots, dialog.order.length);
    const list = $("#slot-preview");
    if (list) list.innerHTML = slotPreviewList(dialog);
    const summary = $("#slot-summary");
    if (summary) summary.textContent = slotsLabel(dialog.slots);
  }

  function profileDialog() {
    const dialog = state.profile.dialog;
    if (!dialog) return "";
    const insights = state.profile.insights;
    const dayOrder = [1, 2, 3, 4, 5, 6, 0];
    const chosenDays = new Set(dialog.slots.flatMap((slot) => slot.days));
    const times = dialog.slotTimes ?? [...new Set(dialog.slots.map((slot) => slot.time))].join(", ");
    const insightsButton = insights && insights.available
      ? '<button class="btn small-btn" data-slot-insights>Beste Zeiten als Slots (' +
        esc(insights.best.map((hour) => pad2(hour) + ":00").join(", ")) + ')</button>'
      : '<span class="muted small">Keine Insights verfügbar – neutrale Slots.</span>';
    const anchorPosition = dialog.order.indexOf(dialog.anchorId) + 1;
    const positionOptions = dialog.order.map((id, index) => {
      const item = findProfileEntry(id, null);
      return '<option value="' + (index + 1) + '"' +
        ((dialog.position ? Number(dialog.position) : anchorPosition) === index + 1 ? " selected" : "") +
        '>' + (index + 1) + '. ' + esc(item ? item.title : "Beitrag") + '</option>';
    }).join("");
    return '<section class="profile-dialog" role="dialog" aria-modal="true" aria-labelledby="reschedule-heading">' +
      '<div class="profile-dialog-head"><h3 id="reschedule-heading" tabindex="-1">Termine neu verteilen</h3>' +
      '<button class="btn small-btn" data-slot-cancel>Abbrechen</button></div>' +
      '<p class="muted small">Umsortieren ändert nur die Terminfelder der Entwürfe über die bestehende PATCH-Route. ' +
      'Freigabe und Veröffentlichung bleiben Terminal-Aktionen.</p>' +
      (dialog.error ? '<p class="nd-error" role="alert">' + esc(dialog.error) + '</p>' : "") +
      '<fieldset id="slot-days" class="slot-days"><legend>Wochentage</legend>' +
      dayOrder.map((day) => '<label class="check"><input type="checkbox" value="' + day + '"' +
        (chosenDays.has(day) ? " checked" : "") + '> ' + WEEKDAYS[day] + '</label>').join("") + '</fieldset>' +
      '<div class="row"><label for="slot-times">Uhrzeiten</label>' +
      '<input id="slot-times" type="text" value="' + esc(times) + '" placeholder="11:30, 18:30">' +
      insightsButton + '</div>' +
      '<p class="muted small">Slots: <span id="slot-summary">' + esc(slotsLabel(dialog.slots)) + '</span></p>' +
      '<ol id="slot-preview" class="slot-preview">' + slotPreviewList(dialog) + '</ol>' +
      '<div class="row"><label for="slot-position">Position</label>' +
      '<select id="slot-position" class="compact">' + positionOptions + '</select>' +
      '<button class="btn small-btn" data-slot-move>An diese Position verschieben</button></div>' +
      '<div class="row"><label for="slot-manual-time">Nur diesen Beitrag verschieben</label>' +
      '<input id="slot-manual-time" type="datetime-local" value="' + esc(dialog.manualTime) + '">' +
      '<button class="btn" data-slot-manual' + (dialog.saving ? " disabled" : "") + '>Neue Zeit bestätigen</button></div>' +
      '<div class="row"><button class="btn primary" data-slot-auto' + (dialog.saving ? " disabled" : "") +
      '>Automatisch neu verteilen</button><span class="muted small">Alle zukünftigen Beiträge werden auf die Slots oben neu verteilt.</span></div>' +
      '</section>';
  }

  /** Escape and the cancel button close the dialog and return focus to it. */
  function closeProfileDialog() {
    const dialog = state.profile.dialog;
    if (!dialog) return;
    state.profile.dialog = null;
    renderProfile();
    if (dialog.anchorId) {
      const trigger = $$("[data-reschedule]").find((node) => node.dataset.reschedule === dialog.anchorId);
      if (trigger) trigger.focus({ preventScroll: true });
    }
  }

  /** Keyboard equivalent of dragging: move the anchor to a chosen position. */
  function moveAnchorToPosition(position) {
    const dialog = state.profile.dialog;
    if (!dialog) return;
    const from = dialog.order.indexOf(dialog.anchorId);
    const to = Math.max(0, Math.min(dialog.order.length - 1, position - 1));
    if (from < 0 || from === to) return;
    dialog.order.splice(from, 1);
    dialog.order.splice(to, 0, dialog.anchorId);
    dialog.position = to + 1;
    dialog.preview = allocateSlots(nowStamp(), dialog.slots, dialog.order.length);
    renderProfile(true);
  }

  /**
   * Keep what somebody typed before a re-render replaces the DOM: open forms
   * must not lose their values (the gallery uses the same rule by skipping
   * renders while focused). Deliberate state changes render with
   * renderProfile(true), so an old DOM value can never overwrite them.
   */
  function captureProfileForm() {
    const dialog = state.profile.dialog;
    if (dialog) {
      const times = $("#slot-times");
      if (times) dialog.slotTimes = times.value;
      const manual = $("#slot-manual-time");
      if (manual) dialog.manualTime = manual.value;
      const position = $("#slot-position");
      if (position) dialog.position = position.value;
    }
    const compose = state.profile.compose;
    if (compose) {
      const time = $("#profile-compose-time");
      if (time) compose.time = time.value;
      const format = $("#profile-compose-format");
      if (format) compose.format = format.value;
      const account = $("#profile-compose-account");
      if (account) compose.accountId = account.value;
    }
  }

  function renderProfile(skipCapture) {
    const host = $("#profile-content");
    if (!host) return;
    if (!skipCapture) captureProfileForm();
    if (!state.operator) {
      host.innerHTML = '<p class="muted small">Profil-Vorschau wird geladen …</p>';
      return;
    }
    const accounts = profileAccounts();
    const posts = profilePosts();
    const stories = profileStories();
    const chips = accounts.length > 1
      ? '<div class="profile-chips" role="group" aria-label="Konto-Filter">' +
        [{ id: "all", username: "Alle Konten" }, ...accounts].map((account) =>
          '<button class="chip' + (state.profile.account === account.id ? " active" : "") +
          '" data-profile-account="' + esc(account.id) + '" aria-pressed="' +
          (state.profile.account === account.id ? "true" : "false") + '">@' +
          esc(account.username) + '</button>').join("") + '</div>'
      : "";
    host.innerHTML = '<div class="profile-toolbar">' + chips +
      '<div class="row"><button class="btn small-btn" data-profile-refresh>Neu laden</button>' +
      (canEdit ? '<button class="btn small-btn" data-new-post>Neuer Beitrag</button>' : "") + '</div></div>' +
      profileInsightsLine() +
      profileCompose() +
      '<div class="profile-grid-wrap"><div class="grid-3 profile-grid">' +
      (posts.length ? posts.map(profileCell).join("")
        : '<div class="profile-empty muted"><strong>Noch nichts eingeplant</strong>' +
          '<span>Geplante Beiträge erscheinen hier als Profil-Vorschau – auch bereits veröffentlichte aus dem Archiv.</span></div>') +
      '</div></div>' +
      '<h3 class="profile-subhead">Stories</h3>' +
      (stories.length ? '<ul class="story-list">' + stories.map(storyRow).join("") + '</ul>'
        : '<p class="muted small">Noch keine Stories eingeplant.</p>') +
      profileDialog();
  }

  async function openProfileEntry(draftId, mediaId) {
    if (!draftId) {
      if (mediaId) switchView("archive");
      return;
    }
    const entry = findProfileEntry(draftId, null);
    await openDraft(draftId);
    if (entry && entry.kind === "story") {
      state.reviewMode = "post";
      renderEditor();
    }
  }

  function futureProfileEntries() {
    return profileVisible()
      .filter(reschedulable)
      .sort((a, b) => String(a.scheduledUtc).localeCompare(String(b.scheduledUtc)));
  }

  function beginReschedule(anchorId, targetId) {
    if (!canEdit) { setStatus("Diese Rolle darf nur lesen.", true); return; }
    const list = futureProfileEntries();
    const order = list.map((entry) => entry.draftId);
    const from = order.indexOf(anchorId);
    if (from < 0) { toast("Nur zukünftige Beiträge lassen sich umsortieren", true); return; }
    if (targetId) {
      const to = order.indexOf(targetId);
      if (to >= 0 && to !== from) { order.splice(from, 1); order.splice(to, 0, anchorId); }
    }
    const anchor = list.find((entry) => entry.draftId === anchorId);
    const slots = savedSlots();
    state.profile.dialog = {
      order, anchorId, slots, slotTimes: null, position: null,
      manualTime: anchor && anchor.scheduledUtc ? localStampFromIso(anchor.scheduledUtc) : nowStamp(),
      preview: allocateSlots(nowStamp(), slots, order.length),
      error: null, saving: false,
    };
    void loadProfileInsights();
    // A fresh dialog: skip the capture so a previous tile's times/position
    // cannot leak into this one.
    renderProfile(true);
    const heading = $("#reschedule-heading");
    if (heading) heading.focus({ preventScroll: true });
  }

  function useInsightSlots() {
    const dialog = state.profile.dialog;
    const insights = state.profile.insights;
    if (!dialog || !insights || !insights.available) return;
    dialog.slots = slotsFromHours(insights.best);
    dialog.slotTimes = null;
    dialog.preview = allocateSlots(nowStamp(), dialog.slots, dialog.order.length);
    // Skip the capture: the stale #slot-times value must not win over the
    // Insight slots we just applied.
    renderProfile(true);
  }

  function scheduleFailure(error) {
    const text = String(error && error.message ? error.message : error);
    if (text.includes("does not exist (DST gap)")) return "Diese Uhrzeit gibt es an diesem Tag nicht (Zeitumstellung) – bitte eine andere Zeit wählen";
    if (text.includes("ambiguous (DST fold)")) return "Diese Uhrzeit ist wegen der Zeitumstellung mehrdeutig – bitte eine andere Zeit wählen";
    if (text.includes("revision is stale")) return "Der Entwurf wurde inzwischen geändert – neu laden und erneut versuchen";
    if (text.includes("must be YYYY-MM-DDTHH:mm")) return "Ungültige Zeitangabe";
    return text;
  }

  /**
   * One PATCH per changed draft through the existing route, then the truth is
   * reloaded: the open draft, the gallery list and the operator projection.
   */
  async function applyScheduleChanges(changes, slots) {
    const dialog = state.profile.dialog;
    if (dialog) { dialog.saving = true; dialog.error = null; renderProfile(); }
    const failed = [];
    for (const change of changes) {
      const known = state.drafts.find((entry) => entry.id === change.id)
        || (state.draft && state.draft.id === change.id ? state.draft : null);
      if (!known) { failed.push("Entwurf " + change.id + " nicht geladen"); break; }
      try {
        await api("/api/v1/drafts/" + encodeURIComponent(change.id), {
          method: "PATCH",
          headers: { "if-match": '"' + known.revision + '"' },
          body: JSON.stringify({ scheduleLocal: change.scheduleLocal }),
        });
      } catch (error) {
        failed.push(scheduleFailure(error));
        break;
      }
    }
    if (slots) saveSlots(slots);
    state.profile.dialog = null;
    if (state.draft) await reloadDraft().catch(() => {});
    await loadDrafts().catch(() => {});
    await loadOperator(true);
    if (failed.length) setStatus("Termin nicht gespeichert: " + failed[0], true);
    else toast(changes.length === 1 ? "Termin gespeichert" : changes.length + " Termine gespeichert");
  }

  async function applyAutoSchedule() {
    const dialog = state.profile.dialog;
    if (!dialog || dialog.saving) return;
    dialog.slots = dialogSlotsFromForm();
    const preview = allocateSlots(nowStamp(), dialog.slots, dialog.order.length);
    const changes = dialog.order
      .map((id, index) => ({ id, scheduleLocal: preview[index] }))
      .filter((change) => !!change.scheduleLocal);
    await applyScheduleChanges(changes, dialog.slots);
  }

  async function applyManualSchedule() {
    const dialog = state.profile.dialog;
    if (!dialog || dialog.saving) return;
    const input = $("#slot-manual-time");
    const time = input ? input.value : dialog.manualTime;
    if (!parseLocalStamp(time)) {
      dialog.error = "Bitte Datum und Uhrzeit wählen";
      renderProfile();
      return;
    }
    await applyScheduleChanges([{ id: dialog.anchorId, scheduleLocal: time }], null);
  }

  function openCompose() {
    if (!canEdit) { setStatus("Diese Rolle darf nur lesen.", true); return; }
    // Two open forms would fight over focus; the compose form wins.
    state.profile.dialog = null;
    const accounts = profileAccounts();
    const next = allocateSlots(nowStamp(), savedSlots(), 1)[0] || "";
    state.profile.compose = {
      assetIds: [], format: "feed", time: next,
      accountId: accounts.length ? accounts[0].id : "", error: null, creating: false,
    };
    if (state.archiveLinks.length === 0) {
      api("/api/v1/archive/links")
        .then((links) => { state.archiveLinks = links.links; renderProfile(); })
        .catch(() => {});
    }
    void loadProfileInsights();
    renderProfile(true);
  }

  async function createFromProfile() {
    const compose = state.profile.compose;
    if (!compose || compose.creating) return;
    if (!compose.assetIds.length) {
      compose.error = "Bitte mindestens ein lokales Bild auswählen";
      renderProfile();
      return;
    }
    compose.creating = true;
    renderProfile();
    // A retry after a failed schedule PATCH must not create a second draft:
    // the created id is remembered until the form succeeds or is closed.
    let created = compose.createdId
      ? { id: compose.createdId, revision: compose.createdRevision }
      : null;
    try {
      if (!created) {
        const payload = { format: compose.format, assetIds: compose.assetIds, caption: "" };
        if (compose.accountId) payload.accountId = compose.accountId;
        created = await api("/api/v1/drafts", { method: "POST", body: JSON.stringify(payload) });
        compose.createdId = created.id;
        compose.createdRevision = created.revision;
      }
      if (compose.time) {
        await api("/api/v1/drafts/" + encodeURIComponent(created.id), {
          method: "PATCH",
          headers: { "if-match": '"' + created.revision + '"' },
          body: JSON.stringify({ scheduleLocal: compose.time }),
        });
      }
      state.profile.compose = null;
      await loadDrafts();
      await loadOperator(true);
      await openDraft(created.id);
      toast(compose.time ? "Beitrag eingeplant" : "Entwurf angelegt");
    } catch (error) {
      compose.creating = false;
      compose.error = (created ? "Entwurf angelegt, Termin aber nicht gespeichert: " : "") +
        (error && error.message ? error.message : String(error));
      renderProfile();
      setStatus(compose.error, true);
    }
  }

  async function refreshProfile(showToast) {
    await loadOperator(true).catch(() => {});
    await loadDrafts().catch(() => {});
    if (showToast) toast("Neu geladen");
  }
  function profileRefreshOnReturn() {
    const now = Date.now();
    if (now - state.profile.lastRefresh < 5000) return;
    state.profile.lastRefresh = now;
    void refreshProfile(false);
  }

  document.addEventListener("visibilitychange", () => { if (!document.hidden) profileRefreshOnReturn(); });
  window.addEventListener("pageshow", profileRefreshOnReturn);

  let profileDragId = null;
  document.addEventListener("dragstart", (event) => {
    const cell = event.target && event.target.closest ? event.target.closest(".profile-cell[draggable=true]") : null;
    if (!cell) return;
    profileDragId = cell.dataset.profileDraft || null;
    cell.classList.add("dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", profileDragId || "");
    }
  });
  /** The draggable tile under a node: the whole tile is a drop target, the ◷ corner included. */
  function draggableTile(node) {
    const tile = node && node.closest ? node.closest(".profile-tile") : null;
    return tile && tile.querySelector(".profile-cell[draggable=true]") ? tile : null;
  }
  function tileCell(tile) { return tile ? tile.querySelector(".profile-cell[draggable=true]") : null; }
  document.addEventListener("dragover", (event) => {
    const tile = draggableTile(event.target);
    if (!tile || !profileDragId) return;
    event.preventDefault();
    const cell = tileCell(tile);
    if (cell) cell.classList.add("drop-target");
  });
  document.addEventListener("dragleave", (event) => {
    const tile = event.target && event.target.closest ? event.target.closest(".profile-tile") : null;
    const cell = tile ? tile.querySelector(".profile-cell") : null;
    if (cell) cell.classList.remove("drop-target");
  });
  document.addEventListener("drop", (event) => {
    const cell = tileCell(draggableTile(event.target));
    if (!cell || !profileDragId) return;
    event.preventDefault();
    const source = profileDragId;
    const target = cell.dataset.profileDraft;
    profileDragId = null;
    $$(".profile-cell.drop-target").forEach((node) => node.classList.remove("drop-target"));
    if (source && target && source !== target) beginReschedule(source, target);
  });
  document.addEventListener("dragend", () => {
    profileDragId = null;
    $$(".profile-cell.dragging, .profile-cell.drop-target").forEach((node) =>
      node.classList.remove("dragging", "drop-target"));
  });

  document.addEventListener("click", (event) => {
    const el = event.target;
    if (!el || typeof el.closest !== "function") return;
    const accountButton = el.closest("[data-profile-account]");
    if (accountButton) { state.profile.account = accountButton.dataset.profileAccount; renderProfile(); return; }
    if (el.closest("[data-profile-refresh]")) { void refreshProfile(true); return; }
    if (el.closest("[data-new-post]")) { openCompose(); return; }
    if (el.closest("[data-compose-close]")) { state.profile.compose = null; renderProfile(); return; }
    if (el.closest("[data-compose-create]")) { void createFromProfile(); return; }
    const reschedule = el.closest("[data-reschedule]");
    if (reschedule) { beginReschedule(reschedule.dataset.reschedule, null); return; }
    if (el.closest("[data-slot-auto]")) { void applyAutoSchedule(); return; }
    if (el.closest("[data-slot-manual]")) { void applyManualSchedule(); return; }
    if (el.closest("[data-slot-insights]")) { useInsightSlots(); return; }
    if (el.closest("[data-slot-move]")) {
      const select = $("#slot-position");
      if (select) moveAnchorToPosition(Number(select.value));
      return;
    }
    if (el.closest("[data-slot-cancel]")) { closeProfileDialog(); return; }
    const draftTarget = el.closest("[data-profile-draft]");
    if (draftTarget) { void openProfileEntry(draftTarget.dataset.profileDraft, null); return; }
    const mediaTarget = el.closest("[data-profile-media]");
    if (mediaTarget) { void openProfileEntry(null, mediaTarget.dataset.profileMedia); }
  });

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (!el) return;
    const compose = state.profile.compose;
    if (compose && el.id === "profile-compose-format") { compose.format = el.value; return; }
    if (compose && el.id === "profile-compose-time") { compose.time = el.value; return; }
    if (compose && el.id === "profile-compose-account") { compose.accountId = el.value; return; }
    if (compose && el.matches && el.matches("#profile-compose-media input[type=checkbox]")) {
      compose.assetIds = el.checked
        ? [...new Set([...compose.assetIds, el.value])]
        : compose.assetIds.filter((id) => id !== el.value);
      return;
    }
    if (el.matches && (el.matches("#slot-days input") || el.id === "slot-times")) refreshSlotPreview();
    if (el.id === "slot-manual-time" && state.profile.dialog) state.profile.dialog.manualTime = el.value;
  });

  document.addEventListener("keydown", (event) => {
    if (trapDialogFocus(event)) return;
    if (escapeDialog(event)) return;
    const cell = event.target && event.target.closest ? event.target.closest(".profile-cell") : null;
    if (!cell || event.target !== cell) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openProfileEntry(cell.dataset.profileDraft, cell.dataset.profileMedia);
    } else if ((event.key === "t" || event.key === "T") && cell.dataset.profileDraft) {
      event.preventDefault();
      beginReschedule(cell.dataset.profileDraft, null);
    }
  });
`;
