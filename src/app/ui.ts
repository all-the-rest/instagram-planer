import { STYLES } from "./ui-styles.ts";
import { CLIENT_SCRIPT } from "./ui-script.ts";

/**
 * Embedded HTML/JS. No build step, no development server, no copied
 * Instagram assets: previews are composed from neutral shapes and local
 * derivative images. German labels, English code. The client lives in the
 * ui-script-* fragments so this shell and each fragment stay readable.
 */
export function renderIndex(options: { sessionToken: string }): string {
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="session-token" content="${options.sessionToken}">
<title>Instagram-Planer · Leuchttisch</title>
<style>
${STYLES}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand"><h1>Instagram-Planer</h1><span class="brand-sub">Leuchttisch</span></div>
  <nav aria-label="Bereiche">
    <button id="tab-drafts" class="active" data-view="drafts">Entwürfe</button>
    <button id="tab-archive" data-view="archive">Archiv</button>
  </nav>
  <div class="topbar-end">
    <button id="operator-toggle" class="btn ghost" aria-expanded="false" aria-controls="operator-panel">Betrieb <span id="operator-badge" class="badge attention hidden"></span></button>
    <span id="status" class="muted" role="status" aria-live="polite"></span>
  </div>
</header>
<div id="operator-panel" class="operator-panel hidden">
  <div id="operator-content" class="muted">Betrieb wird beim Öffnen geladen …</div>
  <p class="muted small">Freigabe, Export und Stopp erfolgen im Terminal: igplan approve|approval-preview|export|stop-all</p>
</div>
<main>
  <div id="drafts-view">
    <section class="gallery-section" aria-labelledby="gallery-heading">
      <div class="gallery-head"><h2 id="gallery-heading">Laufende Arbeiten</h2><span id="gallery-count" class="muted"></span></div>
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
<script>
${CLIENT_SCRIPT}
</script>
</body>
</html>`;
}
