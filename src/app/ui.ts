/**
 * Embedded HTML/CSS/JS. No build step, no development server, no copied
 * Instagram assets. The UI grows feature by feature; German labels, English
 * code.
 */
export function renderIndex(): string {
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Instagram-Planer</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; display: grid; grid-template-columns: minmax(0, 1fr) 420px; min-height: 100vh; }
  main { padding: 2rem; }
  aside { border-left: 1px solid #8884; padding: 2rem; }
  .phone { width: 320px; aspect-ratio: 9 / 16; border: 2px solid #8888; border-radius: 28px; display: grid; place-items: center; }
  .muted { opacity: 0.7; }
  h1 { font-size: 1.25rem; }
</style>
</head>
<body>
<main>
  <h1>Instagram-Planer</h1>
  <p class="muted">Lokale Vorschau – dieser Bereich wächst mit den Etappen.</p>
  <div class="phone"><span class="muted">Vorschau</span></div>
</main>
<aside>
  <h2>Status</h2>
  <p id="health" class="muted">Prüfe lokalen Dienst …</p>
  <h2>Befehle</h2>
  <p class="muted">Kommentare und Änderungen kommen über die lokale API.</p>
</aside>
<script>
  fetch("/api/health").then(r => r.json()).then(d => {
    document.getElementById("health").textContent = d.ok ? "Lokaler Dienst bereit" : "Unbekannter Status";
  }).catch(() => { document.getElementById("health").textContent = "Dienst nicht erreichbar"; });
</script>
</body>
</html>`;
}
