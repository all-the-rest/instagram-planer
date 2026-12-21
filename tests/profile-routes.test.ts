import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { resetBestTimesCache } from "../src/app/insights.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { FakeMetaGraph } from "./harness/meta-graph-mock.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const TOKEN = "profile-routes-session";
const AGENT = "profile-routes-agent";
const MEDIA_ID = "17900000000000001";

async function withServer(
  run: (ctx: { url: string; repo: Repository; config: ReturnType<typeof resolveConfig> }) => Promise<void>,
  options: { graph?: FakeMetaGraph; igUserId?: string } = {},
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-profile-routes-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const agentTokens = new Map<string, AgentToken>([[AGENT, { capabilities: ["archive:read"] }]]);
  const running = await startAppServer({
    config,
    repo,
    sessionToken: TOKEN,
    agentTokens,
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    ...(options.igUserId === undefined ? {} : { igUserId: options.igUserId }),
  });
  try {
    await run({ url: running.url, repo, config });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const human = (url: string, path: string): Promise<Response> =>
  fetch(url + path, { headers: { "x-session-token": TOKEN } });
const agent = (url: string, path: string): Promise<Response> =>
  fetch(url + path, { headers: { authorization: `Bearer ${AGENT}` } });

function archiveMedia(repo: Repository, id: string): void {
  repo.upsertAccount({ id: "acc", loginMethod: "instagram_login", externalAccountId: "ig-acc", username: "konto" });
  repo.upsertMedia({
    id, accountId: "acc", mediaType: "IMAGE", timestampUtc: "2026-01-01T00:00:00.000Z", origin: "own",
  });
}

test("thumbnail route: agent rejected, unknown id 404 before the graph, cached file served", async () => {
  const graph = new FakeMetaGraph();
  graph.onNode(`/${MEDIA_ID}`, { id: MEDIA_ID, media_url: "https://scontent.cdninstagram.com/v/x.jpg" });
  await withServer(async ({ url, repo, config }) => {
    assert.equal((await agent(url, `/api/v1/archive/media/${MEDIA_ID}/thumbnail`)).status, 403);
    assert.equal((await human(url, "/api/v1/archive/media/999/thumbnail")).status, 404);
    assert.equal(graph.calls.length, 0, "an unknown id never reaches the graph");

    archiveMedia(repo, MEDIA_ID);
    const bytes = jpegFixture({ width: 32, height: 32 });
    mkdirSync(join(config.dataDir, "media-cache"), { recursive: true });
    writeFileSync(join(config.dataDir, "media-cache", MEDIA_ID + ".bin"), bytes);
    const response = await human(url, `/api/v1/archive/media/${MEDIA_ID}/thumbnail`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(graph.calls.length, 0, "a cached file is served without any graph call");
  }, { graph });
});

test("a graph failure on a known media id degrades to a plain 404", async () => {
  const graph = new FakeMetaGraph();
  graph.failGet(`/${MEDIA_ID}`, new Error("permission denied for token secret"));
  await withServer(async ({ url, repo }) => {
    archiveMedia(repo, MEDIA_ID);
    const response = await human(url, `/api/v1/archive/media/${MEDIA_ID}/thumbnail`);
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.equal(text.includes("permission denied"), false);
    assert.equal(text.includes("secret"), false);
  }, { graph });
});

test("insights route: agent rejected, honest without graph, best hours with graph", async () => {
  resetBestTimesCache();
  try {
    await withServer(async ({ url }) => {
      assert.equal((await agent(url, "/api/v1/insights/best-times")).status, 403);
      const none = await (await human(url, "/api/v1/insights/best-times")).json();
      assert.deepEqual(none, {
        available: false, reason: "not_configured", source: null, hours: [], best: [], fetchedAt: null,
      });
    });

    resetBestTimesCache();
    const graph = new FakeMetaGraph();
    graph.onGet("/ig-routes/insights", () => ({
      data: [{ name: "online_followers", values: [{ value: { "18": 10, "9": 2 } }] }],
    }));
    await withServer(async ({ url }) => {
      const response = await human(url, "/api/v1/insights/best-times");
      assert.equal(response.status, 200);
      const body = (await response.json()) as { available: boolean; best: number[] };
      assert.equal(body.available, true);
      assert.deepEqual(body.best, [18]);
    }, { graph, igUserId: "ig-routes" });
  } finally {
    resetBestTimesCache();
  }
});
