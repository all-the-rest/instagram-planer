import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { resolveConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

const TOKEN = "create-session-token";

interface World {
  url: string;
  repo: Repository;
  call: (path: string, options?: RequestInit & { token?: string | null }) => Promise<Response>;
}

async function withWorld(run: (world: World) => Promise<void>, agentTokens?: Map<string, AgentToken>): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-create-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  repo.upsertAccount({ id: "acc", loginMethod: "instagram_login", externalAccountId: "ext", username: "tester" });
  const running = await startAppServer({
    config, repo, sessionToken: TOKEN,
    ...(agentTokens === undefined ? {} : { agentTokens }),
  });
  const call = (path: string, options: RequestInit & { token?: string | null } = {}) => {
    const { token = TOKEN, headers, ...rest } = options;
    return fetch(`${running.url}${path}`, {
      ...rest,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { "x-session-token": token }),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };
  try {
    await run({ url: running.url, repo, call });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function asset(repo: Repository, id: string, classification: "green" | "yellow" | "red" | "unknown"): void {
  repo.registerAsset({ id, classification, classificationVersion: "v1", contentHash: `hash-${id}` });
}

const green = { format: "feed", assetIds: ["as_green"] };

test("POST /api/v1/drafts is human-only session auth", async () => {
  const agents = new Map<string, AgentToken>([
    ["full-agent", { capabilities: ["draft:read", "draft:propose", "comment:write", "suggest:write", "archive:read", "archive:propose", "archive:sync"] }],
  ]);
  await withWorld(async ({ repo, call, url }) => {
    asset(repo, "as_green", "green");
    assert.equal((await call("/api/v1/drafts", { method: "POST", token: null, body: JSON.stringify(green) })).status, 401);
    assert.equal((await call("/api/v1/drafts", { method: "POST", token: "wrong", body: JSON.stringify(green) })).status, 401);
    const created = await call("/api/v1/drafts", { method: "POST", body: JSON.stringify(green) });
    assert.equal(created.status, 201);
    assert.equal(repo.listDrafts().length, 1);

    const agent = await fetch(`${url}/api/v1/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer full-agent" },
      body: JSON.stringify(green),
    });
    assert.equal(agent.status, 403, "even all agent capabilities cannot create a draft");
    assert.equal(repo.listDrafts().length, 1, "rejected agent call wrote nothing");

    const cross = await call("/api/v1/drafts", {
      method: "POST", headers: { origin: "https://evil.example" }, body: JSON.stringify(green),
    });
    assert.equal(cross.status, 403);
  }, agents);
});

test("POST /api/v1/drafts validates format, assets, account, caption and series", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_green", "green");
    repo.upsertArticle({ id: "art_1", title: "Serie", publicationState: "published" });
    const bad = [
      [{ ...green, format: "nope" }, 400],
      [{ format: "feed", assetIds: [] }, 400],
      [{ format: "feed", assetIds: "as_green" }, 400],
      [{ format: "feed", assetIds: [42] }, 400],
      [{ format: "feed", assetIds: ["as_green", "as_green"] }, 400],
      [{ ...green, caption: 7 }, 400],
      [{ ...green, accountId: 7 }, 400],
      [{ ...green, accountId: "missing" }, 404],
      [{ ...green, sourceRef: "art_missing" }, 404],
      [{ format: "feed", assetIds: ["as_missing"] }, 404],
    ] as const;
    for (const [body, status] of bad) {
      const response = await call("/api/v1/drafts", { method: "POST", body: JSON.stringify(body) });
      assert.equal(response.status, status, JSON.stringify(body));
      const json = await response.json() as { error: { code: string } };
      assert.ok(["validation", "not_found"].includes(json.error.code));
    }
    assert.equal(repo.listDrafts().length, 0, "validation never leaves a partial draft");
  });
});

test("POST /api/v1/drafts creates a revision-0 draft with ordered images", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_one", "green");
    asset(repo, "as_two", "green");
    repo.upsertArticle({ id: "art_1", title: "Wintermarkt", publicationState: "published" });
    const response = await call("/api/v1/drafts", {
      method: "POST",
      body: JSON.stringify({
        format: "carousel", accountId: "acc", caption: "Zwei Bilder", assetIds: ["as_two", "as_one"],
        sourceRef: "art_1",
      }),
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("etag"), '"0"');
    const draft = await response.json() as {
      id: string; revision: number; format: string; accountId: string; caption: string;
      sourceKind: string; sourceRef: string; images: { assetId: string; position: number }[];
      policy: { warnings: string[]; canAddPeople: boolean };
    };
    assert.equal(draft.revision, 0);
    assert.equal(draft.format, "carousel");
    assert.equal(draft.accountId, "acc");
    assert.equal(draft.caption, "Zwei Bilder");
    assert.equal(draft.sourceKind, "article");
    assert.equal(draft.sourceRef, "art_1");
    assert.deepEqual(draft.images.map((image) => image.assetId), ["as_two", "as_one"]);
    assert.deepEqual(draft.images.map((image) => image.position), [0, 1]);
    assert.equal(draft.policy.canAddPeople, true);
    assert.equal(draft.policy.warnings.length, 0);

    const stored = repo.getDraft(draft.id);
    assert.equal(stored.revision, 0);
    assert.equal(stored.sourceRef, "art_1");
    const changes = repo.listChanges(draft.id, 0);
    assert.equal(changes.events[0]?.kind, "draft.created");
    assert.equal(changes.events[0]?.revision, 0);
    const listed = await (await call("/api/v1/drafts")).json() as { drafts: { id: string }[] };
    assert.ok(listed.drafts.some((entry) => entry.id === draft.id));
    const read = await call(`/api/v1/drafts/${draft.id}`);
    assert.equal(read.headers.get("etag"), '"0"');
  });
});

test("POST /api/v1/drafts without account or series stays local", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_one", "green");
    const response = await call("/api/v1/drafts", {
      method: "POST", body: JSON.stringify({ format: "story", assetIds: ["as_one"] }),
    });
    assert.equal(response.status, 201);
    const draft = await response.json() as { id: string; accountId: string | null; sourceKind: string; sourceRef: string | null; caption: string };
    assert.equal(draft.accountId, null);
    assert.equal(draft.sourceKind, "manual");
    assert.equal(draft.sourceRef, null);
    assert.equal(draft.caption, "");
    assert.equal(repo.getDraft(draft.id).accountId, null);
  });
});

test("red and unknown assets are blocked; green stays usable", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_red", "red");
    asset(repo, "as_unknown", "unknown");
    asset(repo, "as_green", "green");
    for (const id of ["as_red", "as_unknown"]) {
      const response = await call("/api/v1/drafts", {
        method: "POST", body: JSON.stringify({ format: "feed", assetIds: [id] }),
      });
      assert.equal(response.status, 403, id);
      const json = await response.json() as { error: { code: string; details: { assetIds: string[] } } };
      assert.equal(json.error.code, "policy");
      assert.deepEqual(json.error.details.assetIds, [id]);
    }
    assert.equal(repo.listDrafts().length, 0, "blocked assets create no draft");
    const mixed = await call("/api/v1/drafts", {
      method: "POST", body: JSON.stringify({ format: "feed", assetIds: ["as_green", "as_red"] }),
    });
    assert.equal(mixed.status, 403);
    assert.equal(repo.listDrafts().length, 0);
  });
});

test("yellow assets may start a draft but the post-wide handle rule holds", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_yellow", "yellow");
    asset(repo, "as_green", "green");
    const handle = await call("/api/v1/drafts", {
      method: "POST",
      body: JSON.stringify({ format: "feed", assetIds: ["as_yellow"], caption: "Danke @team" }),
    });
    assert.equal(handle.status, 403);
    assert.equal((await handle.json() as { error: { code: string } }).error.code, "policy");
    assert.equal(repo.listDrafts().length, 0);

    const mixed = await call("/api/v1/drafts", {
      method: "POST",
      body: JSON.stringify({ format: "carousel", assetIds: ["as_green", "as_yellow"], caption: "Ohne Namen" }),
    });
    assert.equal(mixed.status, 201);
    const draft = await mixed.json() as {
      id: string; policy: { yellowAssetIds: string[]; canAddPeople: boolean; warnings: string[] };
    };
    assert.deepEqual(draft.policy.yellowAssetIds, ["as_yellow"]);
    assert.equal(draft.policy.canAddPeople, false);
    assert.ok(draft.policy.warnings.some((warning) => warning.includes("yellow")));
    assert.equal(repo.listPersonTags(draft.id).length, 0);
  });
});

test("green captions may contain handles and the preview gate still blocks red", async () => {
  await withWorld(async ({ repo, call }) => {
    asset(repo, "as_green", "green");
    asset(repo, "as_red", "red");
    const created = await call("/api/v1/drafts", {
      method: "POST", body: JSON.stringify({ format: "feed", assetIds: ["as_green"], caption: "Hallo @team" }),
    });
    assert.equal(created.status, 201);
    const blocked = await call("/api/v1/media/as_red/preview");
    assert.equal(blocked.status, 403);
    const allowed = await call("/api/v1/media/as_green/preview");
    assert.equal(allowed.status, 404, "no derivative is fine; the policy gate allowed the request");
  });
});
