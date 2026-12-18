import { STYLES } from "./ui-styles.ts";

/**
 * Embedded HTML/JS. No build step, no development server, no copied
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
${STYLES}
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
      <div id="draft-list" class="draft-list">Erster Start: <code>igplan serve</code> und einen Entwurf über die CLI anlegen.</div>
      <div id="draft-editor" class="hidden"></div>
      <p id="editor-hint" class="muted">Wähle oben einen Entwurf, um ihn zu prüfen.</p>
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
  const ICONS = {
    heart: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 20.8S4.3 16 2.3 11.5A5.3 5.3 0 0 1 12 6.2a5.3 5.3 0 0 1 9.7 5.3C19.7 16 12 20.8 12 20.8z"/></svg>',
    comment: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5z"/></svg>',
    share: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg>',
    save: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4z"/></svg>',
  };
  const LABELS = {
    format: { feed: "Feed", story: "Story", carousel: "Karussell", reel: "Reel" },
    draftStatus: { draft: "Entwurf", scheduled: "geplant", published: "veröffentlicht", failed: "fehlgeschlagen" },
    policy: { green: "grün", yellow: "gelb", red: "rot", unknown: "unbekannt" },
    role: { mention: "Erwähnung", collaborator: "Co-Autor", image_tag: "Bildmarkierung" },
    commentStatus: { open: "offen", resolved: "erledigt", dismissed: "verworfen" },
    target: { post: "Beitrag", image: "Bild", field: "Feld" },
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
  const label = (map, value) => map[value] ?? String(value ?? "");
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
      '<button data-draft="' + esc(d.id) + '"><strong>' + esc(d.id) + '</strong> · ' + esc(label(LABELS.format, d.format)) + ' · ' + esc(label(LABELS.draftStatus, d.status)) +
      '<br><span class="muted">Rev. ' + d.revision + " · " + esc(d.caption.length > 60 ? d.caption.slice(0, 60) + "…" : d.caption) + "</span></button>").join("");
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
          const active = document.activeElement;
          const editing = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");
          if (!editing) {
            await openDraft(draftId);
            setStatus("Entwurf wurde außerhalb dieser Ansicht geändert – neu geladen");
          } else {
            state.conflict = fresh.revision;
            renderConflict();
          }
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
    $("#editor-hint").classList.add("hidden");
    await loadOperator();
    renderDraft();
    renderSide();
    startPolling();
  }

  function accountName() {
    const accounts = state.operator ? state.operator.accounts : [];
    const active = accounts.find((account) => state.draft && account.id === state.draft.accountId);
    return active ? active.username : "dein_konto";
  }

  function images() { return state.draft ? state.draft.images.filter((image) => image.role === "main") : []; }
  function allImages() { return state.draft ? state.draft.images : []; }
  function isYellow() { return state.draft && state.draft.policy && state.draft.policy.yellowAssetIds.length > 0; }

  function renderConflict() {
    const el = $("#conflict-banner");
    if (!el) return;
    el.classList.toggle("hidden", state.conflict === null);
    if (state.conflict === null) { el.textContent = ""; return; }
    el.textContent = "Dieser Entwurf wurde zwischenzeitlich geändert (Rev. " + state.conflict + "). ";
    const button = document.createElement("button");
    button.className = "btn";
    button.textContent = "Neu laden";
    button.onclick = () => openDraft(state.draft.id);
    el.appendChild(button);
  }

  function renderDraft() {
    const draft = state.draft;
    const list = images();
    const current = list[state.imageIndex];
    const isStory = draft.format === "story";
    const policy = draft.policy;
    const media = current
      ? '<img id="main-image" src="' + previewUrl(current.assetId) + '" alt="' + esc(current.altText || "Vorschau") + '">'
      : '<div class="media-empty muted">Kein Bild im Entwurf</div>';
    const risk = isStory && state.showRisk && !state.pureImage
      ? '<div class="risk-zone top" style="height:' + state.riskZones.top + '%"></div><div class="risk-zone bottom" style="height:' + state.riskZones.bottom + '%"></div>' : "";
    const WARN_LABELS = { yellow: "gelb", red: "rot", unknown: "unbekannt" };
    const warnings = policy.warnings.map((w) =>
      '<div class="warn ' + (w.startsWith("red") ? "red" : "") + '">' +
      esc(w.replace(/^(yellow|red|unknown):/, (_, key) => WARN_LABELS[key] + ":")) + "</div>").join("");
    const captionText = state.captionExpanded ? draft.caption : draft.caption.slice(0, 140);
    const grid = state.showGrid
      ? '<div class="grid-3">' + list.map((image) => '<img src="' + previewUrl(image.assetId) + '" alt="">').join("") + "</div>"
      : "";
    const account = esc(accountName());
    const phone = isStory
      ? '<div class="phone story"><div class="story-frame">' + media + risk +
          (state.pureImage ? "" :
            '<div class="story-chrome"><div>' +
              '<div class="progress">' + list.map((_, i) => '<span class="' + (i === state.imageIndex ? "on" : "") + '"></span>').join("") + "</div>" +
              '<div class="story-head"><div class="avatar ring"><span></span></div><strong>' + account + '</strong><span class="time">' + esc(ago(draft.updatedAt)) + '</span><span class="story-close">✕</span></div>' +
            '</div><div class="story-bottom"><div class="story-reply">Antworte auf ' + account + " …</div>" + ICONS.heart + ICONS.share + "</div></div>") +
        "</div></div>"
      : '<div class="phone feed">' +
          '<div class="ig-head"><div class="avatar ring"><span></span></div><div class="ig-name"><strong>' + account + '</strong> · ' + esc(ago(draft.updatedAt)) + '</div><span class="ig-more">⋯</span></div>' +
          '<div class="media-stage">' + media +
            (list.length > 1 ? '<div class="dots">' + list.map((_, i) => '<span class="' + (i === state.imageIndex ? "on" : "") + '"></span>').join("") + "</div>" : "") + "</div>" +
          '<div class="ig-actions">' + ICONS.heart + ICONS.comment + ICONS.share + '<span class="save">' + ICONS.save + "</span></div>" +
          '<div class="ig-likes"><strong>Gefällt dir</strong></div>' +
          '<div class="ig-caption"><strong>' + account + "</strong>" + esc(captionText) +
            (draft.caption.length > 140 ? ' <button id="expand-caption">' + (state.captionExpanded ? "weniger" : "mehr") + "</button>" : "") + "</div>" +
        "</div>";

    $("#draft-editor").innerHTML =
      '<div class="row" style="justify-content:space-between"><h2 style="margin:.2rem 0">' + esc(draft.id) + '</h2>' +
      '<div class="row"><span class="badge">Rev. ' + draft.revision + '</span><span class="badge">' + esc(label(LABELS.format, draft.format)) + '</span>' +
      '<span class="badge">Prüfung: ' + esc(label(LABELS.policy, draft.policyState)) + '</span></div></div>' +
      '<div id="conflict-banner" class="banner' + (state.conflict === null ? " hidden" : "") + '"></div>' +
      warnings +
      '<div class="row" style="align-items:flex-start;gap:1rem">' +
      phone +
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
        (i > 0 ? '<button data-op="cover" data-i="' + i + '" title="als Cover" aria-label="als Cover">★</button>' : "<span></span>") +
        '<button data-op="up" data-i="' + i + '" title="nach vorne" aria-label="nach vorne">↑</button>' +
        '<button data-op="down" data-i="' + i + '" title="nach hinten" aria-label="nach hinten">↓</button>' +
        '<button data-op="remove" data-i="' + i + '" class="remove" title="entfernen" aria-label="entfernen">✕</button></div></div>').join("") + "</div>" +
      '<label for="caption">Caption</label><textarea id="caption">' + esc(draft.caption) + "</textarea>" +
      '<div id="alt-fields">' + list.map((image) =>
        '<label>Alt-Text ' + esc(image.assetId) + '</label>' +
        '<input type="text" data-alt="' + esc(image.assetId) + '" value="' + esc(image.altText) + '">').join("") + "</div>" +
      '<div id="people-list">' + (draft.people || []).map((person) =>
        '<span class="tag ' + (person.confirmed ? "" : "unconfirmed") + '">' + esc(person.handle) + " · " + esc(label(LABELS.role, person.role)) +
        (person.role === "image_tag" ? " (Position " + Math.round(Number(person.x) * 100) + " % / " + Math.round(Number(person.y) * 100) + " %)" : "") +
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
            if (!confirm("Bild aus dem Entwurf entfernen?")) return;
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
        '<div class="comment ' + (c.author === "agent" ? "agent" : "human") + '"><strong>' + esc(c.author === "agent" ? "Agent" : "Mensch") + "</strong> · " + esc(label(LABELS.target, c.targetKind)) +
        (c.assetId ? " · " + esc(c.assetId) : "") + "<br>" + esc(c.body) + '<br><span class="muted">' + esc(label(LABELS.commentStatus, c.status)) + " · Rev. " + c.sourceRevision + "</span></div>").join("") +
      '<textarea id="new-comment" placeholder="Notiz zum Beitrag, Bild oder Feld …"></textarea>' +
      '<div class="row"><select id="comment-target" style="width:auto"><option value="post">Beitrag</option><option value="image">Bild</option><option value="field">Feld</option></select>' +
      '<button class="btn primary" id="send-comment">Kommentar speichern</button></div>' +
      "<h3>Vorschläge</h3>" +
      (state.suggestions.length ? state.suggestions.map((s) =>
        '<div class="suggestion"><strong>' + esc(s.id) + "</strong> · " + esc({ proposed: "vorgeschlagen", accepted: "übernommen", discarded: "verworfen", stale: "veraltet" }[s.status] ?? s.status) + " · Basis Rev. " + s.baseRevision +
        '<pre style="white-space:pre-wrap;font-size:.75rem">' + esc(s.changes && typeof s.changes.caption === "string" && Object.keys(s.changes).length === 1 ? "Caption: " + s.changes.caption : JSON.stringify(s.changes, null, 1)) + "</pre>" +
        (s.status === "proposed" ? '<div class="row"><button class="btn primary" data-accept="' + esc(s.id) + '">Übernehmen</button><button class="btn" data-discard="' + esc(s.id) + '">Verwerfen</button></div>' : "") + "</div>").join("")
        : '<p class="muted">Keine Vorschläge.</p>') +
      "<h3>Personen</h3>" +
      (yellow ? '<div class="warn">Gelber Beitrag: keine Erwähnungen, Tags oder Co-Autoren möglich.</div>' : "") +
      '<div class="row"><input type="text" id="mention-handle" placeholder="@handle" style="width:60%" ' + (yellow ? "disabled" : "") + '><button class="btn" id="add-mention" ' + (yellow ? "disabled" : "") + ">Erwähnen</button></div>" +
      '<div class="row"><input type="text" id="collab-handle" placeholder="@collaborator" style="width:60%" ' + (yellow ? "disabled" : "") + '><button class="btn" id="add-collab" ' + (yellow ? "disabled" : "") + ">Co-Autor</button></div>" +
      '<p class="muted">' + (draft ? "Format " + esc(label(LABELS.format, draft.format)) + " · aktualisiert " + esc(fmtDateTime(draft.updatedAt)) : "") + "</p>" +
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
    const accounts = overview.accounts.length
      ? overview.accounts.map((account) =>
          '<div class="account-row"><strong>' + esc(account.username) + "</strong>" +
          (state.draft && state.draft.accountId === account.id ? ' <span class="badge">aktiv</span>' : "") +
          '<br><span class="muted">' +
          esc(label(LABELS.login, account.loginMethod)) + " · " + esc(account.externalAccountId) + " · " + esc(account.id) + "</span></div>").join("")
      : '<p class="muted">keine</p>';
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
      "<h4>Konten</h4>" + accounts +
      "<h4>Aktive Freigaben</h4><table><thead><tr><th>Entwurf</th><th>Rev.</th><th>Signer</th><th>Zeit</th></tr></thead><tbody>" +
      approvals + "</tbody></table>" +
      "<h4>Offene Jobs</h4><table><thead><tr><th>Entwurf</th><th>Status</th><th>Termin (UTC)</th><th>Konto</th></tr></thead><tbody>" +
      jobs + "</tbody></table>" +
      "<h4>Aufmerksamkeit nötig</h4><table><thead><tr><th>Entwurf</th><th>Status</th><th>Termin (UTC)</th><th>Grund · Zeit</th></tr></thead><tbody>" +
      attention + "</tbody></table>" +
      "<h4>Archiv-Sync</h4><p class='muted'>" + esc(sync ? ({ success: "erfolgreich", error: "Fehler", running: "läuft", never: "nie" }[sync.status] ?? sync.status) + " · " + (sync.lastSuccessAt ? fmtDateTime(sync.lastSuccessAt) : "nie") : "keine Aufzeichnung") + "</p>" +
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
      "<tr><td>" + esc(row.title) + "</td><td>" + esc(label(LABELS.coverageState, row.state)) + "</td><td>" + esc(label(LABELS.dataQuality, row.dataQuality)) + "</td><td>" +
      esc(row.lastInstagramUse ? fmtDate(row.lastInstagramUse) : "–") + "</td><td>" + esc(row.mainAction) + "</td></tr>").join("");
    const ideas = await api("/api/v1/archive/ideas?max=6");
    $("#ideas").innerHTML = ideas.ideas.length ? ideas.ideas.map((idea) =>
      '<div class="idea-card"><strong>' + esc(idea.title) + '</strong> <span class="badge">' + esc(label(LABELS.ideaKind, idea.kind)) + "</span><br>" +
      '<span class="muted">Warum jetzt:</span> ' + esc(idea.whyNow) + "<br>" +
      '<span class="muted">Was gab es schon:</span> ' + esc(idea.whatExisted) + "<br>" +
      '<span class="muted">Was wäre neu:</span> ' + esc(idea.whatIsNew) + "</div>").join("") : '<p class="muted">Keine passenden Ideen.</p>';
  }

  document.querySelectorAll("nav button").forEach((button) => {
    button.onclick = () => {
      document.querySelectorAll("nav button").forEach((other) => other.classList.toggle("active", other === button));
      $("#drafts-view").classList.toggle("hidden", button.dataset.view !== "drafts");
      $("#archive-view").classList.toggle("hidden", button.dataset.view !== "archive");
      if (button.dataset.view === "archive") {
        stopPolling();
        $("#side-content").innerHTML = '<p class="muted">Archiv-Ansicht: Abdeckung und Ideen. Kommentare, Personen und Freigaben bearbeitest du in einem Entwurf.</p>';
        loadArchive().catch((error) => setStatus(error.message, true));
      } else if (state.draft) {
        renderSide();
        startPolling();
      }
    };
  });
  $("#coverage-definition").onchange = () => loadArchive().catch((error) => setStatus(error.message, true));

  loadDrafts().catch((error) => setStatus(error.message, true));
})();
</script>
</body>
</html>`;
}
