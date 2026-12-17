/** Acceptance D: tunnel lifecycle and the public image surface (loopback only). */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runDueJobs } from "../src/scheduler/run-due.ts";
import { newOpaqueImageId, startImageServer } from "../src/transport/image-server.ts";
import { activeImageSessionCount, startImageJobSession } from "../src/transport/image-session.ts";
import { approvedFixture } from "./harness/fixtures.ts";
import { createMetaGraphMock } from "./harness/meta-graph-mock.ts";
import { createTunnelMock, ImageFetchClient } from "./harness/tunnel-mock.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const image = jpegFixture({ label: "acceptance-d" });

async function statusOrRefused(url: string): Promise<number | null> {
  try {
    return (await fetch(url, { redirect: "error" })).status;
  } catch {
    return null;
  }
}

test("D: no public route or tunnel connect exists before a scheduled job is due", async () => {
  const fixture = approvedFixture({ scheduleLocal: "2099-01-01T12:00" });
  const sdk = createTunnelMock();
  const before = activeImageSessionCount();
  try {
    const result = await runDueJobs({
      repo: fixture.repo,
      config: fixture.config,
      now: () => new Date("2026-01-10T10:00:00Z"),
      graph: createMetaGraphMock(),
      tunnelProvider: sdk.provider(),
      igUserId: "ig-1",
    });
    assert.deepEqual(result.ran, []);
    assert.equal(sdk.connectCalls.length, 0);
    assert.equal(activeImageSessionCount(), before);
  } finally {
    fixture.close();
  }
});

test("D: repeated HEAD/GET and five parallel reads of each carousel id return exact bytes", async () => {
  const ids = Array.from({ length: 5 }, () => newOpaqueImageId());
  const images = ids.map((_, index) => jpegFixture({ width: 1080, height: 1350, label: `page-${index}` }));
  const running = await startImageServer(new Map(ids.map((id, index) => [id, images[index] as Buffer])));
  const client = new ImageFetchClient(running.url);
  try {
    for (const [index, id] of ids.entries()) {
      for (let repeat = 0; repeat < 3; repeat++) {
        const get = await client.fetchImage(id);
        assert.equal(get.status, 200);
        assert.deepEqual(get.bytes, images[index]);
        const head = await client.headImage(id);
        assert.equal(head.status, 200);
        assert.equal(head.bytes.length, 0);
      }
    }
    const batches = await client.parallelImages(ids, 5);
    assert.equal(batches.length, 5);
    for (const [index, batch] of batches.entries()) {
      assert.equal(batch.length, 5);
      for (const response of batch) {
        assert.equal(response.status, 200);
        assert.deepEqual(response.bytes, images[index]);
      }
    }
    assert.equal(running.stats().requestsServed, 55);
    assert.equal(
      running.stats().bytesServed,
      8 * images.reduce((total, bytes) => total + bytes.length, 0),
    );
  } finally {
    await running.close();
  }
});

test("D: root, old, other-id, preflight, API and writes through the public base stay neutral", async () => {
  const sdk = createTunnelMock();
  const session = await startImageJobSession({
    images: [image], provider: sdk.provider(), inProcess: true,
  });
  try {
    await session.preflight();
    const client = new ImageFetchClient(new URL(session.publicUrls[0] as string).origin);
    const paths = [
      "/",
      `/m/${newOpaqueImageId()}.jpg`,
      `/m/${session.preflightId}.jpg`,
      "/api/v1/drafts",
    ];
    for (const path of paths) {
      const response = await client.get(path);
      assert.equal(response.status, 404, path);
      assert.equal(response.text, "Not Found", path);
      assert.equal(response.headers.get("location"), null, path);
    }
    const imagePath = new URL(session.publicUrls[0] as string).pathname;
    assert.equal((await client.get(imagePath, { method: "POST", body: "x" })).status, 404);
    assert.equal((await client.get(imagePath, { method: "PUT" })).status, 404);
    assert.equal(sdk.connectCalls.length, 1);
  } finally {
    await session.stop();
  }
});

test("D: success, abort, deadline and restart each invalidate the old image ids", async () => {
  const sdk = createTunnelMock();
  const before = activeImageSessionCount();
  const first = await startImageJobSession({ images: [image], provider: sdk.provider(), inProcess: true });
  const firstUrl = first.publicUrls[0] as string;
  const oldId = /\/m\/([0-9a-f]{64})\.jpg/u.exec(firstUrl)?.[1] ?? "";
  assert.ok(oldId.length > 0);
  assert.equal((await fetch(firstUrl, { redirect: "error" })).status, 200);
  await first.stop();
  await assert.rejects(() => fetch(firstUrl, { redirect: "error" }));

  // A deadline (the scheduler "sleep" case) expires ids even without a stop.
  const expiring = await startImageJobSession({
    images: [image], provider: sdk.provider(), inProcess: true, ttlMs: 25,
  });
  await new Promise((resolveWait) => setTimeout(resolveWait, 80));
  const expiredStatus = await statusOrRefused(expiring.publicUrls[0] as string);
  assert.ok(expiredStatus === null || expiredStatus === 404);
  await expiring.stop();

  // Restart: a brand-new session gets a new route and new ids; the old id is
  // never restored, not even when the same bytes are served again.
  const second = await startImageJobSession({ images: [image], provider: sdk.provider(), inProcess: true });
  try {
    assert.notEqual(second.routeName, first.routeName);
    const secondBase = new URL(second.publicUrls[0] as string).origin;
    assert.equal((await fetch(`${secondBase}/m/${oldId}.jpg`, { redirect: "error" })).status, 404);
    assert.equal((await fetch(second.publicUrls[0] as string, { redirect: "error" })).status, 200);
  } finally {
    await second.stop();
  }
  assert.equal(activeImageSessionCount(), before);
});
