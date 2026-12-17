/**
 * Embedded HTML/CSS/JS. No build step, no development server, no copied
 * Instagram assets: the phone preview is composed from neutral shapes.
 * German labels, English code.
 */
export function renderIndex(options: { sessionToken: string }): string {
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="session-token" content="${options.sessionToken}">
<title>Instagram-Planer</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; --border: #8884; --muted: #8889; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; }
  header { padding: .75rem 1.25rem; border-bottom: 1px solid var(--border); display: flex; gap: 1rem; align-items: center; }
  header h1 { font-size: 1.1rem; margin: 0; }
  nav button { background: none; border: 1px solid var(--border); border-radius: 999px; padding: .3rem .8rem; cursor: pointer; color: inherit; }
  nav button.active { background: #4b7bec; border-color: #4b7bec; color: #fff; }
  main { flex: 1; display: grid; grid-template-columns: minmax(0,1fr) 400px; }
  #workspace { padding: 1.25rem; overflow: auto; }
  aside { border-left: 1px solid var(--border); padding: 1.25rem; overflow: auto; }
  .muted { color: var(--muted); }
  .draft-list button, .idea-card { display: block; width: 100%; text-align: left; margin-bottom: .5rem; padding: .6rem .75rem; border: 1px solid var(--border); border-radius: 10px; background: none; color: inherit; cursor: pointer; }
  .phone { width: 340px; border: 2px solid #8888; border-radius: 30px; padding: 10px; background: #000; color: #fff; }
  .phone.feed { width: 360px; background: #111; }
  .ig-head { display: flex; align-items: center; gap: .5rem; padding: .25rem 0 .5rem; }
  .avatar { width: 28px; height: 28px; border-radius: 50%; background: linear-gradient(45deg,#777,#333); }
  .ig-name { font-size: .8rem; }
  .media-stage { position: relative; background: #000; border-radius: 6px; overflow: hidden; user-select: none; }
  .media-stage img { display: block; width: 100%; height: 420px; object-fit: contain; }
  .media-stage.story img { height: 560px; }
  .dots { display: flex; gap: 5px; justify-content: center; padding: .4rem 0; }
  .dots span { width: 6px; height: 6px; border-radius: 50%; background: #8888; }
  .dots span.on { background: #4b7bec; }
  .progress { display: flex; gap: 4px; padding: .35rem 0; }
  .progress span { flex: 1; height: 3px; background: #fff6; border-radius: 2px; }
  .progress span.on { background: #fff; }
  .risk-zone { position: absolute; left: 0; right: 0; background: #e74c3c55; border: 1px dashed #e74c3c; pointer-events: none; }
  .risk-zone.top { top: 0; }
  .risk-zone.bottom { bottom: 0; }
  .caption-box { padding: .5rem 0; font-size: .85rem; white-space: pre-wrap; }
  .image-strip { display: flex; gap: .5rem; flex-wrap: wrap; margin: .75rem 0; }
  .thumb { width: 84px; border: 1px solid var(--border); border-radius: 8px; padding: 4px; }
  .thumb img { width: 100%; height: 60px; object-fit: cover; display: block; border-radius: 4px; background: #000; }
  .thumb .ops { display: flex; justify-content: space-between; margin-top: 3px; }
  .thumb button { border: none; background: none; cursor: pointer; color: inherit; padding: 0 3px; }
  .thumb .cover { font-size: .65rem; color: #4b7bec; text-align: center; }
  .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; width: 340px; margin: .5rem 0; }
  .grid-3 img { width: 100%; aspect-ratio: 1; object-fit: cover; background: #000; }
  label { display: block; font-size: .8rem; margin: .6rem 0 .2rem; color: var(--muted); }
  textarea, input[type=text], input[type=number], select { width: 100%; padding: .45rem; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  textarea { min-height: 90px; resize: vertical; }
  .row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; }
  .btn { border: 1px solid var(--border); background: none; color: inherit; padding: .35rem .7rem; border-radius: 8px; cursor: pointer; }
  .btn.primary { background: #4b7bec; border-color: #4b7bec; color: #fff; }
  .btn.danger { border-color: #e74c3c; color: #e74c3c; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .comment, .suggestion { border: 1px solid var(--border); border-radius: 8px; padding: .5rem; margin: .4rem 0; font-size: .85rem; }
  .comment.agent { border-left: 4px solid #4b7bec; }
  .comment.human { border-left: 4px solid #27ae60; }
  .badge { font-size: .7rem; padding: 0 .4rem; border-radius: 999px; border: 1px solid var(--border); }
  .badge.pending { border-color: #e67e22; color: #e67e22; }
  .tag { display: inline-flex; gap: .3rem; align-items: center; border: 1px solid var(--border); border-radius: 999px; padding: .1rem .5rem; margin: .15rem; font-size: .75rem; }
  .tag button { border: none; background: none; color: inherit; cursor: pointer; }
  .tag.unconfirmed { border-style: dashed; border-color: #e67e22; }
  .warn { border: 1px solid #e67e22; background: #e67e2222; border-radius: 8px; padding: .5rem .65rem; margin: .5rem 0; font-size: .85rem; }
  .warn.red { border-color: #e74c3c; background: #e74c3c22; }
  .banner { border: 1px solid #e74c3c; background: #e74c3c22; border-radius: 8px; padding: .5rem .65rem; margin: .5rem 0; font-size: .85rem; }
  .error { color: #e74c3c; }
  .ok { color: #27ae60; }
  table { width: 100%; border-collapse: collapse; font-size: .85rem; }
  th, td { text-align: left; padding: .35rem; border-bottom: 1px solid var(--border); }
  .hidden { display: none !important; }
</style>
</head>
<body>
<header>
  <h1>Instagram-Planer</h1>
  <nav>
    <button id="tab-drafts" class="active" data-view="drafts">Entwürfe</button>
    <button id="tab-archive" data-view="archive">Archiv</button>
  </nav>
  <span id="status" class="muted"></span>
</header>
<main>
  <section id="workspace">
    <div id="drafts-view">
      <h2>Entwürfe</h2>
      <div id="draft-list" class="draft-list muted">Erster Start: <code>igplan serve</code> und einen Entwurf über die CLI anlegen.</div>
      <div id="draft-editor" class="hidden"></div>
    </div>
    <div id="archive-view" class="hidden">
      <h2>Archiv-Abdeckung</h2>
      <div class="row">
        <label for="coverage-definition" style="margin:0">Suche nach</label>
        <select id="coverage-definition" style="width:auto">
          <option value="own_feed">eigenem Feed-Beitrag</option>
          <option value="any_presence">irgendeiner Instagram-Präsenz</option>
          <option value="including_collaborations">einschließlich Kooperationen</option>
        </select>
      </div>
      <table id="coverage-table"><thead><tr><th>Artikel</th><th>Status</th><th>Datenqualität</th><th>Letzte Nutzung</th><th>Aktion</th></tr></thead><tbody></tbody></table>
      <h2>Ideen</h2>
      <div id="ideas"></div>
    </div>
  </section>
  <aside id="side">
    <h2>Hinweise</h2>
    <p class="muted">Direkte Textänderungen gelten als menschliche Änderung. Notizen zu einem Bild oder Beitrag sind interne Arbeitsaufträge und werden nie veröffentlicht.</p>
    <div id="side-content"></div>
  </aside>
</main>
<script>
(() => {
  const token = document.querySelector("meta[name=session-token]").content;
  const $ = (sel) => document.querySelector(sel);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get riskZones() { try { const v = JSON.parse(localStorage.getItem("igplan.riskZones")); const clamp = (n, d) => typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(60, n)) : d; return v && typeof v === "object" ? { top: clamp(v.top, 10), bottom: clamp(v.bottom, 18) } : { top: 10, bottom: 18 }; } catch { return { top: 10, bottom: 18 }; } },
    set riskZones(v) { localStorage.setItem("igplan.riskZones", JSON.stringify(v)); },
  };
  const state = {
    draft: null, comments: [], suggestions: [], imageIndex: 0, tagMode: false, showRisk: false,
    pureImage: false, captionExpanded: false, riskZones: store.riskZones, conflict: null, pollTimer: null,
    showGrid: false, operator: null,
  };

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: { "content-type": "application/json", "x-session-token": token, ...(options.headers || {}) },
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
    el.textContent = text;
    el.className = isError ? "error" : "muted";
    if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ""; }, 4000);
  }

  function previewUrl(assetId) { return "/api/v1/media/" + encodeURIComponent(assetId) + "/preview"; }

  async function loadDrafts() {
    const data = await api("/api/v1/drafts");
    const list = $("#draft-list");
    if (!data.drafts.length) { list.textContent = "Noch kein Entwurf. Über die CLI oder den OpenCode-Skill starten."; return; }
    list.innerHTML = data.drafts.map((d) =>
      '<button data-draft="' + esc(d.id) + '"><strong>' + esc(d.id) + '</strong> · ' + esc(d.format) + ' · ' + esc(d.status) +
      '<br><span class="muted">Rev. ' + d.revision + " · " + esc(d.caption.slice(0, 60)) + "</span></button>").join("");
    list.querySelectorAll("button[data-draft]").forEach((button) => button.addEventListener("click", () => openDraft(button.dataset.draft)));
  }

  function stopPolling() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }

  function startPolling() {
    stopPolling();
    const draftId = state.draft.id;
    state.pollTimer = setInterval(async () => {
      if (!state.draft || state.draft.id !== draftId || document.hidden) return;
      try {
        const fresh = await api("/api/v1/drafts/" + draftId);
        if (fresh.revision !== state.draft.revision) {
          state.conflict = fresh.revision;
          renderConflict();
        }
      } catch { /* transient poll errors are not user-facing */ }
    }, 5000);
    state.pollTimer.unref && state.pollTimer.unref();
  }

  async function openDraft(id) {
    state.draft = await api("/api/v1/drafts/" + id);
    state.comments = (await api("/api/v1/drafts/" + id + "/comments")).comments;
    state.suggestions = (await api("/api/v1/drafts/" + id + "/suggestions")).suggestions;
    state.imageIndex = Math.min(state.imageIndex, Math.max(0, images().length - 1));
    state.conflict = null;
    state.operator = null;
    $("#draft-editor").classList.remove("hidden");
    renderDraft();
    renderSide();
    void loadOperator();
    startPolling();
  }

  function images() { return state.draft ? state.draft.images.filter((image) => image.role === "main") : []; }
  function allImages() { return state.draft ? state.draft.images : []; }
  function isYellow() { return state.draft && state.draft.policy && state.draft.policy.yellowAssetIds.length > 0; }

  function renderConflict() {
    const el = $("#conflict-banner");
    if (!el) return;
    el.classList.toggle("hidden", state.conflict === null);
    el.textContent = state.conflict === null ? "" : "Dieser Entwurf wurde zwischenzeitlich geändert (Rev. " + state.conflict + "). Neu laden, um nichts zu überschreiben.";
  }

  function renderDraft() {
    const draft = state.draft;
    const list = images();
    const current = list[state.imageIndex];
    const isStory = draft.format === "story";
    const policy = draft.policy;
    const media = current
      ? '<img id="main-image" src="' + previewUrl(current.assetId) + '" alt="' + esc(current.altText || "Vorschau") + '">'
      : '<div style="height:420px;display:grid;place-items:center" class="muted">Kein Bild im Entwurf</div>';
    const risk = isStory && state.showRisk && !state.pureImage
      ? '<div class="risk-zone top" style="height:' + state.riskZones.top + '%"></div><div class="risk-zone bottom" style="height:' + state.riskZones.bottom + '%"></div>' : "";
    const warnings = policy.warnings.map((w) =>
      '<div class="warn ' + (w.startsWith("red") ? "red" : "") + '">' + esc(w) + "</div>").join("");
    const captionText = state.captionExpanded ? draft.caption : draft.caption.slice(0, 140);
    const grid = state.showGrid
      ? '<div class="grid-3">' + list.map((image) => '<img src="' + previewUrl(image.assetId) + '" alt="">').join("") + "</div>"
      : "";

    $("#draft-editor").innerHTML =
      '<div class="row" style="justify-content:space-between"><h2 style="margin:.2rem 0">' + esc(draft.id) + '</h2>' +
      '<div class="row"><span class="badge">Rev. ' + draft.revision + '</span><span class="badge">' + esc(draft.format) + '</span>' +
      '<span class="badge">Policy: ' + esc(draft.policyState) + '</span></div></div>' +
      '<div id="conflict-banner" class="banner' + (state.conflict === null ? " hidden" : "") + '"></div>' +
      warnings +
      '<div class="row" style="align-items:flex-start;gap:1rem">' +
      '<div class="' + (isStory ? "phone story" : "phone feed") + '">' +
        (isStory && !state.pureImage ? '<div class="progress">' + list.map((_, i) => '<span class="' + (i === state.imageIndex ? "on" : "") + '"></span>').join("") + '</div>' : "") +
        (!isStory ? '<div class="ig-head"><div class="avatar"></div><div class="ig-name">dein_konto</div></div>' : "") +
        '<div class="media-stage ' + (isStory ? "story" : "") + '">' + media + risk + "</div>" +
        (isStory
          ? (state.pureImage ? "" : '<div class="caption-box muted">Antwortbereich · Link-Sticker manuell</div>')
          : '<div class="dots">' + list.map((_, i) => '<span class="' + (i === state.imageIndex ? "on" : "") + '"></span>').join("") + "</div>" +
            '<div class="caption-box">' + esc(captionText) + (draft.caption.length > 140 ? ' <button class="btn" id="expand-caption">' + (state.captionExpanded ? "weniger" : "mehr") + "</button>" : "") + "</div>") +
      "</div>" +
      '<div style="flex:1;min-width:260px">' +
        '<div id="aspect-warning" class="warn hidden"></div>' +
        '<div class="row" style="margin-top:.25rem">' +
          '<button class="btn" id="prev-image">←</button><span class="muted">' + (list.length ? state.imageIndex + 1 : 0) + " / " + list.length + '</span>' +
          '<button class="btn" id="next-image">→</button>' +
          '<button class="btn" id="toggle-grid">' + (state.showGrid ? "Raster aus" : "Profil-Raster") + "</button>" +
        "</div>" +
        (isStory ? '<div class="row" style="margin-top:.4rem"><label style="margin:0"><input type="checkbox" id="risk-toggle" ' + (state.showRisk ? "checked" : "") + '> Risikobereiche</label>' +
          '<label style="margin:0"><input type="checkbox" id="pure-toggle" ' + (state.pureImage ? "checked" : "") + '> Nur Bild</label></div>' +
          '<div class="row"><label style="margin:0">oben %</label><input type="number" id="risk-top" min="0" max="50" value="' + state.riskZones.top + '" style="width:70px">' +
          '<label style="margin:0">unten %</label><input type="number" id="risk-bottom" min="0" max="60" value="' + state.riskZones.bottom + '" style="width:70px"></div>' : "") +
        '<div class="row" style="margin-top:.4rem">' +
          '<button class="btn ' + (state.tagMode ? "primary" : "") + '" id="tag-mode" ' + (policy.canAddPeople ? "" : "disabled") + '>Person markieren</button>' +
          (!policy.canAddPeople ? '<span class="muted">bei gelb gesperrt</span>' : "") +
        "</div>" +
        grid +
      "</div></div>" +
      '<div class="image-strip">' + list.map((image, i) =>
        '<div class="thumb"><img src="' + previewUrl(image.assetId) + '" alt="">' +
        (i === 0 ? '<div class="cover">Cover</div>' : "") +
        '<div class="ops">' +
        (i > 0 ? '<button data-op="cover" data-i="' + i + '" title="als Cover">★</button>' : "<span></span>") +
        '<button data-op="up" data-i="' + i + '" title="nach vorne">↑</button>' +
        '<button data-op="down" data-i="' + i + '" title="nach hinten">↓</button>' +
        '<button data-op="remove" data-i="' + i + '" title="entfernen">✕</button></div></div>').join("") + "</div>" +
      '<label for="caption">Caption</label><textarea id="caption">' + esc(draft.caption) + "</textarea>" +
      '<div id="alt-fields">' + list.map((image) =>
        '<label>Alt-Text ' + esc(image.assetId) + '</label>' +
        '<input type="text" data-alt="' + esc(image.assetId) + '" value="' + esc(image.altText) + '">').join("") + "</div>" +
      '<div id="people-list">' + (draft.people || []).map((person) =>
        '<span class="tag ' + (person.confirmed ? "" : "unconfirmed") + '">' + esc(person.handle) + " · " + esc(person.role) +
        (person.role === "image_tag" ? " (" + Number(person.x).toFixed(2) + ", " + Number(person.y).toFixed(2) + ")" : "") +
        (person.confirmed ? ' <span class="badge">bestätigt</span>' : ' <button data-confirm="' + esc(person.id) + '" title="Handle bestätigen">✓ bestätigen</button>') +
        (person.role === "mention" ? ' <button data-insert="' + esc(person.handle) + '" title="in Caption einfügen">@ einfügen</button>' : "") +
        ' <button data-person="' + esc(person.id) + '">✕</button></span>').join("") + "</div>";

    renderConflict();
    bindDraftEvents();
    checkAspect();
  }

  function checkAspect() {
    const img = $("#main-image");
    const warning = $("#aspect-warning");
    if (!img || !warning) return;
    const check = () => {
      const ratio = img.naturalWidth / img.naturalHeight;
      const isStory = state.draft.format === "story";
      const [min, max] = isStory ? [0.5, 0.65] : [0.8, 1.91];
      if (ratio < min || ratio > max) {
        warning.textContent = "Seitenverhältnis " + ratio.toFixed(2) + " liegt außerhalb " + min + "–" + max + " – Bild wird beschnitten.";
        warning.classList.remove("hidden");
      } else {
        warning.classList.add("hidden");
      }
    };
    // A cached image can finish before onload is attached; run immediately then.
    if (img.complete && img.naturalWidth > 0) check();
    else img.addEventListener("load", check, { once: true });
  }

  function bindDraftEvents() {
    const list = images();
    $("#prev-image").onclick = () => { state.imageIndex = Math.max(0, state.imageIndex - 1); renderDraft(); };
    $("#next-image").onclick = () => { state.imageIndex = Math.min(list.length - 1, state.imageIndex + 1); renderDraft(); };
    $("#toggle-grid").onclick = () => { state.showGrid = !state.showGrid; renderDraft(); };
    const expand = $("#expand-caption");
    if (expand) expand.onclick = () => { state.captionExpanded = !state.captionExpanded; renderDraft(); };
    const risk = $("#risk-toggle");
    if (risk) risk.onchange = () => { state.showRisk = risk.checked; renderDraft(); };
    const pure = $("#pure-toggle");
    if (pure) pure.onchange = () => { state.pureImage = pure.checked; renderDraft(); };
    for (const key of ["top", "bottom"]) {
      const input = $("#risk-" + key);
      if (input) input.onchange = () => {
        const value = Math.max(0, Math.min(60, Number(input.value) || 0));
        state.riskZones = { ...state.riskZones, [key]: value };
        store.riskZones = state.riskZones;
        renderDraft();
      };
    }
    $("#tag-mode").onclick = () => { state.tagMode = !state.tagMode; setStatus(state.tagMode ? "Markierungsmodus: auf das Bild klicken" : ""); renderDraft(); };

    document.querySelectorAll("[data-op]").forEach((button) => {
      button.onclick = async () => {
        const i = Number(button.dataset.i);
        const all = allImages();
        const mainIds = list.map((image) => image.assetId);
        const alternativeIds = all.filter((image) => image.role !== "main").map((image) => image.assetId);
        try {
          if (button.dataset.op === "remove") {
            await api("/api/v1/drafts/" + state.draft.id + "/images/" + mainIds[i], { method: "DELETE" });
          } else {
            let target = button.dataset.op === "cover" ? 0 : button.dataset.op === "up" ? i - 1 : i + 1;
            if (target < 0 || target >= mainIds.length) return;
            [mainIds[i], mainIds[target]] = [mainIds[target], mainIds[i]];
            // Repository expects every draft image: main order first, alternatives after.
            await api("/api/v1/drafts/" + state.draft.id + "/reorder", { method: "POST", body: JSON.stringify({ orderedAssetIds: [...mainIds, ...alternativeIds] }) });
          }
          await openDraft(state.draft.id);
        } catch (error) { setStatus(error.message, true); }
      };
    });

    let timer = null;
    $("#caption").addEventListener("input", (event) => {
      clearTimeout(timer);
      const value = event.target.value;
      timer = setTimeout(async () => {
        try {
          state.draft = await api("/api/v1/drafts/" + state.draft.id, {
            method: "PATCH",
            headers: { "if-match": '"' + state.draft.revision + '"' },
            body: JSON.stringify({ caption: value }),
          });
          setStatus("gespeichert");
        } catch (error) {
          setStatus(error.message, true);
          if (error.status === 409) { state.conflict = state.draft.revision + 1; renderConflict(); }
        }
      }, 500);
    });

    document.querySelectorAll("[data-alt]").forEach((input) => {
      input.addEventListener("change", async () => {
        try {
          await api("/api/v1/drafts/" + state.draft.id + "/images/" + input.dataset.alt, {
            method: "PATCH", body: JSON.stringify({ altText: input.value }),
          });
          setStatus("Alt-Text gespeichert");
        } catch (error) { setStatus(error.message, true); }
      });
    });

    document.querySelectorAll("[data-person]").forEach((button) => {
      button.onclick = async () => {
        try { await api("/api/v1/people/" + button.dataset.person, { method: "DELETE" }); await openDraft(state.draft.id); }
        catch (error) { setStatus(error.message, true); }
      };
    });
    document.querySelectorAll("[data-confirm]").forEach((button) => {
      button.onclick = async () => {
        try { await api("/api/v1/people/" + button.dataset.confirm + "/confirm", { method: "PATCH" }); await openDraft(state.draft.id); }
        catch (error) { setStatus(error.message, true); }
      };
    });
    document.querySelectorAll("[data-insert]").forEach((button) => {
      button.onclick = async () => {
        const caption = $("#caption");
        caption.value = (caption.value + " @" + button.dataset.insert).trim();
        try {
          state.draft = await api("/api/v1/drafts/" + state.draft.id, {
            method: "PATCH",
            headers: { "if-match": '"' + state.draft.revision + '"' },
            body: JSON.stringify({ caption: caption.value }),
          });
          setStatus("Erwähnung eingefügt");
        } catch (error) { setStatus(error.message, true); }
      };
    });

    const image = $("#main-image");
    if (image && state.tagMode) {
      image.style.cursor = "crosshair";
      image.onclick = async (event) => {
        // Coordinates relative to the drawn export area, never the letterbox.
        const rect = image.getBoundingClientRect();
        const natural = image.naturalWidth / image.naturalHeight;
        const box = rect.width / rect.height;
        let w = rect.width, h = rect.height, ox = 0, oy = 0;
        if (natural > box) { h = rect.width / natural; oy = (rect.height - h) / 2; }
        else { w = rect.height * natural; ox = (rect.width - w) / 2; }
        const x = (event.clientX - rect.left - ox) / w;
        const y = (event.clientY - rect.top - oy) / h;
        if (x < 0 || x > 1 || y < 0 || y > 1) { setStatus("Klick außerhalb des Bildes", true); return; }
        const handle = prompt("Öffentlicher Handle (ohne @) – wird erst nach Bestätigung gezählt:");
        if (!handle) return;
        try {
          await api("/api/v1/drafts/" + state.draft.id + "/people", {
            method: "POST",
            body: JSON.stringify({ handle, role: "image_tag", assetId: images()[state.imageIndex].assetId, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 }),
          });
          state.tagMode = false;
          await openDraft(state.draft.id);
        } catch (error) { setStatus(error.message, true); }
      };
    }
  }

  function renderSide() {
    const draft = state.draft;
    const yellow = isYellow();
    $("#side-content").innerHTML =
      "<h3>Kommentare</h3>" +
      state.comments.map((c) =>
        '<div class="comment ' + (c.author === "agent" ? "agent" : "human") + '"><strong>' + esc(c.author) + "</strong> · " + esc(c.targetKind) +
        (c.assetId ? " · " + esc(c.assetId) : "") + "<br>" + esc(c.body) + '<br><span class="muted">' + esc(c.status) + " · Rev. " + c.sourceRevision + "</span></div>").join("") +
      '<textarea id="new-comment" placeholder="Notiz zum Beitrag, Bild oder Feld …"></textarea>' +
      '<div class="row"><select id="comment-target" style="width:auto"><option value="post">Beitrag</option><option value="image">Bild</option><option value="field">Feld</option></select>' +
      '<button class="btn primary" id="send-comment">Kommentar speichern</button></div>' +
      "<h3>Vorschläge</h3>" +
      (state.suggestions.length ? state.suggestions.map((s) =>
        '<div class="suggestion"><strong>' + esc(s.id) + "</strong> · " + esc(s.status) + " · Basis Rev. " + s.baseRevision +
        '<pre style="white-space:pre-wrap;font-size:.75rem">' + esc(JSON.stringify(s.changes, null, 1)) + "</pre>" +
        (s.status === "proposed" ? '<div class="row"><button class="btn primary" data-accept="' + esc(s.id) + '">Übernehmen</button><button class="btn" data-discard="' + esc(s.id) + '">Verwerfen</button></div>' : "") + "</div>").join("")
        : '<p class="muted">Keine Vorschläge.</p>') +
      "<h3>Personen</h3>" +
      (yellow ? '<div class="warn">Gelber Beitrag: keine Erwähnungen, Tags oder Co-Autoren möglich.</div>' : "") +
      '<div class="row"><input type="text" id="mention-handle" placeholder="@handle" style="width:60%" ' + (yellow ? "disabled" : "") + '><button class="btn" id="add-mention" ' + (yellow ? "disabled" : "") + ">Erwähnen</button></div>" +
      '<div class="row"><input type="text" id="collab-handle" placeholder="@collaborator" style="width:60%" ' + (yellow ? "disabled" : "") + '><button class="btn" id="add-collab" ' + (yellow ? "disabled" : "") + ">Co-Autor</button></div>" +
      '<p class="muted">' + (draft ? "Format " + esc(draft.format) + " · aktualisiert " + esc(draft.updatedAt) : "") + "</p>" +
      "<h3>Freigabe & Stopp</h3>" +
      '<p class="muted">Freigabe, Export und Stopp erfolgen im Terminal: igplan approve|approval-preview|export|stop-all</p>' +
      "<h3>Betrieb</h3>" +
      '<div id="operator-panel" class="muted">Überblick wird geladen …</div>';

    $("#send-comment").onclick = async () => {
      const target = $("#comment-target").value;
      const body = { body: $("#new-comment").value, targetKind: target, idempotencyKey: crypto.randomUUID() };
      if (target === "image" && images()[state.imageIndex]) body.assetId = images()[state.imageIndex].assetId;
      if (target === "field") body.field = "caption";
      try {
        await api("/api/v1/drafts/" + state.draft.id + "/comments", { method: "POST", body: JSON.stringify(body) });
        await openDraft(state.draft.id);
      } catch (error) { setStatus(error.message, true); }
    };
    document.querySelectorAll("[data-accept]").forEach((button) => {
      button.onclick = async () => {
        try { await api("/api/v1/suggestions/" + button.dataset.accept + "/accept", { method: "POST" }); await openDraft(state.draft.id); }
        catch (error) { setStatus(error.message, true); }
      };
    });
    document.querySelectorAll("[data-discard]").forEach((button) => {
      button.onclick = async () => {
        try { await api("/api/v1/suggestions/" + button.dataset.discard + "/discard", { method: "POST" }); await openDraft(state.draft.id); }
        catch (error) { setStatus(error.message, true); }
      };
    });
    $("#add-mention").onclick = () => addPerson($("#mention-handle").value, "mention");
    $("#add-collab").onclick = () => addPerson($("#collab-handle").value, "collaborator");
    renderOperatorPanel();
  }

  async function loadOperator() {
    try {
      state.operator = await api("/api/v1/operator");
      renderOperatorPanel();
    } catch (error) { setStatus(error.message, true); }
  }

  function renderOperatorPanel() {
    const panel = $("#operator-panel");
    const overview = state.operator;
    if (!panel || !overview) return;
    const rows = (entries, empty) => entries.length ? entries : '<tr><td colspan="4" class="muted">' + empty + "</td></tr>";
    const accounts = rows(overview.accounts.map((account) =>
      "<tr><td>" + esc(account.username) + "</td><td>" + esc(account.loginMethod) + "</td><td>" +
      esc(account.externalAccountId) + "</td><td>" + esc(account.id) + "</td></tr>").join(""), "keine");
    const approvals = rows(overview.approvals.map((approval) =>
      "<tr><td>" + esc(approval.draftId) + "</td><td>" + esc(approval.revision) + "</td><td>" +
      esc(approval.signer) + "</td><td>" + esc(approval.createdAt) + "</td></tr>").join(""), "keine");
    const jobs = rows(overview.jobs.map((job) =>
      "<tr><td>" + esc(job.draftId) + "</td><td>" + esc(job.state) + "</td><td>" +
      esc(job.scheduledUtc || "–") + "</td><td>" + esc(job.accountId || "–") + "</td></tr>").join(""), "keine");
    const attention = rows(overview.attention.map((job) =>
      "<tr><td>" + esc(job.draftId) + "</td><td>" + esc(job.state) + "</td><td>" +
      esc(job.scheduledUtc || "–") + "</td><td>" + esc(job.error || "–") +
      (job.updatedAt ? " · " + esc(job.updatedAt) : "") + "</td></tr>").join(""), "keine");
    const routes = overview.imageSessions.routes.length
      ? overview.imageSessions.routes.map((route) =>
        '<div class="tag">' + esc(route.routeName) + " · " + esc(route.imageCount) +
        " Bilder · bis " + esc(route.deadlineAt) + "</div>").join("")
      : '<span class="muted">keine aktiven Bildrouten</span>';
    const sync = overview.lastArchiveSync;
    panel.innerHTML =
      "<h4>Konten</h4><table><thead><tr><th>Name</th><th>Login</th><th>Externe ID</th><th>ID</th></tr></thead><tbody>" +
      accounts + "</tbody></table>" +
      "<h4>Aktive Freigaben</h4><table><thead><tr><th>Entwurf</th><th>Rev.</th><th>Signer</th><th>Zeit</th></tr></thead><tbody>" +
      approvals + "</tbody></table>" +
      "<h4>Offene Jobs</h4><table><thead><tr><th>Entwurf</th><th>Status</th><th>Termin (UTC)</th><th>Konto</th></tr></thead><tbody>" +
      jobs + "</tbody></table>" +
      "<h4>Aufmerksamkeit nötig</h4><table><thead><tr><th>Entwurf</th><th>Status</th><th>Termin (UTC)</th><th>Grund · Zeit</th></tr></thead><tbody>" +
      attention + "</tbody></table>" +
      "<h4>Archiv-Sync</h4><p class=\"muted\">" + esc(sync ? sync.status + " · " + (sync.lastSuccessAt || "nie") : "keine Aufzeichnung") + "</p>" +
      "<h4>Bildrouten</h4><p>" + routes + "</p>";
  }

  async function addPerson(handle, role) {
    if (!handle) return;
    try {
      await api("/api/v1/drafts/" + state.draft.id + "/people", { method: "POST", body: JSON.stringify({ handle, role }) });
      await openDraft(state.draft.id);
    } catch (error) { setStatus(error.message, true); }
  }

  async function loadArchive() {
    const definition = $("#coverage-definition").value;
    const data = await api("/api/v1/archive/coverage?definition=" + encodeURIComponent(definition));
    document.querySelector("#coverage-table tbody").innerHTML = data.rows.map((row) =>
      "<tr><td>" + esc(row.title) + "</td><td>" + esc(row.state) + "</td><td>" + esc(row.dataQuality) + "</td><td>" +
      esc(row.lastInstagramUse ? row.lastInstagramUse.slice(0, 10) : "–") + "</td><td>" + esc(row.mainAction) + "</td></tr>").join("");
    const ideas = await api("/api/v1/archive/ideas?max=6");
    $("#ideas").innerHTML = ideas.ideas.length ? ideas.ideas.map((idea) =>
      '<div class="idea-card"><strong>' + esc(idea.title) + '</strong> <span class="badge">' + esc(idea.kind) + "</span><br>" +
      '<span class="muted">Warum jetzt:</span> ' + esc(idea.whyNow) + "<br>" +
      '<span class="muted">Was gab es schon:</span> ' + esc(idea.whatExisted) + "<br>" +
      '<span class="muted">Was wäre neu:</span> ' + esc(idea.whatIsNew) + "</div>").join("") : '<p class="muted">Keine passenden Ideen.</p>';
  }

  document.querySelectorAll("nav button").forEach((button) => {
    button.onclick = () => {
      document.querySelectorAll("nav button").forEach((other) => other.classList.toggle("active", other === button));
      $("#drafts-view").classList.toggle("hidden", button.dataset.view !== "drafts");
      $("#archive-view").classList.toggle("hidden", button.dataset.view !== "archive");
      if (button.dataset.view === "archive") loadArchive().catch((error) => setStatus(error.message, true));
    };
  });
  $("#coverage-definition").onchange = () => loadArchive().catch((error) => setStatus(error.message, true));

  loadDrafts().catch((error) => setStatus(error.message, true));
})();
</script>
</body>
</html>`;
}
