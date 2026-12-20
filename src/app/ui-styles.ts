/**
 * Embedded stylesheet for the local UI. German labels, neutral shapes, no
 * copied Instagram assets. Layout: gallery on top, light table in the middle,
 * context inspector on the right, action bar at the bottom.
 */
export const STYLES = `
  :root {
    color-scheme: light;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    --ink: #1f2b30;
    --muted: #5b6474;
    --line: #ded8ce;
    --paper: #faf7f2;
    --card: #fffdf9;
    --accent: #0f5563;
    --accent-soft: #e4f0f1;
    --yellow: #8a5a00;
    --yellow-soft: #fff4d6;
    --red: #b42318;
    --red-soft: #fdecea;
    --green: #18794e;
    --orange: #b54708;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink); font-size: 14px; }
  h1, h2, h3 { margin: 0 0 .4rem; font-family: Georgia, "Iowan Old Style", "Palatino Linotype", serif; font-weight: 600; }
  h4 { margin: 0 0 .4rem; }
  h2 { font-size: 1.35rem; }
  h3 { font-size: 1.05rem; }
  h4 { font-size: .85rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  p { margin: .25rem 0 .6rem; }
  .muted { color: var(--muted); }
  .small { font-size: .76rem; }
  .tech { font-family: ui-monospace, monospace; font-size: .78em; opacity: .75; }
  .hidden { display: none !important; }
  .row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; }
  button:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible,
  select:focus-visible, summary:focus-visible, .lt-tile:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 2px;
  }

  /* header + collapsible operator */
  .topbar { position: sticky; top: 0; z-index: 20; display: flex; gap: 1.2rem; align-items: center;
    padding: .7rem 1.4rem; background: var(--card); border-bottom: 1px solid var(--line); }
  .brand { display: flex; align-items: baseline; gap: .6rem; }
  .brand h1 { font-size: 1.05rem; margin: 0; }
  .brand-sub { font-size: .75rem; color: var(--accent); letter-spacing: .08em; text-transform: uppercase; }
  nav { display: flex; gap: .35rem; }
  nav button { border: 1px solid var(--line); border-radius: 999px; padding: .35rem .9rem;
    background: none; color: inherit; cursor: pointer; font: inherit; }
  nav button.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .topbar-end { margin-left: auto; display: flex; align-items: center; gap: 1rem; }
  .operator-panel { position: sticky; top: 58px; z-index: 19; background: var(--card);
    border-bottom: 1px solid var(--line); padding: 1rem 1.4rem; max-height: 42vh; overflow: auto; }
  .operator-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem 1.5rem; }
  .account-row { padding: .3rem 0; border-bottom: 1px solid var(--line); }
  .attention-table tbody tr { background: var(--red-soft); }

  /* persistent account chip, agent panel and retry hint */
  .account-chip { display: flex; align-items: center; gap: .4rem; border: 1px solid var(--line); border-radius: 999px;
    background: var(--card); padding: .25rem .55rem .25rem .3rem; font-size: .8rem; cursor: pointer; color: inherit; }
  .account-chip:hover { border-color: var(--accent); }
  .chip-avatar { position: relative; width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center;
    background: var(--muted); color: #fff; font-size: .7rem; font-weight: 700; overflow: hidden; }
  .chip-avatar-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; border-radius: 50%; }
  .account-chip.ok .chip-avatar { background: #2e7d52; }
  .chip-name { font-weight: 600; }
  .chip-status { color: var(--muted); }
  .account-chip.ok .chip-status { color: #2e7d52; }
  .chip-caret { color: var(--muted); }
  .info-panel { position: sticky; top: 58px; z-index: 19; background: var(--card);
    border-bottom: 1px solid var(--line); padding: .8rem 1.4rem; max-height: 46vh; overflow: auto; }
  .account-head { display: flex; gap: .8rem; align-items: baseline; flex-wrap: wrap; }
  .account-detail { border: 1px solid var(--line); border-radius: 10px; padding: .5rem .6rem; margin: .4rem 0; }
  .panel-avatar { width: 28px; height: 28px; border-radius: 50%; object-fit: cover; vertical-align: middle; margin-right: .45rem; }
  .cmd-row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin: .25rem 0; }
  .cmd-row code { background: var(--paper); border: 1px solid var(--line); border-radius: 6px;
    padding: .2rem .4rem; font-size: .76rem; overflow-wrap: anywhere; }
  .global-hint { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; background: var(--yellow-soft);
    border-bottom: 1px solid var(--yellow); padding: .5rem 1.4rem; font-size: .85rem; }
  .hint-symbol { font-weight: 700; }
  .toast { position: fixed; left: 50%; bottom: 1.4rem; transform: translateX(-50%); z-index: 300;
    background: var(--ink); color: #fff; border-radius: 999px; padding: .45rem .95rem; font-size: .86rem;
    box-shadow: 0 8px 24px #0003; max-width: min(90vw, 40rem); text-align: center; }
  .toast.error { background: var(--red); color: #fff; }
  .copy-fallback { position: fixed; left: 50%; bottom: 4.2rem; transform: translateX(-50%); z-index: 301;
    width: min(92vw, 46rem); max-height: 40vh; overflow: auto; background: var(--card);
    border: 1px solid var(--red); border-radius: 10px; padding: .6rem .8rem; box-shadow: 0 8px 24px #0003; }
  /* Idle = rendered but visually hidden: the live region must stay in the
     accessibility tree, otherwise text changes are not announced. */
  .toast.idle, .copy-fallback.idle { width: 1px; height: 1px; padding: 0; border: 0; margin: -1px;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap; background: transparent;
    box-shadow: none; color: transparent; }
  .copy-fallback-head { display: flex; gap: .6rem; justify-content: space-between; align-items: center; margin-bottom: .3rem; }
  .copy-fallback code { display: block; white-space: pre-wrap; overflow-wrap: anywhere; font-size: .78rem; }
  .btn-icon { margin-right: .3rem; font-size: .95em; }
  .agent-sheet { width: min(900px, 96vw); max-height: 86vh; overflow: auto; background: var(--card);
    border-radius: 14px; padding: 1.1rem 1.3rem; box-shadow: 0 18px 50px #0005; }
  .agent-sheet h4 { margin: .9rem 0 .3rem; }
  .prompt-card { display: flex; gap: .6rem; align-items: center; justify-content: space-between;
    border: 1px solid var(--line); border-radius: 8px; padding: .4rem .6rem; margin: .3rem 0; }
  .prompt-card code { font-size: .8rem; overflow-wrap: anywhere; }
  .account-tag { display: inline-block; border: 1px solid var(--accent); color: var(--accent);
    border-radius: 999px; padding: .05rem .45rem; font-size: .78rem; background: var(--accent-soft); }
  .account-tag.unknown { border-color: var(--line); color: var(--muted); background: none; font-size: .7rem; }
  .account-tag.prominent { font-size: .95rem; font-weight: 600; padding: .2rem .6rem; }
  .public-label { display: inline-block; border: 1px solid var(--accent); color: var(--accent);
    background: var(--accent-soft); border-radius: 999px; padding: .05rem .45rem; font-size: .68rem;
    text-transform: none; letter-spacing: 0; font-weight: 600; }
  .internal-label { display: inline-block; border: 1px dashed var(--orange); color: var(--orange);
    border-radius: 999px; padding: .05rem .45rem; font-size: .68rem; text-transform: none;
    letter-spacing: 0; white-space: nowrap; }
  .sheet-account { display: flex; gap: .6rem; align-items: center; background: var(--accent-soft);
    border: 1px solid var(--accent); border-radius: 8px; padding: .4rem .6rem; margin: .5rem 0; }
  .gallery-empty { display: grid; gap: .5rem; justify-items: start; padding: 1.2rem; border: 1px dashed var(--line); border-radius: 12px; }
  .gallery-empty p { margin: 0; max-width: 46rem; }
  .new-draft { border: 1px solid var(--line); border-radius: 12px; padding: .7rem .9rem; background: var(--card); margin-bottom: .8rem; }
  .proposal-panel { border: 1px dashed var(--accent); border-radius: 12px; padding: .7rem .9rem; background: var(--card); margin-bottom: .8rem; }
  .proposal-head { display: flex; align-items: baseline; gap: .6rem; flex-wrap: wrap; }
  .proposal-head h3 { margin: 0; font-size: .95rem; }
  .proposal-card { display: grid; grid-template-columns: 5rem 1fr auto; gap: .6rem; align-items: center;
    border-top: 1px solid var(--line); padding: .6rem 0; }
  .proposal-card:first-of-type { border-top: 0; }
  .proposal-media { display: flex; flex-direction: column; gap: .2rem; }
  .proposal-cover { width: 5rem; height: 5rem; object-fit: cover; border-radius: 8px; background: var(--line); }
  .proposal-body { display: flex; flex-direction: column; gap: .2rem; min-width: 0; }
  .proposal-body strong { overflow-wrap: anywhere; }
  .proposal-actions { display: flex; gap: .35rem; flex-wrap: wrap; justify-content: flex-end; }
  .new-draft-body { display: grid; gap: .5rem; margin-top: .7rem; }
  .new-draft-body[hidden] { display: none; }
  .nd-error:empty { display: none; }
  .nd-error { margin: 0; color: var(--orange, #b45309); font-weight: 600; }
  .new-draft-grid { display: grid; grid-template-columns: max-content minmax(8rem, 16rem); gap: .4rem .7rem; align-items: center; }
  .new-draft-grid textarea { grid-column: 1 / -1; }
  .nd-media-head { display: flex; gap: .6rem; align-items: baseline; flex-wrap: wrap;
    border: 0; padding: 0; margin: 0; }
  .nd-media-head legend { font-size: .8rem; color: var(--muted); padding: 0; }
  .nd-media-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: .4rem; max-height: 12rem; overflow: auto; }
  .nd-media { display: flex; align-items: center; gap: .35rem; border: 1px solid var(--line); border-radius: 8px; padding: .25rem; }
  .nd-media img { width: 32px; height: 32px; object-fit: cover; border-radius: 4px; }
  .nd-media span { overflow: hidden; text-overflow: ellipsis; }
  .nd-actions { display: flex; gap: .8rem; align-items: center; flex-wrap: wrap; }
  .nd-upload { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }

  .contact-sheet { display: grid; grid-template-columns: repeat(auto-fill, minmax(72px, 1fr)); gap: 4px; margin: .4rem 0; }
  .contact-cell { position: relative; aspect-ratio: 1; overflow: hidden; border-radius: 6px; background: #e9e3da; }
  .contact-cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .contact-cell.unused { outline: 2px dashed var(--accent); outline-offset: -2px; }
  .contact-cell span { position: absolute; bottom: 0; left: 0; right: 0; text-align: center;
    background: #0f5563cc; color: #fff; font-size: .6rem; }
  .series-menu summary { font-size: .76rem; }
  .check-question { border-left: 3px solid var(--accent); padding: .2rem .6rem; margin: .5rem 0; }
  .meta-details { border-top: 1px solid var(--line); padding-top: .3rem; }

  /* shared decision inbox across all drafts */
  .decision-priority { margin: .6rem 0 .25rem; font-family: Georgia, serif; text-transform: none;
    letter-spacing: 0; color: var(--ink); font-size: .95rem; }
  .decision-thumb { width: 44px; height: 44px; object-fit: cover; border-radius: 6px; flex: none; }
  .decision-panel { position: sticky; top: 58px; z-index: 18; background: var(--card);
    border-bottom: 1px solid var(--line); padding: .85rem 1.4rem; max-height: 48vh; overflow: auto; }
  .decision-head { display: flex; gap: .8rem; align-items: baseline; }
  .decision-filters { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; margin: .4rem 0 .7rem; }
  .decision-filters label { margin: 0; }
  .decision-list { display: grid; gap: .5rem; }
  .decision-group { border: 1px solid var(--line); border-radius: 10px; padding: .45rem .6rem; }
  .decision-group h4 { margin-bottom: .3rem; }
  .decision-row { display: flex; gap: .6rem; align-items: center; width: 100%; text-align: left;
    border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: inherit;
    padding: .4rem .5rem; margin: .25rem 0; cursor: pointer; font: inherit; }
  .decision-row:hover { border-color: var(--accent); }
  .decision-text { display: flex; flex-direction: column; gap: .1rem; flex: 1; }
  .decision-row.done { opacity: .65; }
  .decision-row.stale { border-color: var(--yellow); background: var(--yellow-soft); }
  .decision-row.conflict { border-color: var(--red); }
  .badge.kind { border-color: var(--accent); color: var(--accent); }
  .badge.stale { border-color: var(--yellow); color: var(--yellow); background: var(--yellow-soft); white-space: normal; }
  .suggestion.stale { border-left-color: var(--yellow); }
  .caption-text { white-space: pre-wrap; line-height: 1.35; }
  .impact-preview { margin-top: .5rem; border: 1px dashed var(--accent); border-radius: 8px;
    padding: .5rem; background: var(--accent-soft); }
  .mini-preview { font-size: .82rem; line-height: 1.35; white-space: pre-wrap; margin: .25rem 0 .4rem; }
  .small-btn { padding: .2rem .5rem; font-size: .76rem; }
  .preview-badge { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

  /* shared controls */
  .btn { border: 1px solid var(--line); background: var(--card); color: inherit; padding: .38rem .75rem;
    border-radius: 8px; cursor: pointer; font: inherit; }
  .btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  /* Keep white text on filled buttons; .btn:hover alone would win by specificity. */
  .btn.primary:hover:not(:disabled) { background: #2a5b96; border-color: #2a5b96; color: #fff; }
  .btn.ghost { background: transparent; }
  .btn:disabled { opacity: .4; cursor: not-allowed; }
  input[type=text], input[type=number], textarea, select { width: 100%; padding: .45rem .55rem;
    border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: inherit; font: inherit; }
  .compact { width: auto; min-width: 130px; }
  textarea { min-height: 84px; resize: vertical; }
  label { display: block; font-size: .8rem; margin: .5rem 0 .2rem; color: var(--muted); }
  .check { display: inline-flex; gap: .4rem; align-items: center; font-size: .82rem; color: inherit; margin: .2rem .8rem .2rem 0; }
  .check input { width: auto; }
  details { margin-top: .5rem; font-size: .82rem; }
  summary { cursor: pointer; color: var(--accent); }
  .badge { display: inline-block; font-size: .68rem; padding: .1rem .45rem; border-radius: 999px;
    border: 1px solid var(--line); background: var(--card); white-space: nowrap; }
  .badge.yellow { border-color: var(--yellow); color: var(--yellow); background: var(--yellow-soft); }
  .badge.red { border-color: var(--red); color: var(--red); background: var(--red-soft); }
  .badge.attention { border-color: var(--red); color: #fff; background: var(--red); }
  .badge.cover { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .badge.note { border-color: var(--orange); color: var(--orange); }
  .warn { border: 1px solid var(--yellow); background: var(--yellow-soft); border-radius: 8px;
    padding: .5rem .7rem; margin: .5rem 1.4rem 0; font-size: .84rem; }
  .warn.red { border-color: var(--red); background: var(--red-soft); }
  .banner { border: 1px solid var(--red); background: var(--red-soft); border-radius: 8px;
    padding: .5rem .7rem; margin: .6rem 1.4rem 0; }
  .error { color: var(--red); }
  table { width: 100%; border-collapse: collapse; font-size: .84rem; background: var(--card); }
  th, td { text-align: left; padding: .4rem .55rem; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
  th { color: var(--muted); font-weight: 600; }

  /* photographic home: one generous print, then the rest */
  .hero { padding: 1.2rem 1.4rem .2rem; }
  .hero.work-hero { display: grid; grid-template-columns: minmax(260px, 42%) 1fr; gap: 1.6rem;
    align-items: center; background: var(--card); border-radius: 18px; padding: 1.1rem;
    box-shadow: 0 10px 32px #1f2b3010; }
  .hero-image { height: 300px; border-radius: 12px; overflow: hidden; background: #e9e3da; }
  .hero-image img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .hero-copy h2 { font-size: 2rem; line-height: 1.12; margin: .2rem 0 .5rem; }
  .hero-step { font-size: .95rem; }
  .hero-cta { padding: .7rem 1.2rem; font-size: .95rem; }
  .hero.empty-hero { text-align: center; padding: 3rem 1.4rem 2rem; }
  .hero.empty-hero h2 { font-size: 2.2rem; }
  .hero-foot { margin-top: .8rem; }
  .gallery-section, .editor { transition: opacity .18s ease; }
  .gallery-section.hidden-way { display: none; }
  .editor-nav { display: flex; gap: .8rem; align-items: center; flex-wrap: wrap; margin-bottom: .4rem; }
  .draft-switcher { display: flex; gap: .35rem; overflow-x: auto; padding-bottom: .2rem; }
  .draft-switcher button { border: 1px solid var(--line); border-radius: 999px; background: var(--card);
    color: var(--muted); padding: .25rem .65rem; font: inherit; font-size: .78rem; cursor: pointer; white-space: nowrap; }
  .draft-switcher button.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

  /* gallery of running work */
  .gallery-section { padding: 1.1rem 1.4rem .6rem; }
  .gallery-head { display: flex; align-items: baseline; gap: .8rem; }
  .gallery-card { transition: transform .18s ease, box-shadow .18s ease, border-color .18s ease; }
  .gallery-card:hover { transform: translateY(-4px); box-shadow: 0 12px 26px #1f2b3022; }
  .draft-gallery { display: flex; gap: .8rem; overflow-x: auto; padding: .3rem .1rem .8rem; }
  .gallery-empty { padding: 1.2rem; border: 1px dashed var(--line); border-radius: 12px; }

  /* inline agent tasks: a short work bar, not a hidden dialog */
  .agent-inline { padding: .2rem 1.4rem .5rem; }
  .agent-inline:empty, .agent-inline.hidden { display: none; }
  .agent-inline-head { display: flex; gap: .8rem; align-items: baseline; flex-wrap: wrap; margin-bottom: .35rem; }
  .agent-inline-head strong { font-family: Georgia, serif; font-size: 1.05rem; }
  .agent-inline-head .muted { margin-right: auto; }
  .agent-inline-head .btn { margin-left: 0; }
  .agent-inline.compact { padding-top: .1rem; }
  .agent-task-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: .5rem; }
  .agent-task { display: flex; gap: .5rem; align-items: flex-start; border: 1px solid var(--line);
    border-radius: 10px; background: var(--card); padding: .5rem .6rem; }
  .agent-task-icon { font-size: 1.1rem; color: var(--accent); line-height: 1.2; }
  .agent-task-body { display: flex; flex-direction: column; gap: .15rem; min-width: 0; flex: 1; }
  .agent-task-body strong { font-size: .82rem; }
  .agent-task-prompt { font-size: .72rem; line-height: 1.3; overflow-wrap: anywhere; color: var(--ink); }
  .agent-task-body .muted { font-size: .68rem; }
  .agent-task .btn { flex: none; }

  .gallery-card { flex: 0 0 300px; display: flex; flex-direction: column; text-align: left;
    border: 1px solid var(--line); border-radius: 14px; background: var(--card); color: inherit;
    padding: 0; cursor: pointer; overflow: hidden; }
  .gallery-card:hover { border-color: var(--accent); }
  .gallery-card.active { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  .gallery-thumb { display: block; height: 176px; background: #e9e3da; }
  .gallery-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .thumb-empty { height: 100%; display: grid; place-items: center; color: var(--muted); font-size: .8rem; }
  .gallery-card-body { display: flex; flex-direction: column; gap: .15rem; padding: .6rem .7rem .7rem; }
  .gallery-card-body strong { font-size: .88rem; line-height: 1.25; }
  .gallery-card-body .decision { font-size: .75rem; color: var(--green); }
  .gallery-card-body .decision.attention { color: var(--yellow); }

  /* open draft: stage, light table, inspector */
  .editor { padding: .4rem 1.4rem 1.4rem; }
  .editor-top { display: flex; gap: 1rem; align-items: flex-start; justify-content: space-between; padding: .5rem 0 .7rem; }
  .mode-switch { display: flex; gap: .35rem; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
  .editor-columns { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 1.2rem; margin-top: .8rem; }
  .center-col { min-width: 0; }
  .stage { border: 1px solid var(--line); border-radius: 14px; background: var(--card); overflow: hidden; }
  .stage-canvas { position: relative; min-height: 420px; display: grid; place-items: center;
    background: #efe9e0; }
  .stage-canvas img { display: block; max-width: 100%; max-height: 70vh; object-fit: contain; }
  .stage-corner { position: absolute; left: .7rem; right: .7rem; display: flex; gap: .4rem; }
  .stage-corner.top { top: .7rem; }
  .stage-corner.bottom { bottom: .7rem; justify-content: flex-end; }
  .stage-corner.top { color: var(--ink); }
  .stage-corner .badge { background: #ffffffdd; }
  .stage-controls { display: flex; gap: .5rem; align-items: center; padding: .6rem .7rem; border-top: 1px solid var(--line); }
  .media-empty { min-height: 360px; display: grid; place-items: center; }
  .lt-toolbar { display: flex; gap: 1rem; align-items: center; justify-content: space-between;
    margin: 1rem 0 .5rem; }
  .lighttable { display: grid; grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
    gap: .7rem; outline-offset: 3px; scroll-snap-type: x proximity; }
  .lt-tile { position: relative; display: flex; flex-direction: column; border: 1px solid var(--line);
    border-radius: 12px; background: var(--card); padding: .45rem; cursor: grab; user-select: none;
    scroll-snap-align: start; transition: transform .18s ease, box-shadow .18s ease; }
  .lt-tile:hover { transform: translateY(-3px); box-shadow: 0 10px 22px #1f2b3018; }
  .lt-tile.selected { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  .lt-tile.cover::after { content: ""; position: absolute; inset: -1px; border: 2px solid var(--accent);
    border-radius: 12px; pointer-events: none; }
  .lt-tile.yellow { background: #fffcf2; }
  .lt-tile.dragging { opacity: .45; }
  .lt-num { position: absolute; top: .55rem; left: .55rem; z-index: 2; background: #1c2430cc; color: #fff;
    font-size: .7rem; padding: .1rem .4rem; border-radius: 6px; }
  .lt-thumb { display: block; height: 150px; background: #dfe3e9; border-radius: 8px; overflow: hidden; }
  .lt-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; pointer-events: none; }
  .lt-meta { display: flex; flex-direction: column; gap: .1rem; margin: .4rem .1rem .2rem; }
  .lt-meta strong { font-size: .8rem; line-height: 1.2; }
  .lt-flags { display: flex; flex-wrap: wrap; gap: .25rem; margin-bottom: .3rem; }
  .lt-ops { display: flex; gap: .25rem; border-top: 1px solid var(--line); padding-top: .3rem; }
  .lt-ops button { flex: 1; border: 1px solid var(--line); background: var(--card); color: inherit;
    border-radius: 6px; cursor: pointer; min-height: 26px; }
  .lt-ops button.remove { color: var(--red); }

  .inspector { border: 1px solid var(--line); border-radius: 14px; background: var(--card);
    padding: .8rem; overflow: visible; max-height: none; }
  .insp-tabs { display: flex; gap: .25rem; flex-wrap: wrap; border-bottom: 1px solid var(--line); margin-bottom: .7rem; }
  .insp-tabs button { border: 0; background: none; padding: .4rem .55rem; font: inherit; color: var(--muted); cursor: pointer; }
  .insp-tabs button.active { color: var(--accent); border-bottom: 2px solid var(--accent); }
  .insp-title { display: flex; gap: .5rem; align-items: baseline; justify-content: space-between; }
  .field-note { margin: .15rem 0 .6rem; }
  .comment, .suggestion { border: 1px solid var(--line); border-left: 4px solid var(--green);
    border-radius: 8px; padding: .5rem .6rem; margin: .45rem 0; font-size: .82rem; }
  .comment.agent, .suggestion { border-left-color: var(--accent); }
  .comment-head { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; margin-bottom: .25rem; }
  .comment-body { white-space: pre-wrap; margin-bottom: .2rem; }
  .tag-list { display: flex; flex-wrap: wrap; gap: .3rem; margin: .4rem 0; }
  .tag { display: inline-flex; gap: .35rem; align-items: center; border: 1px solid var(--line);
    border-radius: 999px; padding: .15rem .5rem; font-size: .75rem; }
  .tag.unconfirmed { border-style: dashed; border-color: var(--orange); }
  .tag button { border: 0; background: none; color: var(--accent); cursor: pointer; padding: 0 .1rem; }
  .person-decisions { display: grid; gap: .4rem; }
  .person-decision { border: 1px solid var(--line); border-left: 3px solid var(--accent);
    border-radius: 8px; padding: .4rem .55rem; background: var(--card); }
  .person-decision.unconfirmed { border-left-color: var(--orange); border-style: dashed; }
  .person-head { display: flex; gap: .5rem; align-items: baseline; margin-bottom: .25rem; }
  .person-q { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap;
    font-size: .8rem; margin: .2rem 0; }
  .person-q .muted { min-width: 7rem; font-size: .7rem; text-transform: uppercase; letter-spacing: .03em; }
  .before-after { display: grid; gap: .4rem; margin: .4rem 0; }
  .before-after > div { border: 1px dashed var(--line); border-radius: 6px; padding: .4rem; white-space: pre-wrap; }
  .before-after .after { border-color: var(--accent); background: var(--accent-soft); }

  /* review modes */
  .review-panel { border: 1px solid var(--line); border-radius: 14px; background: var(--card);
    padding: .8rem 1rem 1rem; }
  .review-head { display: flex; gap: .8rem; align-items: baseline; margin-bottom: .7rem; }
  .review-center { display: flex; gap: 1.5rem; align-items: flex-start; justify-content: center; flex-wrap: wrap;
    width: 100%; }
  .review-tools { max-width: 460px; text-align: center; margin: .5rem auto 0; }
  .phone { width: 320px; flex: none; border: 1px solid var(--line); border-radius: 24px; background: #fff;
    color: #111; overflow: hidden; box-shadow: 0 10px 28px #1c243025; }
  .ig-head { display: flex; align-items: center; gap: .5rem; padding: .6rem .7rem .45rem; }
  .avatar { width: 32px; height: 32px; border-radius: 50%; flex: none;
    background: linear-gradient(45deg, #777, #333); }
  .avatar.ring { padding: 2px; background: conic-gradient(#feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); }
  .avatar.ring > span { display: block; width: 100%; height: 100%; border-radius: 50%;
    background: linear-gradient(45deg, #cfcfcf, #8f8f8f); border: 2px solid #fff; }
  .ig-name { font-size: .75rem; }
  .ig-more { margin-left: auto; font-size: 1.1rem; }
  .media-stage { position: relative; background: #fafafa; overflow: hidden; }
  .media-stage img { display: block; width: 100%; max-height: 380px; object-fit: cover; }
  .dots { position: absolute; left: 0; right: 0; bottom: 8px; display: flex; gap: 5px; justify-content: center; }
  .dots span { width: 6px; height: 6px; border-radius: 50%; background: #fff9; box-shadow: 0 0 2px #0008; }
  .dots span.on { background: #fff; }
  .ig-actions { display: flex; gap: .75rem; padding: .5rem .7rem .25rem; }
  .ig-actions .save { margin-left: auto; }
  .ig-likes { padding: 0 .7rem; font-size: .82rem; }
  .ig-caption { padding: .15rem .7rem .7rem; font-size: .82rem; line-height: 1.35; white-space: pre-wrap; }
  .ig-caption button { border: 0; background: none; color: var(--muted); cursor: pointer; }
  .phone.story { border: 0; border-radius: 24px; background: #000; color: #fff; box-shadow: 0 10px 28px #0004; }
  /* True 9:16 so object-fit crop and the percentage risk zones line up. */
  .story-frame { position: relative; aspect-ratio: 9 / 16; border-radius: 24px; overflow: hidden; background: #000; }
  .story-frame > img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .story-chrome { position: absolute; inset: 0; display: flex; flex-direction: column;
    justify-content: space-between; pointer-events: none; }
  .story-chrome::before { content: ""; position: absolute; inset: 0;
    background: linear-gradient(#000b 0%, #0005 14%, #0000 26%, #0000 66%, #000b 100%); }
  .story-chrome > * { position: relative; }
  .story-head { display: flex; gap: .45rem; align-items: center; padding: .5rem .6rem 0; font-size: .78rem; }
  .story-head .time { color: #fffc; }
  .story-close { margin-left: auto; }
  .story-bottom { display: flex; gap: .5rem; align-items: center; padding: .7rem .6rem; }
  .story-reply { flex: 1; border: 1px solid #fff9; border-radius: 999px; padding: .4rem .7rem; color: #fffc; }
  .progress { display: flex; gap: 4px; padding: .4rem .5rem .5rem; }
  .progress span { flex: 1; height: 4px; border-radius: 2px; background: #fff7; }
  .progress span.on { background: #fff; }
  .risk-zone { position: absolute; left: 0; right: 0; z-index: 2; pointer-events: none;
    background: #e74c3c33; border: 1px dashed #ff8a80; }
  .risk-zone.top { top: 0; }
  .risk-zone.bottom { bottom: 0; }
  .image-review-canvas { max-height: 76vh; overflow: auto; border-radius: 10px; background: #e9edf2; }
  .zoom-wrap { position: relative; margin: auto; }
  .zoom-wrap img { display: block; width: 100%; height: auto; }
  .review-marker { position: absolute; transform: translate(-50%, -50%); background: #fff; color: #111;
    border: 2px solid var(--accent); border-radius: 999px; padding: .1rem .4rem; font-size: .7rem; white-space: nowrap; }
  .review-marker.unconfirmed { border-color: var(--orange); border-style: dashed; }
  .zoom-controls { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-top: .6rem; }
  .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; width: 390px; max-width: 100%; }
  .grid-cell { position: relative; aspect-ratio: 1; background: #dfe3e9; }
  .grid-cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .grid-cell.empty { display: grid; place-items: center; }
  .cell-num { position: absolute; top: 3px; left: 5px; color: #fff; font-size: .7rem; text-shadow: 0 1px 2px #000; }

  /* archive: ideas first, coverage on demand */
  .archive-intro { padding: 1.2rem 1.4rem .2rem; }
  .ideas-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: .8rem; padding: .6rem 1.4rem 1.2rem; }
  .idea-card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: .8rem; }
  .idea-head { display: flex; gap: .5rem; align-items: baseline; justify-content: space-between; margin-bottom: .4rem; }
  .idea-card p { margin: .1rem 0 .5rem; font-size: .82rem; }
  .coverage-section { margin: 0 1.4rem 1.5rem; }
  .coverage-head { display: flex; gap: 1rem; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; margin-bottom: .6rem; }
  #coverage-table { table-layout: fixed; }
  #coverage-table th:nth-child(1) { width: 26%; }
  #coverage-table th:nth-child(5) { width: 26%; }

  /* visual series archive */
  .series-section { padding: .4rem 1.4rem 1.2rem; }
  .series-head { display: flex; gap: .8rem; align-items: baseline; }
  .series-filters { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; margin: .3rem 0 .7rem; }
  .series-filters label { margin: 0; }
  .series-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: .8rem; }
  .series-card { border: 1px solid var(--line); border-radius: 12px; background: var(--card); overflow: hidden; }
  .series-card.picked { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  .series-thumb { height: 132px; overflow: hidden; display: flex; align-items: center; justify-content: center; background: #e9e3da; }
  .series-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .series-thumb .contact-sheet { width: 100%; height: 100%; align-content: start; padding: 4px; gap: 3px; }
  .series-thumb .muted { text-align: center; padding: 0 .5rem; }
  .series-body { display: flex; flex-direction: column; gap: .25rem; padding: .6rem .7rem .7rem; }
  .series-body .badge { align-self: flex-start; white-space: normal; }
  .pick-bar { display: flex; gap: .8rem; align-items: center; flex-wrap: wrap; margin-top: .8rem;
    border: 1px solid var(--accent); background: var(--accent-soft); border-radius: 10px; padding: .6rem .8rem; }

  /* read-only release sheet */
  .sheet-backdrop { position: fixed; inset: 0; z-index: 50; background: #1c243099;
    display: grid; place-items: center; padding: 1rem; }
  .approval-sheet { width: min(980px, 96vw); max-height: 94vh; overflow: auto; background: var(--card);
    border-radius: 14px; padding: 1.1rem 1.3rem 1.3rem; box-shadow: 0 18px 50px #0005; }
  .sheet-top { display: flex; gap: 1rem; align-items: flex-start; justify-content: space-between; }
  .sheet-section { border-top: 1px solid var(--line); padding-top: .5rem; margin-top: .8rem; }
  .sheet-section h3 { font-size: 1.1rem; }
  .sheet-options, .sheet-option { margin: .3rem 0 .4rem; font-size: .82rem; }
  .sheet-options { padding-left: 1.1rem; }
  .sheet-stale { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; border: 1px solid var(--red);
    background: var(--red-soft); border-radius: 8px; padding: .5rem .7rem; margin: .5rem 0; }
  .sheet-stale .btn { margin-left: auto; }
  .banner { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; }
  .sheet-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: .5rem 1rem; margin: .6rem 0; }
  .sheet-grid div { border-bottom: 1px solid var(--line); padding: .3rem 0; font-size: .85rem; }
  .sheet-media { display: flex; gap: .5rem; flex-wrap: wrap; margin: .7rem 0; }
  .sheet-tile { width: 180px; border: 1px solid var(--line); border-radius: 8px; padding: 4px; }
  .sheet-tile.yellow { border-color: var(--yellow); background: var(--yellow-soft); }
  .sheet-tile img { width: 100%; height: 96px; object-fit: cover; display: block; border-radius: 5px; background: #dfe3e9; }
  .sheet-tile .muted { display: block; font-size: .72rem; }
  .sheet-alt { display: block; font-size: .72rem; line-height: 1.3; margin-top: .25rem; white-space: pre-wrap; overflow-wrap: anywhere; }
  .sheet-caption { white-space: pre-wrap; border: 1px solid var(--line); border-radius: 8px;
    padding: .6rem; background: var(--paper); line-height: 1.4; }
  .sheet-meta { margin-top: .6rem; border-top: 1px solid var(--line); padding-top: .4rem; }
  .sheet-note { border: 1px solid var(--accent); background: var(--accent-soft); border-radius: 8px;
    padding: .6rem .7rem; margin: .7rem 0; font-size: .85rem; white-space: normal;
    line-height: 1.4; overflow-wrap: anywhere; }
  .sheet-issues { border: 1px solid var(--yellow); background: var(--yellow-soft); border-radius: 8px;
    padding: .5rem .7rem; margin: .5rem 0; font-size: .84rem; }

  /* always-visible action bar */
  /* In flow at the document end; sticks to the viewport floor while scrolling. */
  .action-bar { position: sticky; bottom: 0; z-index: 30; width: 100%; background: var(--card);
    border-top: 1px solid var(--line); box-shadow: 0 -6px 20px #1c243012; padding: .6rem 1.4rem; }
  .action-content { display: flex; gap: .8rem; align-items: center; flex-wrap: wrap; }
  .action-label { font-weight: 600; font-size: .82rem; }
  .action-list { display: flex; gap: .45rem; align-items: center; flex-wrap: wrap; }
  .action { border: 1px solid var(--line); border-radius: 999px; padding: .35rem .8rem;
    background: var(--card); color: inherit; cursor: pointer; font: inherit; font-size: .82rem; }
  .action.yellow { border-color: var(--yellow); background: var(--yellow-soft); color: var(--yellow); }
  .action.red { border-color: var(--red); background: var(--red-soft); color: var(--red); }
  .action.orange { border-color: var(--orange); }
  .action.blue { border-color: var(--accent); color: var(--accent); }
  .action.green { border-color: var(--green); color: var(--green); }
  .action-note { font-size: .75rem; margin-left: auto; }
  .action-note.shown { color: var(--accent); }

  @media (max-width: 980px) {
    .editor-columns { grid-template-columns: 1fr; }
    .inspector { max-height: none; }
    .topbar { flex-wrap: wrap; }
    .action-note { margin-left: 0; }
  }
`;
