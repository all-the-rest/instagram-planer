/**
 * Rendering fragment: review modes, the always-visible action bar, the
 * creative-first archive and the collapsible operator panel.
 */
export const VIEWS = `
  function storyPreview(list, draft) {
    const index = currentIndex();
    const image = index >= 0 ? list[index] : null;
    const media = image ? '<img src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "") + '">' : '<div class="media-empty">Kein Bild</div>';
    const risk = state.showRisk && !state.pureImage ? '<div class="risk-zone top" style="height:' + state.riskZones.top + '%"></div>' +
      '<div class="risk-zone bottom" style="height:' + state.riskZones.bottom + '%"></div>' : '';
    const chrome = state.pureImage ? '' :
      '<div class="story-chrome"><div>' +
        '<div class="progress">' + list.map((_, i) => '<span class="' + (i === index ? 'on' : '') + '"></span>').join("") + '</div>' +
        '<div class="story-head"><div class="avatar ring"><span></span></div><strong>' + esc(accountName()) + '</strong>' +
        '<span class="time">' + esc(ago(draft.updatedAt)) + '</span><span class="story-close">✕</span></div></div>' +
        '<div class="story-bottom"><div class="story-reply">Antworte auf ' + esc(accountName()) + ' …</div>' + ICONS.heart + ICONS.share + '</div></div>';
    return '<div class="phone story"><div class="story-frame">' + media + risk + chrome + '</div></div>';
  }

  function feedPreview(list, draft) {
    const index = currentIndex();
    const image = index >= 0 ? list[index] : null;
    const media = image ? '<img src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "") + '">' : '<div class="media-empty">Kein Bild</div>';
    const previewSuggestion = state.suggestions.find((suggestion) => suggestion.id === state.previewSuggestionId && typeof suggestion.changes.caption === "string");
    const caption = previewSuggestion ? previewSuggestion.changes.caption : (state.captionExpanded ? draft.caption : draft.caption.slice(0, 140));
    return '<div class="phone feed">' +
      '<div class="ig-head"><div class="avatar ring"><span></span></div><div class="ig-name"><strong>' + esc(accountName()) + '</strong> · ' + esc(ago(draft.updatedAt)) + '</div><span class="ig-more">⋯</span></div>' +
      '<div class="media-stage">' + media + (list.length > 1 ? '<div class="dots">' + list.map((_, i) => '<span class="' + (i === index ? 'on' : '') + '"></span>').join("") + '</div>' : '') + '</div>' +
      '<div class="ig-actions">' + ICONS.heart + ICONS.comment + ICONS.share + '<span class="save">' + ICONS.save + '</span></div>' +
      '<div class="ig-likes"><strong>Gefällt dir</strong></div>' +
      '<div class="ig-caption"><strong>' + esc(accountName()) + '</strong> ' + esc(caption) +
      (!previewSuggestion && draft.caption.length > 140 ? '<button id="expand-caption">' + (state.captionExpanded ? "weniger" : "mehr") + '</button>' : '') + '</div></div>';
  }

  function imageReview(list) {
    const index = currentIndex();
    const image = index >= 0 ? list[index] : null;
    if (!image) return '<div class="review-panel"><p class="muted">Kein Bild zum Prüfen.</p></div>';
    const people = peopleFor(image.assetId).filter((person) => person.role === "image_tag" && typeof person.x === "number" && typeof person.y === "number");
    const markers = people.map((person) => '<div class="review-marker' + (person.confirmed ? '' : ' unconfirmed') + '" style="left:' + (person.x * 100) + '%;top:' + (person.y * 100) + '%" title="' + esc(person.handle) + '">' + esc(person.handle) + '</div>').join("");
    const flags = state.draft.policy.yellowAssetIds.includes(image.assetId) ? '<span class="badge yellow">gelb – Sichtprüfung</span>' :
      state.draft.policy.redAssetIds.includes(image.assetId) ? '<span class="badge red">rot – blockiert</span>' : '<span class="badge">grün</span>';
    return '<div class="review-panel"><div class="review-head"><strong>Bild ' + (index + 1) + ' / ' + list.length + '</strong>' +
      '<span class="muted">große Ansicht mit Prüfmarkierungen</span></div>' +
      '<div class="image-review-canvas"><div class="zoom-wrap" data-fit="' + (state.fitFor === image.assetId ? 'done' : 'pending') +
      '" style="width:' + state.zoom + '%">' +
      '<img id="zoom-image" data-asset="' + esc(image.assetId) + '" src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "Vorschau") + '">' + markers + '</div></div>' +
      '<div class="zoom-controls"><button class="btn" data-zoom="-10">−</button><span class="muted">' + state.zoom + ' %</span>' +
      '<button class="btn" data-zoom="10">+</button><button class="btn" data-zoom="100">100 %</button>' + flags +
      '<span class="muted small">' + people.length + ' Markierung(en)</span></div>' +
      '<div id="aspect-warning" class="warn hidden"></div></div>';
  }

  function profileReview(list) {
    const cells = [];
    for (let i = 0; i < 9; i++) {
      const image = list[i];
      cells.push(image
        ? '<div class="grid-cell"><img src="' + previewUrl(image.assetId) + '" alt="' + esc(image.altText || "") + '"><span class="cell-num">' + (i + 1) + '</span></div>'
        : '<div class="grid-cell empty"><span class="muted">–</span></div>');
    }
    // One draft's images are not separate profile posts: label the grid as an
    // image overview instead of implying nine published posts.
    return '<div class="review-panel"><div class="review-head"><strong>Bildübersicht</strong>' +
      '<span class="muted">3 × 3 · alle Bilder dieses Beitrags; im echten Profil steht dafür nur das Titelbild, die Kacheln sind keine eigenen Beiträge</span></div>' +
      '<div class="grid-3">' + cells.join("") + '</div></div>';
  }

  function renderReview() {
    const list = mainImages();
    const draft = state.draft;
    if (state.reviewMode === "image") return imageReview(list);
    if (state.reviewMode === "profile") return profileReview(list);
    const isStory = draft.format === "story";
    const tools = isStory ? '<div class="review-tools">' +
      '<label class="check"><input type="checkbox" id="risk-toggle" ' + (state.showRisk ? 'checked' : '') + '> Risikobereiche anzeigen</label>' +
      '<label class="check"><input type="checkbox" id="pure-toggle" ' + (state.pureImage ? 'checked' : '') + '> Nur Bild</label>' +
      '<details><summary>Bereiche anpassen</summary><div class="row">' +
      '<label>oben %</label><input type="number" id="risk-top" min="0" max="60" value="' + state.riskZones.top + '">' +
      '<label>unten %</label><input type="number" id="risk-bottom" min="0" max="60" value="' + state.riskZones.bottom + '">' +
      '</div></details></div>' : '';
    const preview = !isStory && state.suggestions.find((suggestion) => suggestion.id === state.previewSuggestionId && typeof suggestion.changes.caption === "string");
    return '<div class="review-panel"><div class="review-head"><strong>Beitrag · ' + esc(label(LABELS.format, draft.format)) + '</strong>' +
      (preview ? '<span class="badge preview-badge">So sähe es aus · Vorschlag nicht übernommen</span>' +
        '<button class="btn" id="preview-back">Aktuelle Caption</button>'
        : '<span class="muted">bewusst aufgerufene Vorschau – kein Dauer-Frame</span>') + '</div>' +
      '<div class="review-center">' + (isStory ? storyPreview(list, draft) : feedPreview(list, draft)) + '</div>' + tools + '</div>';
  }

  /** First look at a photo fits it into the canvas so all markers stay visible. */
  function fitZoom(img) {
    const canvas = $(".image-review-canvas");
    if (!canvas || !img.naturalWidth || state.fitFor === img.dataset.asset) return;
    state.fitFor = img.dataset.asset;
    const width = Math.max(240, canvas.clientWidth - 32);
    const height = Math.max(240, window.innerHeight * 0.7 - 24);
    const ratio = Math.min(width / img.naturalWidth, height / img.naturalHeight, 1);
    const next = Math.max(20, Math.floor(ratio * 100));
    if (next !== state.zoom) { state.zoom = next; renderEditor(); }
  }

  function checkAspect() {
    const img = $("#main-image") || $("#zoom-image");
    const warning = $("#aspect-warning");
    if (!img || !warning) return;
    const check = () => {
      const ratio = img.naturalWidth / img.naturalHeight;
      const isStory = state.draft && state.draft.format === "story";
      const min = isStory ? 0.5 : 0.8;
      const max = isStory ? 0.65 : 1.91;
      if (ratio < min || ratio > max) {
        warning.textContent = "Seitenverhältnis " + ratio.toFixed(2) + " liegt außerhalb " + min + "–" + max + " – Bild wird beschnitten.";
        warning.classList.remove("hidden");
      } else warning.classList.add("hidden");
      if (img.id === "zoom-image") fitZoom(img);
    };
    if (img.complete && img.naturalWidth > 0) check();
    else img.addEventListener("load", check, { once: true });
  }

  function accountName() {
    const account = state.draft ? accountById(state.draft.accountId) : null;
    return account ? account.username : (state.draft && state.draft.accountId ? state.draft.accountId : "Konto unbekannt");
  }

  function renderActionBar() {
    const bar = $("#action-bar");
    const host = $("#action-content");
    if (!bar || !host) return;
    bar.classList.toggle("hidden", !state.draft || state.view === "archive");
    if (!state.draft) { host.innerHTML = ""; return; }
    host.innerHTML = '<span class="action-label">Nächster Schritt</span><div class="action-list">' +
      openPoints().map((point) => '<button class="action ' + point.tone + '" data-action="' + point.action + '"' +
        (point.assetId ? ' data-asset="' + esc(point.assetId) + '"' : '') + '>' + esc(point.text) +
        (point.action === "approve" ? '' : ' →') + '</button>').join("") +
      '</div><span class="action-note muted" id="approval-hint">Für-mich-Merkzettel ist kein Prüfschritt – verbindlich wird die Prüfung mit der Freigabe dokumentiert. Freigabe: igplan approve im Terminal · keine Freigabe über diese UI</span>';
  }

  /** Read-only snapshot of one revision; never silently updated, never a release control. */
  function renderSheet() {
    const host = $("#sheet-content");
    if (!host || !state.draft) return;
    const draft = state.sheetDraft || state.draft;
    const list = (draft.images || []).filter((image) => image.role === "main");
    const required = state.sheetIssues.filter((point) => point.action !== "approve" && point.action !== "suggestions");
    const optionalPoints = state.sheetIssues.filter((point) => point.action === "suggestions");
    const proposals = (state.sheetSuggestions || []).filter((suggestion) => suggestion.status === "proposed");
    const stale = !!state.sheetStale || !!(state.sheetDraft && draft.revision !== state.draft.revision);
    const jobs = state.operator ? state.operator.jobs.filter((job) => job.draftId === draft.id) : [];
    const targets = jobs.length
      ? jobs.map((job) => esc(job.state) + " · " + esc(job.scheduledUtc || "–")).join(", ")
      : "kein geplanter Job – Ziel wird bei der Terminal-Freigabe gebunden";
    // The poll re-renders an open modal; keep focus inside it instead of losing it to <body>.
    const focusId = host.contains(document.activeElement) ? document.activeElement.id : "";
    host.innerHTML = '<div class="sheet-top"><div><h2>Freigabeabzug</h2>' +
      '<p class="muted small">Die Fassung, wie sie veröffentlicht würde – Prüfkopie, keine Freigabe über diese Oberfläche.</p></div>' +
      '<button class="btn" id="sheet-close">Schließen</button></div>' +
      (stale ? '<div class="sheet-stale" role="alert"><strong>Freigabeabzug veraltet – neu laden</strong>' +
        '<span class="muted small">Dieser Abzug zeigt Rev. ' + esc(draft.revision) + ', der Entwurf ist jetzt Rev. ' +
        esc(state.conflict ?? state.draft.revision) + '. Die Fassung wurde nicht still aktualisiert.</span>' +
        '<button class="btn small-btn" id="sheet-reload">Neu laden</button></div>' : '') +
      '<div class="sheet-account"><span class="muted small">Zielkonto dieses Entwurfs</span>' +
      accountTag(draft, "prominent") + '</div>' +
      '<section class="sheet-section"><h3>Vor der Freigabe erforderlich</h3>' +
      (required.length ? '<div class="sheet-issues"><strong>Offene Risiken (' + required.length + ')</strong><ul>' +
        required.map((point) => '<li>' + esc(point.text) + '</li>').join("") + '</ul></div>'
        : '<p class="muted small">Keine offenen Hindernisse in dieser Fassung.</p>') + '</section>' +
      '<section class="sheet-section"><h3>Optionale Vorschläge</h3>' +
      ((optionalPoints.length || proposals.length)
        ? (optionalPoints.length ? '<ul class="sheet-options">' + optionalPoints.map((point) =>
            '<li>' + esc(point.text) + '</li>').join("") + '</ul>' : '') +
          proposals.map((suggestion) => '<div class="sheet-option">Agenten-Vorschlag (Basis Rev. ' +
            esc(suggestion.baseRevision) + '): ' + esc(suggestionCaption(suggestion) || changedFields(suggestion)) + '</div>').join("")
        : '<p class="muted small">Keine offenen Vorschläge – Hindernisse und Vorschläge sind getrennt.</p>') + '</section>' +
      '<section class="sheet-section"><h3>Das wird veröffentlicht</h3>' +
      '<p class="muted small">Öffentlich sind Alt-Texte, Caption und Erwähnungen. Interne Notizen erscheinen hier nicht.</p>' +
      '<h4>Bildfolge (' + list.length + ') · Alt-Texte <span class="public-label">öffentlich</span></h4><div class="sheet-media">' +
      (list.length ? list.map((image, index) => {
        const yellow = draft.policy && draft.policy.yellowAssetIds.includes(image.assetId);
        return '<div class="sheet-tile' + (yellow ? ' yellow' : '') + '"><img src="' + previewUrl(image.assetId) +
          '" alt="' + esc(image.altText || "") + '"><span class="muted small">' + (index + 1) +
          (index === 0 ? " · Titelbild" : "") + ' · ' + esc(image.assetId.slice(-6)) +
          (yellow ? ' · gelb – Sichtprüfung offen' : '') + '</span><span class="sheet-alt"><strong>Alt-Text ' +
          '<span class="public-label">öffentlich</span>:</strong> ' +
          (image.altText ? esc(image.altText) : 'kein Alt-Text hinterlegt') + '</span></div>';
      }).join("") : '<p class="muted">Keine Bilder</p>') + '</div>' +
      '<h4>Caption <span class="public-label">öffentlich – wird veröffentlicht</span></h4>' +
      '<div class="sheet-caption">' + esc(draft.caption) + '</div>' +
      '<h4>Personen-Markierungen <span class="public-label">öffentlich</span></h4>' + ((draft.people || []).length
        ? '<div class="tag-list">' + draft.people.map((person) => '<span class="tag' + (person.confirmed ? '' : ' unconfirmed') +
          '">' + esc(person.handle) + ' · ' + esc(label(LABELS.role, person.role)) +
          ' · ' + (person.confirmed ? 'bestätigt' : 'unbestätigt') + '</span>').join("") + '</div>'
        : '<p class="muted small">keine</p>') +
      '<p class="muted small">Die Markierungs-Erlaubnis wird nicht als Feld gespeichert; für die Freigabe zählt die bestätigte Identität. „Nein, entfernen" löscht die Markierung.</p></section>' +
      '<details class="sheet-meta"><summary id="sheet-details">Technische Details</summary><div class="sheet-grid">' +
      '<div><span class="muted small">Revision</span><br>' + esc(draft.revision) + ' · ' + esc(label(LABELS.draftStatus, draft.status)) + '</div>' +
      '<div><span class="muted small">Format</span><br>' + esc(label(LABELS.format, draft.format)) + '</div>' +
      '<div><span class="muted small">Zeitpunkt / Planung</span><br>' + esc(draft.scheduleLocal || "kein Termin") +
      (draft.scheduleUtc ? " · " + esc(draft.scheduleUtc) : "") + '</div>' +
      '<div><span class="muted small">Aktualisiert</span><br>' + esc(fmtDateTime(draft.updatedAt)) + '</div>' +
      '<div><span class="muted small">Ziel(e)</span><br>' + targets + '</div></div></details>' +
      '<div class="sheet-note"><strong>Verbindliche Freigabe ausschließlich im Terminal:</strong> igplan approve · igplan approval-preview · igplan export. Diese Ansicht ist eine Prüfkopie und löst keine Freigabe aus.</div>';
    if (state.sheetOpen && focusId) {
      const target = stale && focusId === "sheet-close" ? $("#sheet-reload") : $("#" + focusId);
      if (target) target.focus({ preventScroll: true });
    }
  }

  function renderArchive() {
    const ideasHost = $("#ideas");
    if (ideasHost) {
      ideasHost.innerHTML = state.ideas.length ? state.ideas.map((idea) => {
        const row = state.coverageRows.find((entry) => entry.articleId === idea.articleId);
        return '<article class="idea-card"><div class="idea-head"><strong>' + esc(idea.title) + '</strong>' +
          '<span class="badge">' + esc(label(LABELS.ideaKind, idea.kind)) + '</span></div>' +
          '<p class="muted small">' + esc(idea.whyNow) + '</p>' +
          contactSheet(idea.articleId, row) + '</article>';
      }).join("")
        : '<p class="muted">Keine passenden Ideen aus dem Archiv.</p>';
    }
    const filter = $("#coverage-filter");
    if (filter && filter.options.length <= 1) {
      filter.innerHTML = '<option value="all">alle Zustände</option>' + Object.keys(LABELS.coverageState).map((key) =>
        '<option value="' + key + '">' + esc(LABELS.coverageState[key]) + '</option>').join("");
    }
    applyCoverageFilter();
  }

  function applyCoverageFilter() {
    const chosen = $("#coverage-filter") ? $("#coverage-filter").value : "all";
    const rows = state.coverageRows.filter((row) => chosen === "all" || row.state === chosen);
    const tbody = document.querySelector("#coverage-table tbody");
    if (tbody) tbody.innerHTML = rows.map((row) =>
      '<tr><td>' + esc(row.title) + '</td><td>' + esc(label(LABELS.coverageState, row.state)) + '</td>' +
      '<td>' + esc(label(LABELS.dataQuality, row.dataQuality)) + '</td>' +
      '<td>' + esc(row.lastInstagramUse ? fmtDate(row.lastInstagramUse) : "–") + '</td>' +
      '<td>' + esc(row.mainAction) + '</td></tr>').join("") || '<tr><td colspan="5" class="muted">Keine Zeilen für diesen Filter.</td></tr>';
    const summary = $("#coverage-summary");
    if (summary) summary.textContent = rows.length + " von " + state.coverageRows.length + " Artikeln · Filter: " +
      (chosen === "all" ? "alle Zustände" : label(LABELS.coverageState, chosen));
  }

  function renderOperator() {
    const panel = $("#operator-content");
    const overview = state.operator;
    if (!panel || !overview) return;
    const attention = overview.attention.length;
    const badge = $("#operator-badge");
    if (badge) { badge.textContent = attention ? String(attention) : ""; badge.classList.toggle("hidden", attention === 0); }
    const rows = (entries, empty) => entries.length ? entries : '<tr><td colspan="4" class="muted">' + empty + '</td></tr>';
    const accounts = overview.accounts.length ? overview.accounts.map((account) =>
      '<div class="account-row"><strong>' + esc(account.username) + '</strong>' +
      (state.draft && state.draft.accountId === account.id ? ' <span class="badge">aktiv</span>' : '') +
      '<br><span class="muted small">' + esc(label(LABELS.login, account.loginMethod)) + ' · ' + esc(account.externalAccountId) + '</span></div>').join("")
      : '<p class="muted">keine</p>';
    const approvals = rows(overview.approvals.map((approval) => '<tr><td>' + esc(approval.draftId) + '</td><td>' + esc(approval.revision) + '</td><td>' +
      esc(approval.signer) + '</td><td>' + esc(approval.createdAt) + '</td></tr>'), "keine");
    const jobs = rows(overview.jobs.map((job) => '<tr><td>' + esc(job.draftId) + '</td><td>' + esc(job.state) + '</td><td>' +
      esc(job.scheduledUtc || "–") + '</td><td>' + esc(job.accountId || "–") + '</td></tr>'), "keine");
    const attentionRows = rows(overview.attention.map((job) => '<tr><td>' + esc(job.draftId) + '</td><td>' + esc(job.state) + '</td><td>' +
      esc(job.scheduledUtc || "–") + '</td><td>' + esc(job.error || "–") + (job.updatedAt ? " · " + esc(job.updatedAt) : "") + '</td></tr>'), "keine");
    const routes = overview.imageSessions.routes.length ? overview.imageSessions.routes.map((route) =>
      '<div class="tag">' + esc(route.routeName) + ' · ' + esc(route.imageCount) + ' Bilder · bis ' + esc(route.deadlineAt) + '</div>').join("")
      : '<span class="muted small">keine aktiven Bildrouten</span>';
    const sync = overview.lastArchiveSync;
    const syncText = sync ? (label({ success: "erfolgreich", error: "Fehler", running: "läuft", never: "nie" }, sync.status) +
      " · " + (sync.lastSuccessAt ? fmtDateTime(sync.lastSuccessAt) : "nie")) : "keine Aufzeichnung";
    panel.innerHTML = '<div class="operator-grid">' +
      '<section><h4>Konten</h4>' + accounts + '</section>' +
      '<section><h4>Aufmerksamkeit nötig</h4><table class="attention-table"><thead><tr><th>Entwurf</th><th>Status</th><th>Termin</th><th>Grund</th></tr></thead><tbody>' + attentionRows + '</tbody></table></section>' +
      '<section><h4>Offene Jobs</h4><table><thead><tr><th>Entwurf</th><th>Status</th><th>Termin (UTC)</th><th>Konto</th></tr></thead><tbody>' + jobs + '</tbody></table></section>' +
      '<section><h4>Aktive Freigaben</h4><table><thead><tr><th>Entwurf</th><th>Rev.</th><th>Signer</th><th>Zeit</th></tr></thead><tbody>' + approvals + '</tbody></table></section>' +
      '<section><h4>Bildrouten & Archiv-Sync</h4><p>' + routes + '</p><p class="muted small">' + esc(syncText) + '</p></section>' +
      '<section><h4>Steuerung</h4><p class="muted small">Stopp, Freigabe und Export laufen im Terminal: igplan stop-all · igplan approve · igplan export</p></section></div>';
    renderProfile();
  }
`;
