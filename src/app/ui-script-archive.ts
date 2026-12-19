/**
 * Rendering fragment for the visual archive: series cards with honest local
 * previews, understandable German states and a local selection clipboard.
 */
export const ARCHIVE = `
  // The coverage API keeps machine-readable English reasons; translate them
  // at the presentation boundary only, never in the data or its tests.
  const REASON_DE = {
    "Instagram archive has not been synchronized completely": "Instagram-Archiv wurde nicht vollständig synchronisiert",
    "no match in the checked range (not: never posted)": "Kein Treffer im geprüften Bereich (nicht: nie gepostet)",
    "article publication state unknown": "Veröffentlichungsstatus des Artikels unbekannt",
    "history exists only for other formats or as collaboration": "Nur Verlauf in anderen Formaten oder als Kooperation",
  };
  const AVAILABILITY_DE = { omitted: "ausgelassen", deferred: "verschoben", blocked: "blockiert", rights_open: "Rechte offen" };
  function reasonText(reason) {
    if (!reason) return "";
    if (REASON_DE[reason]) return REASON_DE[reason];
    const openLinks = /^(\\d+) open link suggestion\\(s\\)$/.exec(reason);
    if (openLinks) return openLinks[1] + " offene Link-Vorschläge";
    const formatState = /^(feed|story|carousel|reel): (\\w+)$/.exec(reason);
    if (formatState) return label(LABELS.format, formatState[1]) + ": " + (AVAILABILITY_DE[formatState[2]] || formatState[2]);
    return reason;
  }

  function seriesLabel(row) {
    if (row.dataQuality !== "ok") return "Datenlage unvollständig";
    const base = row.state === "feed_published" ? "Bereits veröffentlicht"
      : row.state === "story_reel_or_collab" ? "Nur Story/Reel oder Kooperation"
      : row.state === "planned" ? "Geplant"
      : row.state === "draft_exists" ? "Entwurf vorhanden"
      : row.state === "postponed_or_excluded" ? "Zurückgestellt oder ausgeschlossen"
      : row.state === "check_mapping" ? "Zuordnung prüfen"
      : "Noch kein bestätigter Beitrag";
    return row.linkedPhotoCount > row.linkedPostCount ? base + " · Weitere Aufnahmen verfügbar" : base;
  }

  function seriesMatches(row) {
    const choice = $("#series-filter") ? $("#series-filter").value : "all";
    const coverage = $("#coverage-filter") ? $("#coverage-filter").value : "all";
    if (coverage !== "all" && row.state !== coverage) return false;
    if (choice === "all") return true;
    if (choice === "none") return ["no_hit_in_checked_range", "check_mapping", "draft_exists", "planned", "postponed_or_excluded"].includes(row.state);
    if (choice === "published") return row.state === "feed_published";
    if (choice === "more") return row.dataQuality === "ok" && row.linkedPhotoCount > row.linkedPostCount;
    if (choice === "unclear") return row.dataQuality !== "ok" || row.state === "coverage_unclear";
    if (choice === "occasion") return !!row.eventDate;
    return true;
  }

  function assetIdsFor(articleId) {
    // Only confirmed links produce draft images or local previews. The
    // productive writer links a photo to a post via mediaId; older fixtures
    // also set article_id directly on the photo link. Support both.
    const confirmed = state.archiveLinks.filter((link) => link.status === "confirmed");
    const mediaIds = new Set(confirmed
      .filter((link) => link.kind === "article_post" && link.articleId === articleId)
      .map((link) => link.mediaId));
    const ids = new Set();
    for (const link of confirmed) {
      if (link.kind !== "photo_media" || !link.assetId) continue;
      if (link.articleId === articleId || (link.mediaId && mediaIds.has(link.mediaId))) ids.add(link.assetId);
    }
    return [...ids];
  }

  function contactSheet(articleId) {
    const assets = assetIdsFor(articleId);
    if (!assets.length) return '<p class="muted small">Keine verknüpften Aufnahmen vorhanden.</p>';
    // Per asset, not by count: a carousel attaches several photos to one post,
    // so photoCount - postCount would mark a used photo as spare.
    const confirmed = state.archiveLinks.filter((link) => link.status === "confirmed");
    const postedMedia = new Set(confirmed
      .filter((link) => link.kind === "article_post" && link.articleId === articleId)
      .map((link) => link.mediaId));
    const used = new Set(confirmed
      .filter((link) => link.kind === "photo_media" && link.assetId &&
        (link.articleId === articleId || (link.mediaId && postedMedia.has(link.mediaId))))
      .map((link) => link.assetId));
    return '<div class="contact-sheet">' + assets.slice(0, 6).map((assetId) => {
      const spare = !used.has(assetId);
      return '<div class="contact-cell' + (spare ? ' unused' : '') + '"><img src="' + previewUrl(assetId) + '" alt="">' +
        (spare ? '<span>ungenutzt</span>' : '') + '</div>';
    }).join("") + '</div>';
  }

  function seriesIds(articleIds) {
    const ids = [...articleIds];
    for (const link of state.archiveLinks) {
      if (!articleIds.includes(link.articleId)) continue;
      if (link.assetId && !ids.includes(link.assetId)) ids.push(link.assetId);
      if (link.mediaId && !ids.includes(link.mediaId)) ids.push(link.mediaId);
    }
    return ids;
  }

  function renderSeries() {
    const host = $("#series-grid");
    if (!host) return;
    const visible = state.coverageRows.filter(seriesMatches);
    const summary = $("#series-summary");
    if (summary) summary.textContent = visible.length + " von " + state.coverageRows.length + " Serien";
    if (!visible.length) { host.innerHTML = '<p class="muted">Keine Serie für diesen Filter.</p>'; return; }
    host.innerHTML = visible.map((row) => {
      const picked = state.archivePicks.includes(row.articleId);
      const context = (row.eventDate ? "Anlass " + fmtDate(row.eventDate) : "ohne Anlassdatum") +
        (row.lastInstagramUse ? " · zuletzt " + fmtDate(row.lastInstagramUse) : " · keine Nutzung im geprüften Bereich");
      return '<article class="series-card' + (picked ? ' picked' : '') + '" data-series="' + esc(row.articleId) + '">' +
        '<div class="series-thumb">' + contactSheet(row.articleId) + '</div>' +
        '<div class="series-body"><strong>' + esc(row.title) + '</strong>' +
        '<span class="badge">' + esc(seriesLabel(row)) + '</span>' +
        '<span class="muted small">' + esc(context) + '</span>' +
        '<span class="muted small">' + esc(reasonText(row.reasons[0])) + '</span>' +
        '<details class="series-menu"><summary>Aktionen</summary>' +
        '<button class="btn small-btn" data-pick="' + esc(row.articleId) + '">' +
        (picked ? 'Vormerkung entfernen' : 'Serie merken') + '</button> ' +
        '<button class="btn small-btn" data-copy-series="' + esc(row.articleId) + '">IDs kopieren</button> ' +
        '<button class="btn small-btn" data-series-draft="' + esc(row.articleId) + '">Aus Serie Entwurf erstellen</button></details></div></article>';
    }).join("");
  }

  function renderPickBar() {
    const bar = $("#pick-bar");
    if (!bar) return;
    bar.classList.toggle("hidden", state.archivePicks.length === 0);
    if (!state.archivePicks.length) { bar.innerHTML = ""; return; }
    bar.innerHTML = '<strong>' + state.archivePicks.length + ' Serie(n) vorgemerkt</strong>' +
      '<span class="muted small">Entwurf direkt in der Serienkarte anlegen oder die Auswahl als IDs übernehmen.</span>' +
      '<button class="btn small-btn" id="pick-copy">IDs kopieren</button>' +
      '<button class="btn small-btn" id="pick-clear">Leeren</button>';
  }
`;
