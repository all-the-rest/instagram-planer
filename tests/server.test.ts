import { strict as assert } from "node:assert";
import { request } from "node:http";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import { renderIndex } from "../src/app/ui.ts";

function rawStatus(url: string, hostHeader: string): Promise<number> {
  const target = new URL(url);
  return new Promise((resolveStatus, rejectStatus) => {
    const req = request(
      { host: target.hostname, port: target.port, path: "/api/health", headers: { host: hostHeader } },
      (res) => {
        res.resume();
        res.on("end", () => resolveStatus(res.statusCode ?? 0));
      },
    );
    req.on("error", rejectStatus);
    req.end();
  });
}

test("health endpoint answers on loopback with host check", async () => {
  const running = await startAppServer({ config: resolveConfig({ dataDir: "/tmp/igplan-test" }) });
  try {
    const ok = await fetch(`${running.url}/api/health`);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { ok: boolean };
    assert.equal(body.ok, true);

    const index = await fetch(`${running.url}/`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /Instagram-Planer/);
    // The favicon is linked inline and the legacy probe is answered, so no
    // page load logs a 404 for it.
    assert.match(html, /<link rel="icon" href="data:image\/png;base64,/);
    const favicon = await fetch(`${running.url}/favicon.ico`);
    assert.equal(favicon.status, 204);

    const missing = await fetch(`${running.url}/api/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await running.close();
  }
});

test("the PWA shell serves a manifest and icon, and the page links the manifest", async () => {
  const running = await startAppServer({ config: resolveConfig({ dataDir: "/tmp/igplan-test" }) });
  try {
    const page = await fetch(`${running.url}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<link rel="manifest" href="\/manifest.webmanifest">/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png">/);

    const manifestResponse = await fetch(`${running.url}/manifest.webmanifest`);
    assert.equal(manifestResponse.status, 200);
    assert.equal(manifestResponse.headers.get("content-type"), "application/manifest+json; charset=utf-8");
    const manifest = (await manifestResponse.json()) as {
      name: string;
      display: string;
      start_url: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string }>;
    };
    assert.equal(manifest.name, "Instagram-Planer");
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.theme_color, "#0f5563");
    assert.equal(manifest.background_color, "#faf7f2");
    assert.ok(manifest.icons.some((icon) => icon.src === "/icon.svg"));

    const icon = await fetch(`${running.url}/icon.svg`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.match(await icon.text(), /<svg/u);

    // iOS needs a PNG touch icon; the manifest SVG is ignored there.
    const touchIcon = await fetch(`${running.url}/apple-touch-icon.png`);
    assert.equal(touchIcon.status, 200);
    assert.equal(touchIcon.headers.get("content-type"), "image/png");
    const png = new Uint8Array(await touchIcon.arrayBuffer());
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR width/height, so the asset really is the 180x180 it claims to be.
    const view = new DataView(png.buffer);
    assert.equal(view.getUint32(16), 180);
    assert.equal(view.getUint32(20), 180);
  } finally {
    await running.close();
  }
});

test("foreign Host header is rejected", async () => {
  const running = await startAppServer({ config: resolveConfig({ dataDir: "/tmp/igplan-test" }) });
  try {
    // fetch() forbids overriding Host, so use the raw HTTP client.
    assert.equal(await rawStatus(running.url, "evil.example.com"), 421);
    assert.equal(await rawStatus(running.url, `127.0.0.1:${new URL(running.url).port}`), 200);
  } finally {
    await running.close();
  }
});

test("the embedded ui script compiles", () => {
  const html = renderIndex({ csrfToken: "c" });
  const script = html.split("<script>")[1]?.split("</script>")[0];
  assert.ok(script !== undefined && script.length > 0, "inline script missing");
  // Compiles without executing: one syntax error breaks the whole UI, and no
  // browser runs in CI to notice it otherwise.
  assert.doesNotThrow(() => new Function(script));
});
