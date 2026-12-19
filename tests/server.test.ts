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
  const html = renderIndex({ sessionToken: "s" });
  const script = html.split("<script>")[1]?.split("</script>")[0];
  assert.ok(script !== undefined && script.length > 0, "inline script missing");
  // Compiles without executing: one syntax error breaks the whole UI, and no
  // browser runs in CI to notice it otherwise.
  assert.doesNotThrow(() => new Function(script));
});
