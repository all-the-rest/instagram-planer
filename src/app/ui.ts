import { STYLES } from "./ui-styles.ts";
import { PROFILE_STYLES } from "./ui-styles-profile.ts";
import { CLIENT_SCRIPT } from "./ui-script.ts";

/**
 * Inline PNG favicon as a data URI: a neutral aperture ring on the accent
 * colour. No external asset and no URL literal in the document.
 */
export const FAVICON_DATA_URI =
  "data:image/png;base64," +
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAfUlEQVR42u2X0RHAIAhD3aDTdYLuP4OdACsmSOqRO3/N404gtlb6m6776aOTZhwG4jWmgqDmEMToQks0CK/xLAgE4NUyAMMcgmCZWxC06pGHCVePdgcE8NXzBXA+wNZHuL0N0weRxChOX0YS6zg9kEhEMolQKhHLZT4mpSi9UvKA/Iyz0rIAAAAASUVORK5CYII=";

/**
 * Embedded HTML/JS. No build step, no development server, no copied
 * Instagram assets: previews are composed from neutral shapes and local
 * derivative images. German labels, English code. The client lives in the
 * ui-script-* fragments so this shell and each fragment stay readable.
 */
export function renderIndex(options: { csrfToken: string; role?: string; identity?: string }): string {
  const escapeHtml = (value: string): string =>
    value.replace(/[&<>"']/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
  const role = options.role ?? "operator";
  const identity = options.identity ?? "local";
  const roleLabel = ({ viewer: "Betrachter", editor: "Redakteur", operator: "Betreiber" } as Record<string, string>)[role] ?? role;
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="csrf-token" content="${escapeHtml(options.csrfToken)}">
<link rel="icon" href="${FAVICON_DATA_URI}">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0f5563">
<title>Instagram-Planer · Leuchttisch</title>
<style>
${STYLES}
${PROFILE_STYLES}
</style>
</head>
<body data-role="${escapeHtml(role)}" data-identity="${escapeHtml(identity)}">
<header class="topbar">
  <div class="brand"><h1>Instagram-Planer</h1><span class="brand-sub">Leuchttisch</span></div>
  <nav aria-label="Bereiche">
    <button id="tab-drafts" class="active" data-view="drafts">Entwürfe</button>
    <button id="tab-archive" data-view="archive">Archiv</button>
  </nav>
  <div class="topbar-end">
    <span id="whoami" class="muted small" title="Angemeldete Identität und Rolle">${escapeHtml(identity)} · ${escapeHtml(roleLabel)}</span>
    <button id="account-chip" class="account-chip pending" aria-expanded="false" aria-controls="account-panel" aria-label="Kontostatus und Kontodetails"></button>
    <button id="agent-toggle" class="btn ghost" aria-expanded="false" aria-controls="agent-sheet">Agent</button>
    <button id="decision-toggle" class="btn ghost" aria-expanded="false" aria-controls="decision-panel">Entscheidungen <span id="decision-badge" class="badge attention hidden"></span></button>
    <button id="operator-toggle" class="btn ghost" aria-expanded="false" aria-controls="operator-panel">Betrieb <span id="operator-badge" class="badge attention hidden"></span></button>
    <span id="status" class="muted" role="status" aria-live="polite"></span>
  </div>
</header>
<div id="global-hint" class="global-hint hidden" role="status" aria-live="polite"></div>
<div id="toast" class="toast idle" role="status" aria-live="polite"></div>
<div id="copy-fallback" class="copy-fallback idle"></div>
<section id="account-panel" class="info-panel hidden" aria-label="Kontodetails"><div id="account-panel-content"></div></section>
<section id="decision-panel" class="decision-panel hidden" aria-label="Entscheidungen über alle Entwürfe">
  <div class="decision-head"><h2>Was braucht deine Aufmerksamkeit?</h2><span class="muted small">Eine Aufgabe nach der anderen · alle Entwürfe · Hindernisse vor Vorschlägen</span></div>
  <div class="decision-filters">
    <label for="decision-kind">Art</label>
    <select id="decision-kind" class="compact"><option value="all">alle Arten</option><option value="suggestion">Vorschlag</option><option value="sight">Sichtprüfung</option><option value="person">Person</option><option value="conflict">Konflikt</option></select>
    <label for="decision-draft">Entwurf</label>
    <select id="decision-draft" class="compact"><option value="all">alle Entwürfe</option></select>
    <label for="decision-state">Zustand</label>
    <select id="decision-state" class="compact"><option value="all">alle</option><option value="open">offen</option><option value="done">erledigt</option></select>
  </div>
  <div id="decision-list" class="decision-list"></div>
</section>
<div id="operator-panel" class="operator-panel hidden">
  <div id="operator-content" class="muted">Betrieb wird beim Öffnen geladen …</div>
  <p class="muted small">Freigabe, Export und Stopp erfolgen im Terminal: igplan approve|approval-preview|export|stop-all</p>
</div>
<main>
  <div id="drafts-view">
    <section id="hero" class="hero" aria-label="Einstieg"></section>
    <section id="agent-inline" class="agent-inline" aria-label="Mit deinem Agenten arbeiten"></section>
    <section id="profile-section" class="profile-section" aria-labelledby="profile-heading">
      <div class="profile-head">
        <h2 id="profile-heading" tabindex="-1">Profil-Vorschau</h2>
        <span class="muted small">Nur Vorschau · Freigabe, Terminierung und Veröffentlichung bleiben Terminal-Aktionen</span>
      </div>
      <p id="profile-status" class="profile-status muted small" role="status"></p>
      <div id="profile-content" class="profile-content"><p class="muted small">Profil-Vorschau wird geladen …</p></div>
    </section>
    <section id="gallery-section" class="gallery-section" aria-labelledby="gallery-heading">
      <div class="gallery-head"><h2 id="gallery-heading" tabindex="-1">Laufende Arbeiten</h2><span id="gallery-count" class="muted"></span></div>
      <div id="proposal-host"></div>
      <div id="new-draft-host"></div>
      <div id="draft-gallery" class="draft-gallery"><div class="gallery-empty muted">Entwürfe werden geladen …</div></div>
    </section>
    <section id="draft-editor" class="editor hidden" aria-label="Geöffneter Entwurf"></section>
  </div>
  <div id="archive-view" class="hidden">
    <div class="archive-intro">
      <h2>Ideen für die nächste Geschichte</h2>
      <p class="muted">Aus Anlass, geprüftem Bildbestand und bisheriger Abdeckung – die administrativen Tabellen kommen danach.</p>
    </div>
    <div id="ideas" class="ideas-grid"></div>
    <section class="series-section" aria-labelledby="series-heading">
      <div class="series-head"><h2 id="series-heading">Serien im Archiv</h2><span id="series-summary" class="muted small"></span></div>
      <div class="series-filters">
        <label for="series-filter">Serienzustand</label>
        <select id="series-filter" class="compact">
          <option value="all">alle Serien</option>
          <option value="none">Noch kein bestätigter Beitrag</option>
          <option value="published">Bereits veröffentlicht</option>
          <option value="more">Weitere Aufnahmen verfügbar</option>
          <option value="unclear">Datenlage unvollständig</option>
          <option value="occasion">Passender Anlass</option>
        </select>
        <span class="muted small">Filter kombinieren sich mit Definition und Zustand der Detailtabelle.</span>
      </div>
      <div id="series-grid" class="series-grid"></div>
      <div id="pick-bar" class="pick-bar hidden"></div>
    </section>
    <section class="coverage-section" aria-labelledby="coverage-heading">
      <div class="coverage-head">
        <div><h2 id="coverage-heading">Abdeckung im Detail</h2><p class="muted small" id="coverage-summary"></p></div>
        <div class="row">
          <label for="coverage-definition">Suche nach</label>
          <select id="coverage-definition" class="compact">
            <option value="own_feed">eigenem Feed-Beitrag</option>
            <option value="any_presence">irgendeiner Instagram-Präsenz</option>
            <option value="including_collaborations">einschließlich Kooperationen</option>
          </select>
          <label for="coverage-filter">Zustand</label>
          <select id="coverage-filter" class="compact"><option value="all">alle Zustände</option></select>
          <button id="coverage-toggle" class="btn">Tabelle anzeigen</button>
        </div>
      </div>
      <div id="coverage-detail" class="hidden">
        <table id="coverage-table"><thead><tr><th>Artikel</th><th>Status</th><th>Datenqualität</th><th>Letzte Nutzung</th><th>Aktion</th></tr></thead><tbody></tbody></table>
      </div>
    </section>
  </div>
</main>
<footer id="action-bar" class="action-bar hidden"><div id="action-content" class="action-content"></div></footer>
<div id="approval-sheet" class="sheet-backdrop hidden" role="dialog" aria-modal="true" aria-label="Freigabeabzug"><div id="sheet-content" class="approval-sheet"></div></div>
<div id="agent-sheet" class="sheet-backdrop hidden" role="dialog" aria-modal="true" aria-label="Einrichtung des Agenten"><div id="agent-content" class="agent-sheet"></div></div>
<script>
${CLIENT_SCRIPT}
</script>
</body>
</html>`;
}
