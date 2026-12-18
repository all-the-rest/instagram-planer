/**
 * Rendering fragment for the cross-draft decision inbox: one shared list of
 * open and decided items, before/after suggestion cards and impact preview.
 * Concatenated into one inline <script> by ui-script.ts.
 */
export const DECISIONS = `
  const DECISION_LABELS = { suggestion: "Vorschlag", sight: "Sichtprüfung", person: "Person", conflict: "Konflikt" };

  function suggestionCaption(suggestion) {
    return suggestion && suggestion.changes && typeof suggestion.changes.caption === "string" ? suggestion.changes.caption : "";
  }
  function isStale(suggestion, revision) {
    return suggestion.status === "proposed" && suggestion.baseRevision !== revision;
  }
  function changedFields(suggestion) {
    return Object.keys((suggestion && suggestion.changes) || {}).map((key) => key === "caption" ? "Caption" : key).join(", ");
  }

  /** One suggestion: current caption vs. proposal plus a non-destructive preview. */
  function suggestionCard(suggestion, draft, revision, withActions) {
    const proposed = suggestionCaption(suggestion);
    const stale = isStale(suggestion, revision);
    return '<div class="suggestion' + (stale ? ' stale' : '') + '">' +
      '<div class="comment-head"><strong>Vorschlag</strong><span class="badge">Agent</span>' +
      '<span class="muted small">' + esc(label(LABELS.suggestionStatus, suggestion.status)) + ' · Basis Rev. ' + esc(suggestion.baseRevision) + '</span>' +
      (stale ? '<span class="badge stale">veraltet – Basis Rev. ' + esc(suggestion.baseRevision) + ', aktuell Rev. ' + esc(revision) + '</span>' : '') + '</div>' +
      '<div class="before-after">' +
        '<div class="before"><span class="muted small">vorher · aktuelle Caption</span>' +
        '<div class="caption-text">' + esc(draft.caption) + '</div></div>' +
        '<div class="after"><span class="muted small">nachher · Vorschlag</span>' +
        '<div class="caption-text">' + (proposed ? esc(proposed) : '<span class="muted">Geänderte Felder: ' + esc(changedFields(suggestion)) + '</span>') + '</div></div>' +
      '</div>' +
      (proposed ? (draft.format === "story"
        ? '<div class="impact-preview"><div class="muted small">Story: Die Caption erscheint nicht in der Vorschau – der Vorschlag ändert nur den veröffentlichten Text.</div></div>'
        : '<div class="impact-preview"><div class="muted small">So sähe es aus – noch nicht übernommen</div>' +
          '<div class="mini-preview"><strong>' + esc(accountName()) + '</strong> ' + esc(proposed) + '</div>' +
          '<button class="btn small-btn" data-preview-suggestion="' + esc(suggestion.id) + '">In Beitrags-Vorschau zeigen</button></div>') : '') +
      (withActions ? '<div class="row">' +
        (stale ? '<button class="btn" disabled title="Vorschlag basiert auf einer älteren Revision">Übernehmen</button>'
          : '<button class="btn primary" data-accept="' + esc(suggestion.id) + '">Übernehmen</button>') +
        '<button class="btn" data-discard="' + esc(suggestion.id) + '">Verwerfen</button></div>' : '') +
      '</div>';
  }

  /** Derive one flat list from every draft using only existing API shapes. */
  function collectDecisions() {
    const result = [];
    for (const draft of state.drafts) {
      const detail = draft.detail || draft;
      const revision = detail.revision ?? draft.revision;
      const base = { draftId: draft.id, draftTitle: draftTitle(detail), format: detail.format, revision };
      for (const suggestion of state.decisionSuggestions[draft.id] || []) {
        const stale = isStale(suggestion, revision);
        const done = suggestion.status !== "proposed";
        result.push({ ...base, id: "sug:" + suggestion.id, kind: "suggestion", status: done ? "done" : "open", stale,
          text: done ? "Vorschlag " + label(LABELS.suggestionStatus, suggestion.status) : "Caption-Vorschlag von Agent",
          context: done ? "entschieden · keine Aktion nötig" : stale
            ? "Basis Rev. " + suggestion.baseRevision + " · aktuell Rev. " + revision : "nur nach deiner Entscheidung wirksam",
          suggestion });
      }
      const policy = detail.policy || { yellowAssetIds: [] };
      const mains = (detail.images || []).filter((image) => image.role === "main");
      for (const assetId of policy.yellowAssetIds) {
        const key = draft.id + ":" + assetId;
        const done = !!state.reviewed[key];
        const number = mains.findIndex((image) => image.assetId === assetId) + 1;
        result.push({ ...base, id: "sight:" + key, kind: "sight", status: done ? "done" : "open", assetId,
          text: "Bild " + Math.max(1, number) + (done ? " · Sichtprüfung notiert" : " braucht Sichtprüfung"),
          context: label(LABELS.format, detail.format) + " · manuelle Sichtprüfung" });
      }
      const unconfirmed = (detail.people || []).filter((person) => !person.confirmed).length;
      if (unconfirmed) result.push({ ...base, id: "people:" + draft.id, kind: "person", status: "open",
        text: unconfirmed + " Person(en) unbestätigt", context: "Handles vor Freigabe bestätigen" });
      if (state.draft && state.draft.id === draft.id && state.conflict !== null) {
        result.push({ ...base, id: "conflict:" + draft.id, kind: "conflict", status: "open",
          text: "Änderungskonflikt – Revision " + state.conflict, context: "Entwurf neu laden" });
      }
    }
    return result;
  }

  function renderDecisionPanel() {
    const host = $("#decision-list");
    if (!host) return;
    const all = collectDecisions();
    state.decisions = all;
    const open = all.filter((entry) => entry.status === "open").length;
    const badge = $("#decision-badge");
    if (badge) { badge.textContent = open ? String(open) : ""; badge.classList.toggle("hidden", open === 0); }
    const filters = state.decisionFilters;
    const draftSelect = $("#decision-draft");
    if (draftSelect) {
      draftSelect.innerHTML = '<option value="all">alle Entwürfe</option>' + state.drafts.map((draft) =>
        '<option value="' + esc(draft.id) + '">' + esc(draftTitle(draft.detail || draft)) + '</option>').join("");
      draftSelect.value = filters.draft;
    }
    const kindSelect = $("#decision-kind");
    if (kindSelect) kindSelect.value = filters.kind;
    const stateSelect = $("#decision-state");
    if (stateSelect) stateSelect.value = filters.state;
    const visible = all.filter((entry) =>
      (filters.kind === "all" || entry.kind === filters.kind) &&
      (filters.draft === "all" || entry.draftId === filters.draft) &&
      (filters.state === "all" || entry.status === filters.state));
    if (!visible.length) { host.innerHTML = '<p class="muted">Keine Entscheidungen für diesen Filter.</p>'; return; }
    const groups = state.drafts.map((draft) => ({ draft, entries: visible.filter((entry) => entry.draftId === draft.id) }))
      .filter((group) => group.entries.length);
    host.innerHTML = '<div class="muted small">' + visible.length + ' von ' + all.length + ' Einträgen · offen: ' + open + '</div>' +
      groups.map((group) => {
        const detail = group.draft.detail || group.draft;
        return '<section class="decision-group"><h4>' + esc(draftTitle(detail)) +
          ' <span class="badge">' + esc(label(LABELS.format, detail.format)) + '</span>' +
          ' <span class="muted small">Rev. ' + esc(detail.revision ?? group.draft.revision) + '</span></h4>' +
          group.entries.map((entry) => '<button class="decision-row ' + entry.kind +
            (entry.status === "done" ? ' done' : '') + (entry.stale ? ' stale' : '') + '" data-decision="' + esc(entry.id) + '">' +
            '<span class="badge kind">' + esc(DECISION_LABELS[entry.kind]) + '</span>' +
            (entry.stale ? '<span class="badge stale">veraltet</span>' : '') +
            '<span class="decision-text"><strong>' + esc(entry.text) + '</strong>' +
            '<span class="muted small">' + esc(entry.context) + '</span></span>' +
            '<span class="badge">' + esc(entry.status === "open" ? "offen" : "erledigt") + '</span></button>').join("") + '</section>';
      }).join("");
  }
`;
