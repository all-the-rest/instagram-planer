/**
 * Styles for the profile preview (#102). Kept separate so ui-styles.ts stays
 * under the 600-line gate; appended after the base sheet in ui.ts.
 */
export const PROFILE_STYLES = `
  /* profile preview: 1:1 center-crop grid, story list, reschedule dialog */
  .profile-section { margin: 0 1.4rem 1.2rem; }
  .profile-head { display: flex; gap: .8rem; align-items: baseline; flex-wrap: wrap; margin-bottom: .4rem; }
  .profile-toolbar { display: flex; gap: .6rem; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .profile-chips { display: flex; gap: .35rem; flex-wrap: wrap; }
  .chip { border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: inherit;
    padding: .25rem .7rem; font: inherit; font-size: .8rem; cursor: pointer; }
  .chip.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .profile-grid-wrap { max-width: 560px; margin-top: .6rem; }
  .profile-grid { width: 100%; }
  .profile-tile { position: relative; aspect-ratio: 1; }
  .profile-tile .profile-cell { position: absolute; inset: 0; }
  .profile-tile .cell-op { z-index: 1; }
  .profile-cell { aspect-ratio: 1; overflow: hidden; border-radius: 4px; background: #e4e8ec; }
  .profile-cell.clickable { cursor: pointer; }
  .profile-cell:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .profile-cell.dragging { opacity: .45; }
  .profile-cell.drop-target { outline: 3px solid var(--accent); outline-offset: -3px; }
  .profile-thumb { position: absolute; inset: 0; display: block; }
  .profile-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .profile-placeholder { position: absolute; inset: 0; display: grid; place-items: center;
    color: var(--muted); font-size: .7rem; text-align: center; padding: .4rem; }
  .profile-badges { position: absolute; top: 4px; left: 4px; right: 4px; display: flex; flex-wrap: wrap; gap: 2px; }
  .profile-badge { background: #ffffffdd; border: 1px solid #0002; font-size: .62rem; white-space: normal; }
  .profile-badge.planned { border-color: var(--accent); color: var(--accent); }
  .profile-badge.published { border-color: var(--green); color: var(--green); }
  .profile-badge.warning { border-color: var(--yellow); color: var(--yellow); background: var(--yellow-soft); }
  .profile-badge.error { border-color: var(--red); color: var(--red); background: var(--red-soft); }
  .profile-badge.attention { border-color: var(--orange); color: var(--orange); }
  .profile-badge.live { border-color: var(--accent); color: #fff; background: var(--accent); }
  .profile-meta { position: absolute; left: 0; right: 0; bottom: 0; padding: 1.2rem .4rem .3rem;
    color: #fff; background: linear-gradient(#0000, #000b); font-size: .66rem; line-height: 1.2; }
  .profile-meta strong, .profile-meta span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cell-op { position: absolute; top: 4px; right: 4px; border: 1px solid var(--line); border-radius: 999px;
    background: #ffffffdd; color: var(--ink); width: 24px; height: 24px; cursor: pointer; font-size: .8rem; }
  .profile-empty { grid-column: 1 / -1; display: flex; flex-direction: column; gap: .2rem;
    padding: 1rem; border: 1px dashed var(--line); border-radius: 8px; text-align: center; }
  .profile-subhead { margin-top: 1rem; }
  .story-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .45rem; max-width: 560px; }
  .story-item { display: flex; gap: .6rem; align-items: center; }
  .story-ring { flex: none; width: 54px; height: 54px; padding: 3px; border: 0; border-radius: 50%;
    background: conic-gradient(#feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); cursor: pointer; }
  .story-ring-inner { position: relative; display: block; width: 100%; height: 100%; border-radius: 50%;
    overflow: hidden; border: 2px solid var(--card); background: #dfe3e9; }
  /* Story entries keep the ring look but show the true 9:16 format, height-capped. */
  .story-ring-9x16 { width: auto; height: 144px; aspect-ratio: 9 / 16; border-radius: 14px; }
  .story-ring-9x16 .story-ring-inner { border-radius: 11px; }
  .story-ring-9x16 .profile-thumb img { object-fit: cover; }
  .story-copy { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: .1rem;
    border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: inherit;
    padding: .35rem .6rem; cursor: pointer; font: inherit; text-align: left; }
  .profile-dialog { border: 1px solid var(--accent); background: var(--card); border-radius: 12px;
    padding: .8rem 1rem; margin-top: .8rem; max-width: 720px; box-shadow: 0 10px 30px #0002; }
  .profile-dialog-head { display: flex; align-items: center; justify-content: space-between; gap: .6rem; }
  .slot-days { border: 1px solid var(--line); border-radius: 8px; padding: .4rem .6rem; display: flex;
    gap: .5rem; flex-wrap: wrap; }
  .slot-preview { margin: .4rem 0; padding-left: 1.2rem; max-height: 180px; overflow: auto; font-size: .8rem; }
  .slot-preview li { margin: .1rem 0; }
  .slot-time { font-family: ui-monospace, monospace; }
  .profile-compose { border: 1px solid var(--line); border-radius: 10px; background: var(--card);
    padding: .6rem .8rem; margin: .6rem 0; max-width: 720px; }
  .profile-compose-head { display: flex; align-items: center; justify-content: space-between; gap: .6rem; }
  .profile-compose-media { border: 1px solid var(--line); border-radius: 8px; padding: .4rem .6rem;
    display: flex; gap: .4rem; flex-wrap: wrap; max-height: 220px; overflow: auto; }
  /* stage 2 (#110): timeline, filters, contact sheet, published strip, stepper */
  /* Scoped to the profile chips: the header account chip has its own initials. */
  .profile-chips .chip-initials { display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 50%;
    margin-right: .3rem; background: var(--muted); color: #fff; font-size: .6rem; font-weight: 700; vertical-align: middle; }
  .profile-status { margin: .2rem 0 0; min-height: 1em; }
  .profile-chip-avatar { width: 18px; height: 18px; border-radius: 50%; object-fit: cover;
    margin-right: .3rem; vertical-align: middle; }
  .profile-strip { margin-top: .8rem; }
  .profile-timeline { list-style: none; margin: 0; padding: .2rem 0 .4rem; display: flex; gap: .4rem; overflow-x: auto; }
  .timeline-day { flex: 0 0 96px; border: 1px solid var(--line); border-radius: 10px; background: var(--card);
    padding: .35rem; display: flex; flex-direction: column; gap: .3rem; min-height: 78px; }
  .timeline-day-head { font-size: .68rem; font-weight: 600; color: var(--muted); white-space: nowrap; }
  .timeline-item { display: flex; gap: .3rem; align-items: center; border: 0; background: none; color: inherit;
    padding: 0; cursor: pointer; font: inherit; text-align: left; border-radius: 6px; }
  .timeline-item:hover, .timeline-item:focus-visible { background: var(--accent-soft); }
  .timeline-thumb { position: relative; flex: none; width: 34px; height: 34px; border-radius: 6px;
    overflow: hidden; display: block; background: #e4e8ec; }
  .timeline-thumb .profile-thumb { position: absolute; inset: 0; }
  .timeline-thumb .profile-placeholder { font-size: .5rem; padding: 0; }
  .timeline-meta { display: flex; flex-direction: column; min-width: 0; font-size: .68rem; line-height: 1.2; }
  .timeline-meta strong { font-size: .72rem; }
  .timeline-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .profile-published { list-style: none; margin: 0; padding: 0; display: flex; gap: .45rem; overflow-x: auto; }
  .published-item { flex: 0 0 190px; display: flex; gap: .4rem; align-items: flex-start;
    border: 1px solid var(--line); border-radius: 10px; background: var(--card); padding: .35rem; }
  .published-meta { display: flex; flex-direction: column; gap: .1rem; min-width: 0; font-size: .72rem; }
  .published-meta strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .profile-sheet { position: absolute; left: 4px; bottom: 32px; display: flex; gap: 2px; z-index: 1; }
  .profile-sheet img { width: 18px; height: 18px; object-fit: cover; border-radius: 3px;
    border: 1px solid #fff; background: #e4e8ec; }
  .profile-sheet-more { font-size: .58rem; text-align: center; background: #ffffffdd; border-radius: 3px; }
  .profile-group-head { grid-column: 1 / -1; margin: .5rem 0 .1rem; }
  .profile-stepper { border: 1px solid var(--line); border-radius: 10px; background: var(--card);
    padding: .45rem .6rem; margin: .6rem 0; max-width: 720px; }
  .profile-stepper ol { list-style: none; margin: 0; padding: 0; display: flex; gap: .3rem; flex-wrap: wrap; }
  .stepper-step { display: flex; gap: .35rem; align-items: center; flex: 1 1 130px;
    border-radius: 8px; padding: .25rem .4rem; border: 1px solid transparent; }
  .stepper-step + .stepper-step { border-left: 1px dashed var(--line); }
  .stepper-step.done .stepper-symbol { background: var(--green); color: #fff; }
  .stepper-step.warn { border-color: var(--yellow); background: var(--yellow-soft); }
  .stepper-step.warn .stepper-symbol { background: var(--yellow); color: #fff; }
  .stepper-step.open .stepper-symbol { background: var(--paper); color: var(--muted); border: 1px solid var(--line); }
  .stepper-symbol { flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid;
    place-items: center; font-size: .68rem; font-weight: 700; }
  .stepper-text { display: flex; flex-direction: column; line-height: 1.15; min-width: 0; }
  .stepper-text strong { font-size: .72rem; }
  @media (max-width: 980px) {
    .profile-section { margin: 0 .8rem 1rem; }
    .profile-grid-wrap, .story-list { max-width: none; }
  }
`;
