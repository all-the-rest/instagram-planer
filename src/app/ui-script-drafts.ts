import { UPLOAD_LIMITS } from "../ingest/upload.ts";

/**
 * Draft creation fragment: a gallery form and the archive series shortcut.
 * Both call POST /api/v1/drafts; the trusted asset register still decides which
 * images may be used. German UI, English identifiers, no new server routes.
 */
export const DRAFTS = `
  const NEW_FORMATS = Object.keys(LABELS.format);
  // accountId null = no choice yet (default once); "" = deliberate "Kein Konto".
  let newDraft = { open: false, format: "feed", caption: "", accountId: null, assetIds: [], extra: "", error: null, failedUploads: [] };
  // One create at a time: a second click while the first request runs would
  // make a duplicate draft, and a post-success navigation error looks like a
  // failed creation.
  let creating = false;

  /** Known asset ids: confirmed archive photo links, images already in drafts, and the current selection. */
  function availableAssetIds() {
    const ids = new Set();
    for (const link of state.archiveLinks) {
      if (link.kind === "photo_media" && link.status === "confirmed" && link.assetId) ids.add(link.assetId);
    }
    for (const draft of state.drafts) {
      for (const image of draft.images || []) ids.add(image.assetId);
    }
    // Uploaded images are selected before they appear anywhere else; without
    // this they would be invisible and could not be deselected again.
    for (const assetId of newDraft.assetIds) ids.add(assetId);
    return [...ids].sort();
  }

  function draftFailure(error) {
    const text = String(error && error.message ? error.message : error);
    let message = text;
    let field = "nd-extra";
    if (text.includes("yellow post must not mention a handle")) {
      message = text.includes("alt text") ? "Gelber Beitrag: keine Handles im Alt-Text" : "Gelber Beitrag: keine Handles in der Caption";
      field = "nd-caption";
    } else if (text.includes("red or unknown assets")) {
      message = "Rote oder unbekannte Bilder dürfen nicht in einen Entwurf";
    } else if (text.includes("asset not found")) {
      message = "Ein ausgewähltes Bild ist nicht bekannt – bitte Auswahl prüfen";
    } else if (text.includes("series not found")) {
      message = "Die Serie wurde nicht gefunden";
    } else if (text.includes("unknown format")) {
      message = "Bitte ein gültiges Format wählen"; field = "nd-format";
    } else if (text.includes("missing local session")) {
      message = "Sitzung nicht gefunden – bitte Seite neu laden";
    } else if (text.includes("agent may not")) {
      message = "Der Agent darf keine Entwürfe anlegen";
    }
    return { message: message, field: field };
  }

  /**
   * Re-rendering while somebody types would drop keystrokes and focus. The
   * guarded call from renderGallery() is therefore skipped during interaction;
   * explicit toggles and completed creates pass force = true.
   */
  function renderNewDraftForm(force = false) {
    const host = $("#new-draft-host");
    if (!host) return;
    if (!force && host.contains(document.activeElement)) return;
    const accounts = state.operator && !state.operatorError ? state.operator.accounts : [];
    if (newDraft.accountId === null && accounts.length) newDraft.accountId = accounts[0].id;
    const ids = availableAssetIds();
    const picked = new Set(newDraft.assetIds);
    const error = newDraft.error;
    const invalid = (id) => error && error.field === id ? ' aria-invalid="true" aria-describedby="nd-error"' : '';
    const formatOptions = NEW_FORMATS.map((value) => '<option value="' + value + '"' +
      (newDraft.format === value ? " selected" : "") + '>' + esc(label(LABELS.format, value)) + '</option>').join("");
    const accountOptions = '<option value="">Kein Konto</option>' + accounts.map((account) =>
      '<option value="' + esc(account.id) + '"' + (newDraft.accountId === account.id ? " selected" : "") +
      '>@' + esc(account.username) + '</option>').join("");
    const media = ids.length
      ? '<div class="nd-media-list">' + ids.map((id) => '<label class="nd-media">' +
          '<input type="checkbox" value="' + esc(id) + '" aria-label="Bild ' + esc(id) + ' auswählen"' +
          (picked.has(id) ? " checked" : "") + '>' +
          '<img src="' + previewUrl(id) + '" alt="" loading="lazy">' +
          '<span class="muted small">#' + esc(id.slice(-6)) + '</span></label>').join("") + '</div>'
      : '<p class="muted small">Keine bekannten Bilder. Die Auswahl zeigt Bilder aus bestätigten Archiv-Links und aus vorhandenen Entwürfen. IDs aus CLI-Ingest oder Archiv-Sync kannst du unten eintragen.</p>';
    host.innerHTML = '<div class="new-draft">' +
      '<button class="btn" id="new-draft-toggle" aria-expanded="' + (newDraft.open ? "true" : "false") +
      '" aria-controls="new-draft-body">' + (newDraft.open ? "Formular verbergen" : "Neuer Entwurf") + '</button>' +
      '<div id="new-draft-body" class="new-draft-body"' + (newDraft.open ? "" : " hidden") + '>' +
        '<p id="nd-error" class="nd-error" role="alert">' + esc(error ? error.message : "") + '</p>' +
        '<div class="new-draft-grid">' +
          '<label for="nd-format">Format</label><select id="nd-format" class="compact"' + invalid("nd-format") + '>' + formatOptions + '</select>' +
          '<label for="nd-account">Zielkonto</label><select id="nd-account" class="compact"' + invalid("nd-account") + '>' + accountOptions + '</select>' +
          '<label for="nd-caption">Caption <span class="public-label">öffentlich</span></label>' +
          '<textarea id="nd-caption" rows="2" placeholder="Worum geht es?"' + invalid("nd-caption") + '>' + esc(newDraft.caption) + '</textarea>' +
        '</div>' +
        '<fieldset class="nd-media-head"><legend>Bilder auswählen</legend>' +
          '<span class="muted small">Bekannte Bilder und Aufnahmen aus Archiv-Serien</span>' + media + '</fieldset>' +
        '<div class="nd-upload">' +
          '<label class="btn ghost" for="nd-upload">Bild vom Gerät hochladen' +
            '<input id="nd-upload" type="file" accept="image/jpeg" multiple hidden></label>' +
          (newDraft.failedUploads.length
            ? '<button type="button" class="btn ghost" id="nd-upload-retry">Fehlgeschlagene erneut versuchen (' +
              newDraft.failedUploads.length + ')</button>'
            : "") +
          '<span id="nd-upload-status" class="muted small">JPEG · Prüfung wie beim Ingest</span>' +
        '</div>' +
        '<label for="nd-extra">Weitere Bild-IDs <span class="muted small">eine pro Zeile</span></label>' +
        '<textarea id="nd-extra" rows="2" placeholder="as_…"' + invalid("nd-extra") + '>' + esc(newDraft.extra) + '</textarea>' +
        '<div class="nd-actions"><button class="btn primary" id="nd-create"' + (creating ? " disabled" : "") + '>Entwurf anlegen</button>' +
          '<span class="muted small">Gelb: Sichtprüfung folgt. Rot und unbekannt werden abgewiesen.</span></div>' +
      '</div></div>';
  }

  function uploadFailure(error) {
    const text = String(error && error.message ? error.message : error);
    if (text.includes("must be sent as image/jpeg")) return "Nur JPEG-Bilder können hochgeladen werden";
    if (text.includes("size limit")) return "Die Datei ist zu groß";
    if (text.includes("not a JPEG")) return "Die Datei ist kein gültiges JPEG";
    if (text.includes("blocked by policy") || text.includes("held by policy")) return "Die Bildprüfung hat den Upload abgelehnt";
    if (text.includes("not configured")) return "Upload ist auf diesem Server nicht eingerichtet";
    return text;
  }

  /**
   * One upload through XHR: fetch has no upload-progress events, and the
   * percentage sent is the only feedback a large camera JPEG gives. CSRF
   * header, cookie credentials and error text mirror api(); the body is the
   * raw file, never multipart, exactly like the fetch version.
   */
  function uploadRequest(file, onProgress, idempotencyKey) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/v1/assets/upload?name=" + encodeURIComponent(file.name));
      // 15 minutes is generous for the default 8 MiB cap even on a slow phone
      // connection; it only exists so a hung socket cannot keep the UI busy
      // forever.
      xhr.timeout = 15 * 60 * 1000;
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
      xhr.setRequestHeader("x-csrf-token", csrf);
      if (idempotencyKey) xhr.setRequestHeader("x-idempotency-key", idempotencyKey);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
      };
      // Every terminal XHR event (including abort and the configured
      // timeout) rejects, so the promise always settles and the caller's
      // finally can never leave "uploading" stuck.
      xhr.onerror = () => reject(new Error("Netzwerkfehler beim Upload"));
      xhr.onabort = () => reject(new Error("Upload abgebrochen"));
      xhr.ontimeout = () => reject(new Error("Zeitüberschreitung beim Upload"));
      xhr.onload = () => {
        let data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { data = null; }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
        const message = data && data.error ? data.error.code + ": " + data.error.message : "HTTP " + xhr.status;
        const error = new Error(message);
        error.status = xhr.status;
        reject(error);
      };
      xhr.send(file);
    });
  }

  // The form is re-rendered after an upload, so the status node is looked up
  // fresh instead of keeping a reference to a detached element.
  const setUploadStatus = (text) => {
    const node = $("#nd-upload-status");
    if (node) node.textContent = text;
  };
  // One upload runs at a time; further selections queue instead of vanishing.
  let uploading = false;
  let queuedUploads = [];
  async function uploadBatch(list) {
    const uploaded = [];
    const failed = [];
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index];
      const position = "(" + (index + 1) + "/" + list.length + ")";
      setUploadStatus("Lade " + file.name + " " + position + " …");
      try {
        const idempotencyKey = await uploadIdempotencyKey(file);
        const result = await uploadRequest(file, (percent) => {
          setUploadStatus("Lade " + file.name + " " + position + " – " + percent + " %");
        }, idempotencyKey);
        uploaded.push(result.assetId);
      } catch (error) {
        failed.push(file);
        const message = uploadFailure(error);
        setUploadStatus(message);
        toast(message, true);
      }
    }
    return { uploaded: uploaded, failed: failed };
  }

  // The default server upload cap (UPLOAD_LIMITS.maxBytes); a deployment may
  // raise it with --upload-max-bytes. The server stays authoritative; this only
  // avoids buffering and hashing an oversized file in the tab just to have it
  // refused afterwards.
  const UPLOAD_MAX_BYTES = ${UPLOAD_LIMITS.maxBytes};
  /**
   * Stable key for upload retries: the same bytes always produce the same key,
   * so a retry after a lost response resolves to the already stored asset.
   * crypto.subtle only exists in a secure context; without it the upload keeps
   * the old behavior instead of failing.
   */
  async function uploadIdempotencyKey(file) {
    if (!globalThis.crypto || !crypto.subtle) return null;
    if (file.size > UPLOAD_MAX_BYTES) return null;
    try {
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
      return "sha256-" + hex;
    } catch {
      return null;
    }
  }

  async function uploadFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    if (!canEdit) { setStatus("Diese Rolle darf nur lesen.", true); return; }
    if (uploading) {
      // A second selection while a batch runs is queued, never dropped. A
      // toast instead of the status text keeps the running progress visible.
      queuedUploads = queuedUploads.concat(list);
      toast(list.length === 1 ? "Datei vorgemerkt" : list.length + " Dateien vorgemerkt");
      return;
    }
    uploading = true;
    const uploadedAll = [];
    const failedAll = [];
    try {
      let total = list.length;
      let batch = list;
      for (;;) {
        const result = await uploadBatch(batch);
        uploadedAll.push(...result.uploaded);
        failedAll.push(...result.failed);
        if (!queuedUploads.length) break;
        total += queuedUploads.length;
        batch = queuedUploads;
        queuedUploads = [];
      }
      // Only the last batch stays retryable: a kept list would grow forever
      // and re-upload files the operator already replaced.
      newDraft.failedUploads = failedAll;
      if (uploadedAll.length) {
        newDraft.assetIds = [...new Set([...newDraft.assetIds, ...uploadedAll])];
        toast(uploadedAll.length === 1 ? "Bild hochgeladen" : uploadedAll.length + " Bilder hochgeladen");
      }
      if (uploadedAll.length || failedAll.length) {
        renderNewDraftForm(true);
        setUploadStatus(uploadedAll.length + " von " + total + " hochgeladen und ausgewählt" +
          (failedAll.length ? " · " + failedAll.length + " fehlgeschlagen" : ""));
      }
    } finally {
      uploading = false;
      // A selection that arrived while the last batch was finishing still runs.
      if (queuedUploads.length) {
        const next = queuedUploads;
        queuedUploads = [];
        void uploadFiles(next);
      }
    }
  }

  function newDraftPayload(assetIds, caption) {
    const payload = { format: newDraft.format, caption: caption, assetIds: assetIds };
    if (newDraft.accountId) payload.accountId = newDraft.accountId;
    return payload;
  }

  async function createFromForm() {
    if (creating) return;
    const extra = String(newDraft.extra || "").split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
    const assetIds = [...new Set([...newDraft.assetIds, ...extra])];
    if (!assetIds.length) {
      newDraft.error = { message: "Bitte mindestens ein Bild auswählen", field: "nd-extra" };
      renderNewDraftForm(true);
      const extra = $("#nd-extra");
      if (extra) extra.focus({ preventScroll: true });
      setStatus(newDraft.error.message, true);
      return;
    }
    creating = true;
    renderNewDraftForm(true);
    try {
      const created = await api("/api/v1/drafts", {
        method: "POST", body: JSON.stringify(newDraftPayload(assetIds, newDraft.caption)),
      });
      const accountId = newDraft.accountId;
      newDraft = { open: false, format: "feed", caption: "", accountId: accountId, assetIds: [], extra: "", error: null, failedUploads: [] };
      renderNewDraftForm(true);
      await loadDrafts();
      await openDraft(created.id);
      setStatus("Entwurf angelegt – Revision " + created.revision);
      toast("Entwurf angelegt");
    } catch (error) {
      const failure = draftFailure(error);
      newDraft.error = failure;
      renderNewDraftForm(true);
      const retry = $("#" + failure.field) || $("#nd-create");
      if (retry) retry.focus({ preventScroll: true });
      setStatus(failure.message, true);
      toast(failure.message, true);
    } finally {
      creating = false;
      renderNewDraftForm(true);
    }
  }

  async function createFromSeries(articleId) {
    if (creating) return;
    const assetIds = assetIdsFor(articleId);
    if (!assetIds.length) {
      setStatus("Für diese Serie sind keine bestätigten Bilder verknüpft", true);
      return;
    }
    const row = state.coverageRows.find((entry) => entry.articleId === articleId);
    const payload = {
      format: assetIds.length > 1 ? "carousel" : "feed",
      assetIds: assetIds,
      caption: row ? row.title : "",
      sourceRef: articleId,
    };
    const accounts = state.operator && !state.operatorError ? state.operator.accounts : [];
    if (accounts.length) payload.accountId = accounts[0].id;
    creating = true;
    renderSeries();
    try {
      const created = await api("/api/v1/drafts", { method: "POST", body: JSON.stringify(payload) });
      await loadDrafts();
      await loadArchive();
      await openDraft(created.id);
      setStatus("Entwurf aus der Serie angelegt – Revision " + created.revision);
      toast("Entwurf aus Serie angelegt");
    } catch (error) {
      const failure = draftFailure(error);
      newDraft.error = failure;
      renderNewDraftForm(true);
      setStatus(failure.message, true);
      toast(failure.message, true);
    } finally {
      creating = false;
      renderSeries();
    }
  }

  document.addEventListener("click", (event) => {
    const button = event.target && typeof event.target.closest === "function" ? event.target.closest("button") : null;
    if (!button) return;
    if (button.id === "new-draft-toggle") {
      newDraft.open = !newDraft.open;
      newDraft.error = null;
      renderNewDraftForm(true);
      if (newDraft.open) {
        // The media picker reads confirmed archive links, which are only
        // loaded when the archive is opened. Fetch them lazily on first open;
        // the form state survives the forced re-render.
        if (state.archiveLinks.length === 0) {
          api("/api/v1/archive/links")
            .then((links) => {
              state.archiveLinks = links.links;
              // The forced re-render replaces the DOM: keep focus and the
              // caret where the operator already was.
              const active = document.activeElement;
              const focusId = active && active.id;
              const start = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
              const end = active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
              renderNewDraftForm(true);
              const restored = focusId ? document.getElementById(focusId) : null;
              if (!restored) return;
              restored.focus({ preventScroll: true });
              if (start !== null && typeof restored.setSelectionRange === "function") {
                try { restored.setSelectionRange(start, end); } catch { /* not a text control */ }
              }
            })
            .catch(() => {});
        }
        const format = $("#nd-format");
        if (format) format.focus({ preventScroll: true });
      } else {
        const toggle = $("#new-draft-toggle");
        if (toggle) toggle.focus({ preventScroll: true });
      }
      return;
    }
    if (button.id === "nd-create") { void createFromForm(); return; }
    if (button.id === "nd-upload-retry") {
      // A click during a running upload must not lose the list: keep it and
      // let the operator retry once the batch is done.
      if (uploading) { toast("Upload läuft noch – bitte warten"); return; }
      // Clear the list before retrying: a failure keeps only the files that
      // failed again, and the button disappears while the retry runs.
      const retry = newDraft.failedUploads;
      newDraft.failedUploads = [];
      renderNewDraftForm(true);
      void uploadFiles(retry);
      return;
    }
    if (button.dataset.seriesDraft) { void createFromSeries(button.dataset.seriesDraft); }
  });

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (!el || typeof el.matches !== "function") return;
    if (el.id === "nd-format") { newDraft.format = el.value; return; }
    if (el.id === "nd-account") { newDraft.accountId = el.value; return; }
    if (el.id === "nd-upload") { void uploadFiles(el.files); el.value = ""; return; }
    if (el.matches("#new-draft-host input[type=checkbox]")) {
      newDraft.assetIds = el.checked
        ? [...newDraft.assetIds, el.value]
        : newDraft.assetIds.filter((id) => id !== el.value);
    }
  });

  document.addEventListener("input", (event) => {
    const el = event.target;
    if (!el || typeof el.id !== "string") return;
    if (el.id === "nd-caption") newDraft.caption = el.value;
    else if (el.id === "nd-extra") newDraft.extra = el.value;
  });

  /** Editor and gallery swap places; the profile preview hides with the hero. */
  function showDraftEditor() {
    $("#hero").classList.add("hidden");
    hideProfileSection();
    $("#gallery-section").classList.add("hidden-way");
    $("#draft-editor").classList.remove("hidden");
  }

  /** Back to the gallery: the profile preview returns with its section. */
  function hideDraftEditor() {
    $("#draft-editor").classList.add("hidden");
    $("#gallery-section").classList.remove("hidden-way");
    showProfileSection();
  }
`;
