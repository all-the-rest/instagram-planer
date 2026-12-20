import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

/**
 * Acceptance A isolation (#6): runs the real loopback API as the agent would
 * (bearer capability token) against synthetic fixtures and proves that known
 * private data, paths and other clients' surfaces stay out of reach.
 */

const TOKEN = "isolation-session-token";
const BROAD: Map<string, AgentToken> = new Map([["agent-broad", {
  capabilities: ["draft:read", "draft:propose", "comment:write", "suggest:write", "archive:read", "archive:propose", "archive:sync"],
}]]);

interface World {
  url: string;
  repo: Repository;
  config: AppConfig;
}

async function withWorld(
  run: (world: World) => Promise<void>,
  agentTokens: Map<string, AgentToken> = BROAD,
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-a-iso-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const running = await startAppServer({ config, repo, sessionToken: TOKEN, agentTokens });
  try {
    await run({ url: running.url, repo, config });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function agent(url: string): (path: string, options?: RequestInit) => Promise<Response> {
  return (path, options = {}) => fetch(`${url}${path}`, {
    ...options,
    headers: { authorization: "Bearer agent-broad", "content-type": "application/json", ...(options.headers ?? {}) },
  });
}

function human(url: string): (path: string, options?: RequestInit) => Promise<Response> {
  return (path, options = {}) => fetch(`${url}${path}`, {
    ...options,
    headers: { "x-session-token": TOKEN, "content-type": "application/json", ...(options.headers ?? {}) },
  });
}

test("A: agent reads expose opaque ids only, never private origin data", async () => {
  await withWorld(async ({ url, repo }) => {
    const assetId = repo.registerAsset({
      id: "as_iso00001",
      classification: "green",
      contentHash: "hash-iso",
      originalName: "Privates_Shooting_Meier.jpg",
      relativePath: "/origin/Kundin_Meier/IMG_0042.jpg",
    });
    const draft = repo.createDraft({
      format: "feed", sourceKind: "article",
      sourceRef: "/origin/Kundin_Meier/artikel.html", caption: "Abend", accountId: null,
    });
    repo.addDraftImage(draft.id, assetId, { altText: "Szene" });

    const call = agent(url);
    const detail = await call(`/api/v1/drafts/${draft.id}`);
    assert.equal(detail.status, 200);
    const detailText = await detail.text();
    for (const secret of ["Meier", "Privates_Shooting", "/origin/", "IMG_0042"]) {
      assert.equal(detailText.includes(secret), false, `private value leaked: ${secret}`);
    }
    assert.ok(detailText.includes(assetId), "the opaque asset id must remain");

    const list = await call("/api/v1/drafts");
    assert.equal(list.status, 200);
    const listText = await list.text();
    assert.equal(listText.includes("Meier"), false);
    assert.equal(listText.includes("/origin/"), false);
  });
});

test("A: an agent token cannot reach human-only routes, even with all capabilities", async () => {
  await withWorld(async ({ url }) => {
    const call = agent(url);
    const attempts: [string, RequestInit?][] = [
      ["/api/v1/drafts", { method: "POST", body: JSON.stringify({ format: "feed", assetIds: ["as_x"] }) }],
      ["/api/v1/drafts/dr_x", { method: "PATCH", headers: { "if-match": '"1"' }, body: JSON.stringify({ caption: "x" }) }],
      ["/api/v1/operator"],
      ["/api/v1/accounts/acc/avatar"],
      ["/api/v1/media/as_x/preview"],
    ];
    for (const [path, options] of attempts) {
      const response = await call(path, options);
      assert.equal(response.status, 403, `${options?.method ?? "GET"} ${path} must be refused for an agent`);
      const body = (await response.json()) as { error?: { code?: string; message?: string } };
      // A policy refusal, not a missing capability: the route itself is
      // human-only, so even an all-capable token is turned away.
      assert.equal(body.error?.code, "policy", `${path} must be a policy refusal`);
      assert.match(body.error?.message ?? "", /agent may not perform this action/u);
    }
  });
});

test("A: preview serving stays confined to registered green/yellow assets", async () => {
  await withWorld(async ({ url, repo, config }) => {
    const call = human(url);
    // An unregistered id, even with a real derivative file on disk, is not
    // served: the trusted register decides, not the filesystem.
    mkdirSync(join(config.mediaDir, "as_0bad"), { recursive: true });
    writeFileSync(join(config.mediaDir, "as_0bad", "preview.jpg"), Buffer.from("leftover"));
    assert.equal((await call("/api/v1/media/as_0bad/preview")).status, 404);

    repo.registerAsset({ id: "as_red", classification: "red", contentHash: "h-red" });
    assert.equal((await call("/api/v1/media/as_red/preview")).status, 403);

    repo.registerAsset({ id: "as_green", classification: "green", contentHash: "h-green" });
    assert.equal((await call("/api/v1/media/as_green/preview")).status, 404, "no derivative means no bytes");

    // A path-looking id never escapes the asset-id segment.
    const traversal = await call(`/api/v1/media/${encodeURIComponent("../etc/passwd")}/preview`);
    assert.equal(traversal.status, 404);
  });
});
