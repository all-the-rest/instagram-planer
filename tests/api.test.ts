import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import type { GraphClient } from "../src/archive/meta-graph.ts";
import { createMetaGraphMock } from "./harness/meta-graph-mock.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

const TOKEN = "test-session-token";

async function withServer(
  run: (ctx: {
    url: string;
    repo: Repository;
    config: ReturnType<typeof resolveConfig>;
  }) => Promise<void>,
  options: {
    agentTokens?: Map<string, AgentToken>;
    graph?: GraphClient;
    igUserId?: string;
    accountId?: string;
  } = {},
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-api-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const running = await startAppServer({
    config,
    repo,
    sessionToken: TOKEN,
    ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    ...(options.igUserId === undefined ? {} : { igUserId: options.igUserId }),
    ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
  });
  try {
    await run({ url: running.url, repo, config });
  } finally {
    await running.close();
    db.close();
  }
}

function client(url: string): (path: string, options?: RequestInit & { token?: string | null }) => Promise<Response> {
  return (path, options = {}) => {
    const { token = TOKEN, headers, ...rest } = options;
    return fetch(`${url}${path}`, {
      ...rest,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { "x-session-token": token }),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };
}

function agentClient(url: string, token: string): (path: string, options?: RequestInit) => Promise<Response> {
  return (path, options = {}) =>
    fetch(`${url}${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(options.headers as Record<string, string> | undefined),
      },
    });
}

function seededDraft(repo: Repository): { draftId: string; assetIds: string[] } {
  const assetIds = ["as_a", "as_b"];
  for (const id of assetIds) {
    repo.registerAsset({ id, classification: "green", contentHash: `hash-${id}` });
  }
  const draft = repo.createDraft({ format: "carousel", sourceKind: "folder", caption: "Start" });
  for (const id of assetIds) repo.addDraftImage(draft.id, id);
  return { draftId: draft.id, assetIds };
}

test("API requires the local session token", async () => {
  await withServer(async ({ url }) => {
    const call = client(url);
    const missing = await call("/api/v1/drafts", { token: null });
    assert.equal(missing.status, 401);
    const wrong = await call("/api/v1/drafts", { token: "nope" });
    assert.equal(wrong.status, 401);
    const ok = await call("/api/v1/drafts");
    assert.equal(ok.status, 200);
  });
});

test("mutations from a cross-origin request are rejected", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const call = client(url);
    const evil = await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"', origin: "https://evil.example" },
      body: JSON.stringify({ caption: "hijack" }),
    });
    assert.equal(evil.status, 403);
    const host = new URL(url).host;
    const sameOrigin = await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"', origin: `http://${host}` },
      body: JSON.stringify({ caption: "echt" }),
    });
    assert.equal(sameOrigin.status, 200);
  });
});

test("draft list/read/patch respects If-Match and exposes no private paths", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const call = client(url);

    const list = await call("/api/v1/drafts");
    const listed = (await list.json()) as { drafts: { id: string }[] };
    assert.equal(listed.drafts.length, 1);

    const read = await call(`/api/v1/drafts/${draftId}`);
    assert.equal(read.headers.get("etag"), '"1"');
    const body = (await read.json()) as Record<string, unknown>;
    assert.equal(body["caption"], "Start");
    assert.equal(JSON.stringify(body).includes("relative_path"), false);

    const noMatch = await call(`/api/v1/drafts/${draftId}`, { method: "PATCH", body: JSON.stringify({ caption: "x" }) });
    assert.equal(noMatch.status, 400);
    const stale = await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"99"' },
      body: JSON.stringify({ caption: "x" }),
    });
    assert.equal(stale.status, 409);
    const updated = await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ caption: "neu", scheduleLocal: "2026-07-01T18:30" }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.headers.get("etag"), '"2"');
    const updatedBody = (await updated.json()) as { scheduleUtc: string };
    assert.equal(updatedBody.scheduleUtc, "2026-07-01T16:30:00.000Z");
    const missing = await call("/api/v1/drafts/dr_missing");
    assert.equal(missing.status, 404);
  });
});

test("image reorder, alt text and removal keep identity", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId, assetIds } = seededDraft(repo);
    const call = client(url);

    const reorder = await call(`/api/v1/drafts/${draftId}/reorder`, {
      method: "POST",
      body: JSON.stringify({ orderedAssetIds: [assetIds[1], assetIds[0]] }),
    });
    assert.equal(reorder.status, 200);
    assert.deepEqual(repo.listDraftImages(draftId).map((image) => image.assetId), [assetIds[1], assetIds[0]]);

    const alt = await call(`/api/v1/drafts/${draftId}/images/${assetIds[0]}`, {
      method: "PATCH",
      body: JSON.stringify({ altText: "Torjubel" }),
    });
    assert.equal(alt.status, 200);

    const removed = await call(`/api/v1/drafts/${draftId}/images/${assetIds[1]}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual(repo.listDraftImages(draftId).map((image) => image.assetId), [assetIds[0]]);
    assert.equal(repo.listDraftImages(draftId)[0]?.altText, "Torjubel");
  });
});

test("comments and suggestions: idempotent delivery, stale suggestion discarded on accept", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const call = client(url);

    const commentBody = { body: "Bitte enger beschneiden", targetKind: "image", idempotencyKey: "k1", assetId: "as_a" };
    const first = await call(`/api/v1/drafts/${draftId}/comments`, { method: "POST", body: JSON.stringify(commentBody) });
    assert.equal(first.status, 201);
    const second = await call(`/api/v1/drafts/${draftId}/comments`, { method: "POST", body: JSON.stringify(commentBody) });
    assert.equal(second.status, 201);
    const comments = (await (await call(`/api/v1/drafts/${draftId}/comments`)).json()) as { comments: unknown[] };
    assert.equal(comments.comments.length, 1);

    const empty = await call(`/api/v1/drafts/${draftId}/comments`, { method: "POST", body: JSON.stringify({ body: "  " }) });
    assert.equal(empty.status, 400);
    const badJson = await call(`/api/v1/drafts/${draftId}/comments`, { method: "POST", body: "{" });
    assert.equal(badJson.status, 400);

    const suggestion = await call(`/api/v1/drafts/${draftId}/suggestions`, {
      method: "POST",
      body: JSON.stringify({ baseRevision: 1, changes: { caption: "Vorschlag" } }),
    });
    assert.equal(suggestion.status, 201);
    const suggestionId = ((await suggestion.json()) as { id: string }).id;

    await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ caption: "menschliche Korrektur" }),
    });
    const accept = await call(`/api/v1/suggestions/${suggestionId}/accept`, { method: "POST" });
    assert.equal(accept.status, 409);
    assert.equal(repo.getDraft(draftId).caption, "menschliche Korrektur");
  });
});

test("people: image tags need coordinates, at most three collaborators", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const call = client(url);

    const missingCoords = await call(`/api/v1/drafts/${draftId}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "team", role: "image_tag", assetId: "as_a" }),
    });
    assert.equal(missingCoords.status, 400);

    const outOfRange = await call(`/api/v1/drafts/${draftId}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "team", role: "image_tag", assetId: "as_a", x: 1.5, y: 0.5 }),
    });
    assert.equal(outOfRange.status, 400);

    const tag = await call(`/api/v1/drafts/${draftId}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "@team", role: "image_tag", assetId: "as_a", x: 0.25, y: 0.5 }),
    });
    assert.equal(tag.status, 201);
    const tagId = ((await tag.json()) as { id: string }).id;

    for (const handle of ["a", "b", "c"]) {
      const ok = await call(`/api/v1/drafts/${draftId}/people`, {
        method: "POST",
        body: JSON.stringify({ handle, role: "collaborator" }),
      });
      assert.equal(ok.status, 201);
    }
    const fourth = await call(`/api/v1/drafts/${draftId}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "d", role: "collaborator" }),
    });
    assert.equal(fourth.status, 403);

    const projection = (await (await call(`/api/v1/drafts/${draftId}`)).json()) as { people: { handle: string }[] };
    assert.ok(projection.people.some((person) => person.handle === "team"));

    const removed = await call(`/api/v1/people/${tagId}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
  });
});

test("preview serves only green/yellow derivatives and never red or unknown", async () => {
  await withServer(async ({ url, repo, config }) => {
    for (const [id, classification] of [["as_1a", "green"], ["as_2b", "yellow"], ["as_3c", "red"], ["as_4d", "unknown"]] as const) {
      repo.registerAsset({ id, classification, contentHash: id });
      const dir = join(config.mediaDir, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "preview.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
    const call = client(url);
    for (const id of ["as_1a", "as_2b"]) {
      const response = await call(`/api/v1/media/${id}/preview`);
      assert.equal(response.status, 200, id);
      assert.equal(response.headers.get("content-type"), "image/jpeg");
    }
    assert.equal((await call("/api/v1/media/as_3c/preview")).status, 403);
    assert.equal((await call("/api/v1/media/as_4d/preview")).status, 403);
    assert.equal((await call("/api/v1/media/as_ff/preview")).status, 404);
    assert.equal((await call("/api/v1/media/..%2F..%2Fetc/preview")).status, 404);
  });
});

test("archive endpoints answer coverage and ideas", async () => {
  await withServer(async ({ url, repo }) => {
    repo.upsertArticle({ id: "ar_1", title: "Spielbericht", slugs: ["s"], eventDate: "2025-11-20", publicationState: "published" });
    repo.upsertSyncState({ source: "instagram", lastSuccessAt: "2026-01-01T00:00:00Z", status: "idle" });
    const call = client(url);
    const coverage = await call("/api/v1/archive/coverage?definition=own_feed");
    assert.equal(coverage.status, 200);
    const coverageBody = (await coverage.json()) as { rows: { state: string }[]; summary: { articles: number } };
    assert.equal(coverageBody.summary.articles, 1);
    assert.equal(coverageBody.rows[0]?.state, "no_hit_in_checked_range");

    const ideas = await call("/api/v1/archive/ideas?max=2");
    assert.equal(ideas.status, 200);
    assert.ok(Array.isArray(((await ideas.json()) as { ideas: unknown[] }).ideas));
  });
});

test("index page embeds all assets: no external URLs, no templates left", async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") ?? "", /igplan_session=test-session-token; HttpOnly; SameSite=Strict/);
    const html = await response.text();
    assert.equal(/https?:\/\//.test(html), false, "no external resource URLs");
    assert.equal(html.includes("${"), false, "no unresolved template");
    assert.match(html, /Instagram-Planer/);
    assert.match(html, /Vorschau/);
    assert.match(html, /Risikobereiche/);
    assert.match(html, /<meta name="csrf-token" content="[^"]+">/);
  });
});

test("cookie session authenticates the browser preview path", async () => {
  await withServer(async ({ url, repo, config }) => {
    repo.registerAsset({ id: "as_c0ffee", classification: "green", contentHash: "hc" });
    const dir = join(config.mediaDir, "as_c0ffee");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "preview.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const { draftId } = seededDraft(repo);

    // A browser <img> sends only the cookie, never a JS-set session header.
    const preview = await fetch(`${url}/api/v1/media/as_c0ffee/preview`, {
      headers: { cookie: `igplan_session=${TOKEN}` },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/jpeg");

    // The page carries the per-session CSRF token; the cookie alone is not
    // enough for a mutation.
    const page = await fetch(`${url}/`, { headers: { cookie: `igplan_session=${TOKEN}` } });
    const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(await page.text())?.[1];
    assert.ok(csrf);
    const withoutCsrf = await fetch(`${url}/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { cookie: `igplan_session=${TOKEN}`, "content-type": "application/json", "if-match": '"1"' },
      body: JSON.stringify({ caption: "Ohne CSRF" }),
    });
    assert.equal(withoutCsrf.status, 403);

    const patched = await fetch(`${url}/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: {
        cookie: `igplan_session=${TOKEN}`,
        "x-csrf-token": csrf,
        "content-type": "application/json",
        "if-match": '"1"',
      },
      body: JSON.stringify({ caption: "Per Cookie" }),
    });
    assert.equal(patched.status, 200);
    assert.equal(repo.getDraft(draftId).caption, "Per Cookie");
  });
});

test("yellow assets block people and handles post-wide", async () => {
  await withServer(async ({ url, repo }) => {
    repo.registerAsset({ id: "as_yellow", classification: "yellow", contentHash: "hy" });
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Start" });
    repo.addDraftImage(draft.id, "as_yellow");
    const call = client(url);

    const person = await call(`/api/v1/drafts/${draft.id}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "@team", role: "collaborator" }),
    });
    assert.equal(person.status, 403);

    const caption = await call(`/api/v1/drafts/${draft.id}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ caption: "Danke @team" }),
    });
    assert.equal(caption.status, 403);
    assert.equal(repo.getDraft(draft.id).caption, "Start");

    const projection = (await (await call(`/api/v1/drafts/${draft.id}`)).json()) as {
      policy: { canAddPeople: boolean; yellowAssetIds: string[] };
    };
    assert.deepEqual(projection.policy.yellowAssetIds, ["as_yellow"]);
    assert.equal(projection.policy.canAddPeople, false);
  });
});

test("malformed cookie header never crashes", async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/v1/drafts`, {
      headers: { cookie: "igplan_session=%E0%A4%A" },
    });
    assert.notEqual(response.status, 500);
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "unauthorized");
  });
});

test("invalid inputs are rejected with 400, not 500", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const call = client(url);

    const format = await call(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ format: "nope" }),
    });
    assert.equal(format.status, 400);

    const comment = await call(`/api/v1/drafts/${draftId}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "hi", targetKind: "nope" }),
    });
    assert.equal(comment.status, 400);

    const person = await call(`/api/v1/drafts/${draftId}/people`, {
      method: "POST",
      body: JSON.stringify({ handle: "team", role: "nope" }),
    });
    assert.equal(person.status, 400);

    const suggestion = await call(`/api/v1/drafts/${draftId}/suggestions`, {
      method: "POST",
      body: JSON.stringify({ baseRevision: 1, changes: ["nope"] }),
    });
    assert.equal(suggestion.status, 400);
  });
});

test("draft projection never leaks an absolute sourceRef", async () => {
  await withServer(async ({ url, repo }) => {
    const draft = repo.createDraft({
      format: "feed", sourceKind: "folder", sourceRef: "/private/abs/path", caption: "Start",
    });
    const call = client(url);
    const response = await call(`/api/v1/drafts/${draft.id}`);
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.equal(raw.includes("/private/"), false);
    assert.equal((JSON.parse(raw) as { sourceRef: string | null }).sourceRef, null);
  });
});

test("agent capability tokens separate read/propose from human-only actions", async () => {
  const agentTokens = new Map([
    ["agent-token", {
      capabilities: ["draft:read", "comment:write", "suggest:write", "archive:read", "archive:propose"],
    }],
  ]);
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    repo.db
      .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
      .run();
    repo.upsertMedia({
      id: "ig_media_1", accountId: "acc", mediaType: "IMAGE",
      timestampUtc: "2026-01-01T00:00:00Z", origin: "own",
    });
    repo.upsertArticle({
      id: "ar_1", title: "Spielbericht", slugs: ["s"],
      eventDate: "2025-11-20", publicationState: "published",
    });
    const agentCall = agentClient(url, "agent-token");

    assert.equal((await agentCall(`/api/v1/drafts/${draftId}`)).status, 200);
    assert.equal((await agentCall(`/api/v1/drafts/${draftId}/comments`, {
      method: "POST", body: JSON.stringify({ body: "Agent-Notiz" }),
    })).status, 201);
    assert.equal((await agentCall(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ caption: "hijack" }),
    })).status, 403);
    assert.equal((await agentCall(`/api/v1/drafts/${draftId}/people`, {
      method: "POST", body: JSON.stringify({ handle: "team", role: "collaborator" }),
    })).status, 403);

    const linkBody = {
      kind: "article_post", articleId: "ar_1", mediaId: "ig_media_1",
      evidence: "text", evidenceLevel: 3,
    };
    assert.equal((await agentCall("/api/v1/archive/links", {
      method: "POST", body: JSON.stringify({ ...linkBody, status: "confirmed" }),
    })).status, 403);
    assert.equal((await agentCall("/api/v1/archive/links", {
      method: "POST", body: JSON.stringify({ ...linkBody, status: "proposed" }),
    })).status, 200);

    const unknown = await fetch(`${url}/api/v1/drafts`, {
      headers: { authorization: "Bearer unknown-token" },
    });
    assert.equal(unknown.status, 401);
  }, { agentTokens });
});

test("accepting a partially invalid suggestion changes nothing", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId, assetIds } = seededDraft(repo);
    const call = client(url);
    const created = await call(`/api/v1/drafts/${draftId}/suggestions`, {
      method: "POST",
      body: JSON.stringify({ baseRevision: 1, changes: { caption: "PARTIAL", order: ["as_nope"] } }),
    });
    assert.equal(created.status, 201);
    const suggestionId = ((await created.json()) as { id: string }).id;

    const accepted = await call(`/api/v1/suggestions/${suggestionId}/accept`, { method: "POST" });
    assert.equal(accepted.status, 400);
    assert.equal(repo.getDraft(draftId).caption, "Start");
    assert.equal(repo.getSuggestion(suggestionId).status, "proposed");
    assert.deepEqual(repo.listDraftImages(draftId).map((image) => image.assetId), assetIds);
  });
});

function yellowDraft(repo: Repository): string {
  repo.registerAsset({ id: "as_yellow1", classification: "yellow", contentHash: "hy1" });
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Start" });
  repo.addDraftImage(draft.id, "as_yellow1");
  return draft.id;
}

test("yellow handle detection is conservative and covers suggestion accept", async () => {
  const agentTokens = new Map([["agent-token", { capabilities: ["suggest:write"] }]]);
  await withServer(async ({ url, repo }) => {
    const draftId = yellowDraft(repo);
    const call = client(url);

    // Caption PATCH: no leading-space requirement, single-char handles count.
    for (const caption of ["Danke@team", "Hallo @a", "mail@example.test"]) {
      const response = await call(`/api/v1/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "if-match": '"1"' },
        body: JSON.stringify({ caption }),
      });
      assert.equal(response.status, 403, caption);
    }
    assert.equal(repo.getDraft(draftId).caption, "Start");

    // Agent proposes a handle caption; the human accept is blocked and the
    // suggestion stays proposed (nothing consumed, draft unchanged).
    const proposed = await agentClient(url, "agent-token")(`/api/v1/drafts/${draftId}/suggestions`, {
      method: "POST",
      body: JSON.stringify({ baseRevision: 1, changes: { caption: "Danke @team" } }),
    });
    assert.equal(proposed.status, 201);
    const suggestionId = ((await proposed.json()) as { id: string }).id;
    const accepted = await call(`/api/v1/suggestions/${suggestionId}/accept`, { method: "POST" });
    assert.equal(accepted.status, 403);
    assert.equal(repo.getDraft(draftId).caption, "Start");
    assert.equal(repo.getSuggestion(suggestionId).status, "proposed");

    // Alt text through a suggestion is guarded in pre-validation too.
    const altProposal = await agentClient(url, "agent-token")(`/api/v1/drafts/${draftId}/suggestions`, {
      method: "POST",
      body: JSON.stringify({ baseRevision: 1, changes: { altTexts: { as_yellow1: "Bild @team" } } }),
    });
    assert.equal(altProposal.status, 201);
    const altId = ((await altProposal.json()) as { id: string }).id;
    assert.equal((await call(`/api/v1/suggestions/${altId}/accept`, { method: "POST" })).status, 403);
    assert.equal(repo.listDraftImages(draftId)[0]?.altText, "");
    assert.equal(repo.getSuggestion(altId).status, "proposed");
  }, { agentTokens });
});

test("yellow alt text PATCH blocks handles and allows neutral text", async () => {
  await withServer(async ({ url, repo }) => {
    const draftId = yellowDraft(repo);
    const call = client(url);
    const path = `/api/v1/drafts/${draftId}/images/as_yellow1`;

    const blocked = await call(path, { method: "PATCH", body: JSON.stringify({ altText: "Bild von @team" }) });
    assert.equal(blocked.status, 403);
    const neutral = await call(path, { method: "PATCH", body: JSON.stringify({ altText: "Torjubel" }) });
    assert.equal(neutral.status, 200);
    assert.equal(repo.listDraftImages(draftId)[0]?.altText, "Torjubel");

    const badCrop = await call(path, { method: "PATCH", body: JSON.stringify({ cropJson: "{" }) });
    assert.equal(badCrop.status, 400);
    const arrayCrop = await call(path, { method: "PATCH", body: JSON.stringify({ cropJson: "[]" }) });
    assert.equal(arrayCrop.status, 400);
    const goodCrop = await call(path, { method: "PATCH", body: JSON.stringify({ cropJson: '{"x":0}' }) });
    assert.equal(goodCrop.status, 200);
  });
});

test("agent archive sync requires first_external_transfer consent before any graph call", async () => {
  const agentTokens = new Map([["sync-agent", { capabilities: ["archive:sync"] }]]);
  const graph = createMetaGraphMock();
  await withServer(async ({ url, repo }) => {
    const agent = agentClient(url, "sync-agent");
    const body = JSON.stringify({ mode: "full" });
    const refused = await agent("/api/v1/archive/sync", { method: "POST", body });
    assert.equal(refused.status, 403);
    const error = (await refused.json()) as { error: { message: string } };
    assert.match(error.error.message, /first_external_transfer/u);
    assert.equal(graph.calls.length, 0);

    repo.setSetting("consent.first_external_transfer", true);
    const allowed = await agent("/api/v1/archive/sync", { method: "POST", body });
    assert.equal(allowed.status, 200);
    assert.ok(graph.calls.length > 0);
  }, { agentTokens, graph, igUserId: "ig-1", accountId: "acc" });
});

test("ambiguous local schedule time is rejected instead of picking a candidate", async () => {
  await withServer(async ({ url, repo }) => {
    const { draftId } = seededDraft(repo);
    const response = await client(url)(`/api/v1/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "if-match": '"1"' },
      body: JSON.stringify({ scheduleLocal: "2026-10-25T02:30" }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { message: string; details: { candidates: string[] } } };
    assert.match(body.error.message, /ambiguous/i);
    assert.equal(body.error.details.candidates.length, 2);
    assert.equal(repo.getDraft(draftId).scheduleLocal, null);
  });
});

test("account avatar route exposes only the public url, caches it and degrades on failure", async () => {
  const calls: { path: string; params: Record<string, string> }[] = [];
  const graph: GraphClient = {
    async get() { throw new Error("unexpected list read"); },
    async getNode(path, params = {}) {
      calls.push({ path, params });
      return { profile_picture_url: "https://cdn.example/ig/pic.jpg", username: "studio" };
    },
    async post() { throw new Error("unexpected post"); },
  };
  await withServer(async ({ url, repo }) => {
    repo.upsertAccount({ id: "acc", loginMethod: "instagram_login", externalAccountId: "ig-avatar-ok", username: "studio" });
    const response = await client(url)("/api/v1/accounts/acc/avatar");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { avatarUrl: "https://cdn.example/ig/pic.jpg" });
    assert.equal(calls[0]?.path, "/ig-avatar-ok");
    assert.equal(calls[0]?.params.fields, "profile_picture_url,picture,username");
    // The second read comes from the cache, not the graph.
    await client(url)("/api/v1/accounts/acc/avatar");
    assert.equal(calls.length, 1);
  }, { graph, igUserId: "ig-avatar-ok", accountId: "acc" });

  const failing: GraphClient = {
    async get() { throw new Error("unexpected list read"); },
    async getNode() { throw new Error("token expired"); },
    async post() { throw new Error("unexpected post"); },
  };
  await withServer(async ({ url, repo }) => {
    repo.upsertAccount({ id: "acc", loginMethod: "instagram_login", externalAccountId: "ig-avatar-fail", username: "studio" });
    const response = await client(url)("/api/v1/accounts/acc/avatar");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { avatarUrl: null });
    // An unknown account is a 404, never another account's picture.
    const unknown = await client(url)("/api/v1/accounts/nope/avatar");
    assert.equal(unknown.status, 404);
  }, { graph: failing, igUserId: "ig-avatar-fail", accountId: "acc" });
});
