/**
 * Rendering fragment: draft gallery, image stage, carousel light table and the
 * context-sensitive inspector. Concatenated into one inline <script>.
 */
export const RENDER = `
  function renderGallery() {
    const host = $("#draft-gallery");
    if (!host) return;
    if (!state.drafts.length) {
      host.innerHTML = '<div class="gallery-empty muted">Noch kein Entwurf. Über die CLI oder den OpenCode-Skill anlegen.</div>';
      return;
    }
    host.innerHTML = state.drafts.map((draft) => {
      const cover = (draft.images || []).find((image) => image.role === "main") || (draft.images || [])[0];
      const decision = draftDecision(draft);
      const active = state.draft && state.draft.id === draft.id;
      const thumb = cover
        ? '<img src="' + previewUrl(cover.assetId) + '" alt="' + esc(cover.altText || draftTitle(draft)) + '">'
        : '<div class="thumb-empty">kein Bild</div>';
      return '<button class="gallery-card' + (active ? ' active' : '') + '" data-draft="' + esc(draft.id) + '">' +
        '<span class="gallery-thumb">' + thumb + '</span>' +
        '<span class="gallery-card-body">' +
          '<strong>' + esc(draftTitle(draft)) + '</strong>' +
          '<span class="muted">' + esc(label(LABELS.format, draft.format)) + ' · Rev. ' + esc(draft.revision) + '</span>' +
          '<span class="decision' + (decision.indexOf("offen") >= 0 || decision.indexOf("Blockiert") >= 0 ? ' attention' : '') + '">' + esc(decision) + '</span>' +
        '</span></button>';
    }).join("");
    $("#gallery-count").textContent = state.drafts.length + (state.drafts.length === 1 ? " Entwurf" : " Entwürfe");
  }

  function renderConflict() {
    const el = $("#conflict-banner");
    if (!el) return;
    el.classList.toggle("hidden", state.conflict === null);
    if (state.conflict === null) { el.textContent = ""; return; }
    el.textContent = "Dieser Entwurf wurde zwischenzeitlich geändert (Rev. " + state.conflict + "). ";
    const button = document.createElement("button");
    button.className = "btn";
    button.textContent = "Neu laden";
    button.onclick = () => { void openDraft(state.draft.id); };
    el.appendChild(button);
  }

  function commentCard(comment) {
    return '<div class="comment ' + (comment.author === "agent" ? "agent" : "human") + '">' +
      '<div class="comment-head"><strong>' + esc(authorName(comment)) + '</strong>' +
      '<span class="badge">' + esc(sourceName(comment)) + '</span>' +
      '<span class="muted">' + esc(label(LABELS.target, comment.targetKind)) +
      (comment.assetId ? " · " + esc(comment.assetId.slice(-6)) : "") + '</span></div>' +
      '<div class="comment-body">' + esc(comment.body) + '</div>' +
      '<div class="muted small">' + esc(label(LABELS.commentStatus, comment.status)) + ' · Rev. ' + esc(comment.sourceRevision) + '</div></div>';
  }

  function peopleChip(person) {
    const confirmed = !!person.confirmed;
    const position = person.role === "image_tag" && typeof person.x === "number" && typeof person.y === "number"
      ? " (" + Math.round(person.x * 100) + " % / " + Math.round(person.y * 100) + " %)" : "";
    return '<span class="tag' + (confirmed ? '' : ' unconfirmed') + '">' + esc(person.handle) +
      ' · ' + esc(label(LABELS.role, person.role)) + esc(position) +
      (confirmed ? ' <span class="badge">bestätigt</span>' : '<button data-confirm="' + esc(person.id) + '" title="Handle bestätigen">✓</button>') +
      (person.role === "mention" ? '<button data-insert="' + esc(person.handle) + '" title="in Caption einfügen">@</button>' : '') +
      '<button data-person="' + esc(person.id) + '" title="entfernen">✕</button></span>';
  }

  function renderStage() {
    const list = mainImages();
    const index = currentIndex();
    const image = index >= 0 ? list[index] : null;
    const media = image
      ? '<img id="main-image" src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "Vorschau") + '">'
      : '<div class="media-empty muted">Kein Bild im Entwurf</div>';
    const flags = image ? (state.draft.policy.yellowAssetIds.includes(image.assetId)
      ? '<span class="badge yellow">gelb</span>' : '') +
      (noteCount(image.assetId) ? '<span class="badge">' + noteCount(image.assetId) + ' Notiz(en)</span>' : '') : "";
    return '<div class="stage" id="stage">' +
      '<div class="stage-canvas">' + media +
        '<div class="stage-corner top">' + (index >= 0 ? 'Bild ' + (index + 1) + ' / ' + list.length : '–') + '</div>' +
        '<div class="stage-corner bottom">' + flags + (image && index === 0 ? '<span class="badge cover">Titelbild</span>' : '') + '</div>' +
      '</div>' +
      '<div class="stage-controls">' +
        '<button class="btn" id="prev-image" ' + (index <= 0 ? 'disabled' : '') + '>←</button>' +
        '<span class="muted">' + (index >= 0 ? index + 1 : 0) + ' / ' + list.length + '</span>' +
        '<button class="btn" id="next-image" ' + (index < 0 || index >= list.length - 1 ? 'disabled' : '') + '>→</button>' +
        '<button class="btn' + (state.tagMode ? ' primary' : '') + '" id="tag-mode" ' + (state.draft.policy.canAddPeople ? '' : 'disabled') + '>' +
          (state.tagMode ? 'Markierung beenden' : 'Person markieren') + '</button>' +
        (!state.draft.policy.canAddPeople ? '<span class="muted">bei gelb gesperrt</span>' : '') +
      '</div>' +
      '<div id="aspect-warning" class="warn hidden"></div>' +
    '</div>';
  }

  function renderLightTable() {
    const list = mainImages();
    const tiles = list.map((image, index) => {
      const selected = image.assetId === state.selectedAssetId;
      const notes = noteCount(image.assetId);
      const yellow = state.draft.policy.yellowAssetIds.includes(image.assetId);
      const title = image.altText || "Bild " + (index + 1);
      return '<div class="lt-tile' + (selected ? ' selected' : '') + (index === 0 ? ' cover' : '') + (yellow ? ' yellow' : '') + '"' +
        ' data-asset="' + esc(image.assetId) + '" tabindex="0" draggable="true" aria-label="Bild ' + (index + 1) + '">' +
        '<span class="lt-num">' + String(index + 1).padStart(2, "0") + '</span>' +
        '<span class="lt-thumb"><img src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "") + '"></span>' +
        '<span class="lt-meta"><strong>' + esc(title.length > 26 ? title.slice(0, 25) + "…" : title) + '</strong>' +
        '<span class="muted small">#' + esc(image.assetId.slice(-6)) + '</span></span>' +
        '<span class="lt-flags">' + (yellow ? '<span class="badge yellow">gelb</span>' : '') +
          (notes ? '<span class="badge note">' + notes + ' Notiz(en)</span>' : '') +
          (index === 0 ? '<span class="badge cover">Titel</span>' : '') + '</span>' +
        '<span class="lt-ops">' +
          '<button data-op="up" data-asset="' + esc(image.assetId) + '" title="nach vorne" ' + (index === 0 ? 'disabled' : '') + '>↑</button>' +
          '<button data-op="down" data-asset="' + esc(image.assetId) + '" title="nach hinten" ' + (index === list.length - 1 ? 'disabled' : '') + '>↓</button>' +
          '<button data-op="cover" data-asset="' + esc(image.assetId) + '" title="als Titelbild" ' + (index === 0 ? 'disabled' : '') + '>★</button>' +
          '<button data-op="remove" data-asset="' + esc(image.assetId) + '" class="remove" title="entfernen">✕</button>' +
        '</span></div>';
    }).join("");
    return '<div class="lt-toolbar"><div><h3>Karussell-Leuchttisch</h3>' +
      '<div class="muted small">Ziehen zum Sortieren · Pfeiltasten verschieben · Pos1 = Titelbild · Ende = letztes Bild</div></div>' +
      '<button class="btn" id="undo-btn" disabled>↶ Rückgängig</button></div>' +
      '<div id="lighttable" class="lighttable" tabindex="0">' + (tiles || '<div class="muted">Keine Bilder im Entwurf.</div>') + '</div>';
  }

  function renderInspectorImage(image) {
    if (!image) return '<p class="muted">Kein Bild ausgewählt.</p>';
    const notes = commentsFor(image.assetId);
    const people = peopleFor(image.assetId);
    const yellow = state.draft.policy.yellowAssetIds.includes(image.assetId);
    const reviewed = !!state.reviewedAssets[image.assetId];
    return '<div class="insp-title"><h3>Bild ' + imageNumber(image.assetId) + '</h3>' +
      '<span class="muted small">#' + esc(image.assetId.slice(-6)) + '</span></div>' +
      '<label for="alt-input">Alt-Text <span class="muted">(öffentlich)</span></label>' +
      '<input id="alt-input" type="text" data-alt="' + esc(image.assetId) + '" value="' + esc(image.altText) + '">' +
      '<div class="field-note muted small">Direkte Textänderungen gelten als menschliche Änderung.</div>' +
      '<h4>Prüfhinweise</h4>' +
      (yellow ? '<div class="warn">Gelbes Bild: keine Namen, Handles, Tags oder Co-Autoren in öffentlichen Feldern.</div>' : '<p class="muted small">Keine policy-Hinweise für dieses Bild.</p>') +
      '<label class="check"><input type="checkbox" id="reviewed-toggle" ' + (reviewed ? 'checked' : '') + '> Sichtprüfung notiert <span class="muted small">(nur in dieser Ansicht)</span></label>' +
      '<h4>Kommentare zum Bild <span class="badge">' + notes.length + '</span></h4>' +
      (notes.length ? notes.map(commentCard).join("") : '<p class="muted small">Keine Notizen zu diesem Bild.</p>') +
      '<textarea id="image-comment" placeholder="Interne Notiz zu diesem Bild …"></textarea>' +
      '<button class="btn primary" data-send="image">Notiz zum Bild speichern</button>' +
      '<h4>Personen auf diesem Bild</h4>' +
      (people.length ? '<div class="tag-list">' + people.map(peopleChip).join("") + '</div>' : '<p class="muted small">Keine Markierungen auf diesem Bild.</p>');
  }

  function renderInspectorPost() {
    const draft = state.draft;
    const notes = state.comments.filter((comment) => comment.targetKind !== "image");
    return '<div class="insp-title"><h3>Beitrag</h3><span class="badge">' + esc(label(LABELS.format, draft.format)) + '</span></div>' +
      '<label for="caption">Caption <span class="muted">(öffentlich)</span></label>' +
      '<textarea id="caption">' + esc(draft.caption) + '</textarea>' +
      '<div class="field-note muted small">Gespeichert beim Tippen · als menschliche Änderung dokumentiert.</div>' +
      '<h4>Alle Notizen</h4>' +
      (notes.length ? notes.map(commentCard).join("") : '<p class="muted small">Keine Notizen zum Beitrag.</p>') +
      '<textarea id="post-comment" placeholder="Interne Notiz zum Beitrag …"></textarea>' +
      '<div class="row"><select id="comment-target" class="compact"><option value="post">Beitrag</option><option value="field">Feld</option></select>' +
      '<button class="btn primary" data-send="post">Notiz speichern</button></div>';
  }

  function renderInspectorSuggestions() {
    if (!state.suggestions.length) return '<div class="insp-title"><h3>Vorschläge</h3></div><p class="muted">Keine Vorschläge vorhanden.</p><p class="muted small">Der Agent schlägt Änderungen gegen eine bestimmte Revision vor; du entscheidest.</p>';
    return '<div class="insp-title"><h3>Vorschläge</h3><span class="badge">' + state.suggestions.length + '</span></div>' +
      state.suggestions.map((suggestion) => {
        const status = label(LABELS.suggestionStatus, suggestion.status);
        const change = suggestion.changes && typeof suggestion.changes.caption === "string" && Object.keys(suggestion.changes).length === 1
          ? "Caption: " + suggestion.changes.caption : JSON.stringify(suggestion.changes, null, 1);
        return '<div class="suggestion"><div class="comment-head"><strong>Vorschlag</strong><span class="badge">Agent</span>' +
          '<span class="muted small">' + esc(status) + ' · Basis Rev. ' + esc(suggestion.baseRevision) + '</span></div>' +
          '<div class="before-after"><div class="before"><span class="muted small">aktuell</span><div>' + esc(state.draft.caption) + '</div></div>' +
          '<div class="after"><span class="muted small">Vorschlag</span><div>' + esc(change) + '</div></div></div>' +
          (suggestion.status === "proposed" ? '<div class="row"><button class="btn primary" data-accept="' + esc(suggestion.id) + '">Übernehmen</button>' +
            '<button class="btn" data-discard="' + esc(suggestion.id) + '">Verwerfen</button></div>' : '') + '</div>';
      }).join("");
  }

  function renderInspectorPeople() {
    const draft = state.draft;
    const yellow = isYellow();
    const people = peopleFor(null);
    return '<div class="insp-title"><h3>Personen</h3><span class="badge">' + people.length + '</span></div>' +
      (yellow ? '<div class="warn">Gelber Beitrag: keine Erwähnungen, Tags oder Co-Autoren möglich.</div>' : '') +
      '<div class="row"><input type="text" id="mention-handle" class="compact" placeholder="@handle" ' + (yellow ? 'disabled' : '') + '>' +
      '<button class="btn" data-add="mention" ' + (yellow ? 'disabled' : '') + '>Erwähnen</button></div>' +
      '<div class="row"><input type="text" id="collab-handle" class="compact" placeholder="@collaborator" ' + (yellow ? 'disabled' : '') + '>' +
      '<button class="btn" data-add="collaborator" ' + (yellow ? 'disabled' : '') + '>Co-Autor</button></div>' +
      (people.length ? '<div class="tag-list">' + people.map(peopleChip).join("") + '</div>' : '<p class="muted small">Keine Personen erfasst.</p>') +
      '<p class="muted small">Freigabe und Stopp laufen im Terminal: igplan approve · igplan stop-all</p>';
  }

  function renderInspector() {
    const host = $("#inspector");
    if (!host || !state.draft) return;
    const tabs = [["image", "Bild"], ["post", "Beitrag"], ["suggestions", "Vorschläge"], ["people", "Personen"]];
    let body = "";
    if (state.inspectorTab === "post") body = renderInspectorPost();
    else if (state.inspectorTab === "suggestions") body = renderInspectorSuggestions();
    else if (state.inspectorTab === "people") body = renderInspectorPeople();
    else body = renderInspectorImage(currentImage());
    host.innerHTML = '<div class="insp-tabs">' + tabs.map(([key, text]) =>
      '<button data-tab="' + key + '" class="' + (state.inspectorTab === key ? 'active' : '') + '">' + text + '</button>').join("") + '</div>' + body;
  }

  function focusSelectedTile() {
    const tile = $$("#lighttable .lt-tile").find((entry) => entry.dataset.asset === state.selectedAssetId);
    if (tile) tile.focus({ preventScroll: true });
  }

  function renderEditor() {
    const host = $("#draft-editor");
    if (!host || !state.draft) return;
    const draft = state.draft;
    const warnings = draft.policy.warnings.map((warning) =>
      '<div class="warn' + (warning.startsWith("red") ? ' red' : '') + '">' +
      esc(warning.replace(/^(yellow|red|unknown):/, (_, key) => WARN_LABELS[key] + ":")) + '</div>').join("");
    const modes = [["post", "Beitrag"], ["image", "Bild"], ["profile", "Profil"]];
    const center = state.reviewMode ? renderReview() : renderStage();
    host.innerHTML =
      '<div class="editor-top"><div><h2 id="draft-title">' + esc(draftTitle(draft)) + '</h2>' +
      '<div class="muted small">' + esc(label(LABELS.format, draft.format)) + ' · Rev. ' + esc(draft.revision) +
      ' · ' + esc(label(LABELS.draftStatus, draft.status)) + ' · aktualisiert ' + esc(ago(draft.updatedAt)) +
      ' · <span class="tech">#' + esc(draft.id.slice(-8)) + '</span></div></div>' +
      '<div class="mode-switch"><span class="muted small">Prüfmodus</span>' +
      modes.map(([key, text]) => '<button class="btn' + (state.reviewMode === key ? ' primary' : '') + '" data-mode="' + key + '" id="mode-' + key + '">' + text + '</button>').join("") +
      (state.reviewMode ? '<button class="btn" id="mode-close">Schließen</button>' : '') + '</div></div>' +
      '<div id="conflict-banner" class="banner hidden"></div>' + warnings +
      '<div class="editor-columns"><div class="center-col">' + center + renderLightTable() + '</div>' +
      '<aside id="inspector" class="inspector"></aside></div>';
    renderConflict();
    renderInspector();
    renderUndo();
    renderActionBar();
    checkAspect();
  }
`;
