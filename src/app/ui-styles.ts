/**
 * Embedded stylesheet for the local UI. German labels, neutral shapes, no
 * copied Instagram assets. Kept apart from ui.ts so the view stays readable.
 */
export const STYLES = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; --border: #8884; --muted: #6b7280; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; }
  header { padding: .75rem 1.25rem; border-bottom: 1px solid var(--border); display: flex; gap: 1rem; align-items: center; }
  header h1 { font-size: 1.1rem; margin: 0; }
  nav button { background: none; border: 1px solid var(--border); border-radius: 999px; padding: .3rem .8rem; cursor: pointer; color: inherit; }
  button:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible { outline: 2px solid #4b7bec; outline-offset: 2px; }
  nav button.active { background: #4b7bec; border-color: #4b7bec; color: #fff; }
  main { flex: 1; display: grid; grid-template-columns: minmax(0,1fr) 400px; }
  #workspace { padding: 1.25rem; overflow: auto; }
  aside { border-left: 1px solid var(--border); padding: 1.25rem; overflow: auto; }
  .muted { color: var(--muted); }
  .draft-list button, .idea-card { display: block; width: 100%; text-align: left; margin-bottom: .5rem; padding: .6rem .75rem; border: 1px solid var(--border); border-radius: 10px; background: none; color: inherit; cursor: pointer; }
  .draft-list button:hover { background: #4b7bec11; border-color: #4b7bec66; }
  .draft-list button strong { color: inherit; }
  .draft-list button .muted { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .phone { width: 340px; border: 1px solid var(--border); border-radius: 24px; background: #fff; color: #111; overflow: hidden; box-shadow: 0 12px 32px #0002; }
  .phone.feed { width: 360px; }
  .phone.story { width: 340px; border: 0; border-radius: 24px; background: #000; color: #fff; box-shadow: 0 12px 32px #0004; }
  .ig-head { display: flex; align-items: center; gap: .55rem; padding: .65rem .75rem .5rem; }
  .avatar { width: 32px; height: 32px; border-radius: 50%; background: linear-gradient(45deg,#777,#333); flex: none; }
  .avatar.ring { padding: 2px; background: conic-gradient(from 210deg, #feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); }
  .avatar.ring > span { display: block; width: 100%; height: 100%; border-radius: 50%; background: linear-gradient(45deg,#cfcfcf,#8f8f8f); border: 2px solid #fff; }
  .ig-name { font-size: .78rem; line-height: 1.3; }
  .ig-name strong { font-size: .85rem; }
  .ig-more { margin-left: auto; font-size: 1.15rem; line-height: 1; letter-spacing: .08rem; }
  .media-stage { position: relative; background: #fafafa; overflow: hidden; user-select: none; }
  .media-stage img { display: block; width: 100%; height: auto; max-height: 480px; object-fit: cover; }
  .media-empty { height: 430px; display: grid; place-items: center; background: #fafafa; }
  .story-frame { position: relative; height: 600px; border-radius: 24px; overflow: hidden; background: #000; color: #fff; }
  .story-frame > img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .story-chrome { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: space-between; pointer-events: none; }
  .story-chrome::before { content: ""; position: absolute; inset: 0; background: linear-gradient(#000a 0%, #0005 14%, #0000 24%, #0000 68%, #000a 100%); }
  .story-chrome > * { position: relative; }
  .story-head { display: flex; align-items: center; gap: .5rem; padding: .55rem .65rem 0; font-size: .8rem; text-shadow: 0 1px 3px #0009; }
  .story-head .avatar { width: 30px; height: 30px; }
  .story-head .time { color: #fffc; }
  .story-close { margin-left: auto; font-size: 1.2rem; }
  .story-bottom { display: flex; align-items: center; gap: .6rem; padding: .75rem .65rem; }
  .story-reply { flex: 1; border: 1px solid #fff9; border-radius: 999px; padding: .45rem .8rem; font-size: .8rem; color: #fffc; }
  .dots { position: absolute; left: 0; right: 0; bottom: 8px; display: flex; gap: 5px; justify-content: center; pointer-events: none; }
  .dots span { width: 6px; height: 6px; border-radius: 50%; background: #fff9; box-shadow: 0 0 2px #0008; }
  .dots span.on { background: #fff; }
  .progress { display: flex; gap: 4px; padding: .4rem .5rem .5rem; }
  .progress span { flex: 1; height: 4px; background: #fff7; border-radius: 2px; box-shadow: 0 0 3px #0009; }
  .progress span.on { background: #fff; }
  .risk-zone { position: absolute; left: 0; right: 0; background: #e74c3c1f; border: 1px dashed #e74c3c; pointer-events: none; z-index: 2; }
  .risk-zone.top { top: 0; }
  .risk-zone.bottom { bottom: 0; }
  .ig-actions { display: flex; align-items: center; gap: .9rem; padding: .55rem .75rem .3rem; }
  .ig-actions svg { display: block; }
  .ig-actions .save { margin-left: auto; }
  .ig-likes { padding: 0 .75rem; font-size: .85rem; }
  .ig-caption { padding: .15rem .75rem; font-size: .85rem; line-height: 1.35; white-space: pre-wrap; }
  .ig-caption strong { margin-right: .3rem; }
  .ig-caption button { border: none; background: none; color: var(--muted); cursor: pointer; padding: 0; font: inherit; }
  .ig-time { padding: .25rem .75rem .75rem; font-size: .7rem; }
  .image-strip { display: flex; gap: .5rem; flex-wrap: wrap; margin: .75rem 0; }
  .thumb { width: 100px; border: 1px solid var(--border); border-radius: 8px; padding: 4px; }
  .thumb img { width: 100%; height: 60px; object-fit: cover; display: block; border-radius: 4px; background: #000; }
  .thumb .ops { display: flex; justify-content: space-between; margin-top: 3px; }
  .thumb button { border: none; background: none; cursor: pointer; color: inherit; min-width: 22px; min-height: 22px; padding: 0 3px; }
  .thumb button.remove { color: #b91c1c; }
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
  th, td { text-align: left; padding: .35rem; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
  #coverage-table { table-layout: fixed; }
  .account-row { padding: .35rem 0; border-bottom: 1px solid var(--border); font-size: .85rem; }
  #coverage-table th:nth-child(1) { width: 26%; }
  #coverage-table th:nth-child(5) { width: 26%; }
  .hidden { display: none !important; }
`;
