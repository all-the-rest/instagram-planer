import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import type { AccessOptions } from "../src/app/access.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

const SESSION = "mcp-session-token";
const READ_TOKEN = "mcp-read-token";
const WRITE_TOKEN = "mcp-write-token";
const TOKENS: Map<string, AgentToken> = new Map([
  [READ_TOKEN, { capabilities: ["draft:read"] }],
  [WRITE_TOKEN, { capabilities: ["draft:read", "comment:write", "suggest:write"] }],
]);

interface World {
  url: string;
  port: number;
  repo: Repository;
}

async function withWorld(run: (world: World) => Promise<void>, access?: AccessOptions): Promise<void> {
  const config = resolveConfig({ dataDir: `/tmp/igplan-mcp-${process.pid}-${Math.random().toString(16).slice(2)}`, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const running = await startAppServer({
    config, repo, sessionToken: SESSION, agentTokens: TOKENS,
    ...(access === undefined ? {} : { access }),
  });
  try {
    await run({ url: running.url, port: Number(new URL(running.url).port), repo });
  } finally {
    await running.close();
    db.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
}

async function rpc(
  url: string,
  token: string | null,
  payload: unknown,
  options: { headers?: Record<string, string>; raw?: string } = {},
): Promise<{ status: number; headers: Headers; body: string }> {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(options.headers ?? {}),
    },
    body: options.raw ?? JSON.stringify(payload),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

function seededDraft(repo: Repository): string {
  repo.registerAsset({ id: "as_mcp", classification: "green", contentHash: "hm" });
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "MCP" });
  repo.addDraftImage(draft.id, "as_mcp", { altText: "Szene" });
  return draft.id;
}

test("initialize and tools/list expose only the allowed Agent API surface per capability", async () => {
  await withWorld(async ({ url }) => {
    const init = await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(init.status, 200);
    const initResult = parse(init.body)["result"] as Record<string, unknown>;
    assert.equal(initResult["protocolVersion"], "2025-06-18");
    assert.ok(initResult["capabilities"]);

    const readList = parse((await rpc(url, READ_TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list" })).body);
    const readTools = ((readList["result"] as { tools: { name: string }[] }).tools).map((tool) => tool.name).sort();
    assert.deepEqual(readTools, ["draft_changes", "draft_comments", "draft_get", "draft_list", "suggestion_list"]);

    const writeList = parse((await rpc(url, WRITE_TOKEN, { jsonrpc: "2.0", id: 3, method: "tools/list" })).body);
    const writeTools = ((writeList["result"] as { tools: { name: string }[] }).tools).map((tool) => tool.name);
    assert.ok(writeTools.includes("comment_create"));
    assert.ok(writeTools.includes("suggestion_create"));

    for (const name of writeTools) {
      assert.doesNotMatch(name, /approve|publish|schedul|setting|source|confirm|reject/u);
    }
  });
});

test("tools forward to the Agent API: reads, idempotent comments and revision-checked suggestions", async () => {
  await withWorld(async ({ url, repo }) => {
    const draftId = seededDraft(repo);

    const listed = parse((await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "draft_list", arguments: {} },
    })).body);
    const listResult = listed["result"] as { content: { text: string }[]; isError: boolean };
    assert.equal(listResult.isError, false);
    assert.equal((JSON.parse(listResult.content[0]?.text ?? "{}") as { drafts: unknown[] }).drafts.length, 1);

    const detail = parse((await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "draft_get", arguments: { draftId } },
    })).body);
    const detailResult = detail["result"] as { content: { text: string }[]; isError: boolean };
    assert.equal(detailResult.isError, false);
    assert.equal((JSON.parse(detailResult.content[0]?.text ?? "{}") as { images: unknown[] }).images.length, 1);

    const commentPayload = {
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: {
        name: "comment_create",
        arguments: { draftId, body: "Bitte prüfen", idempotencyKey: "mcp-comment-1" },
      },
    };
    const first = parse((await rpc(url, WRITE_TOKEN, commentPayload)).body)["result"] as { isError: boolean };
    const second = parse((await rpc(url, WRITE_TOKEN, commentPayload)).body)["result"] as { isError: boolean };
    assert.equal(first.isError, false);
    assert.equal(second.isError, false);
    assert.equal(repo.listComments(draftId).length, 1, "the idempotency key is honoured");

    const stale = parse((await rpc(url, WRITE_TOKEN, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "suggestion_create", arguments: { draftId, baseRevision: 999, changes: { caption: "neu" } } },
    })).body)["result"] as { isError: boolean; content: { text: string }[] };
    assert.equal(stale.isError, true);
    assert.match(stale.content[0]?.text ?? "", /stale|conflict/u);
  });
});

test("capability enforcement per tool and no approval/publish tool", async () => {
  await withWorld(async ({ url, repo }) => {
    const draftId = seededDraft(repo);
    const comment = parse((await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 20, method: "tools/call",
      params: { name: "comment_create", arguments: { draftId, body: "darf nicht" } },
    })).body)["error"] as { code: number; message: string };
    assert.equal(comment.code, -32602);
    assert.match(comment.message, /not available/u);
    assert.equal(comment.message.includes("comment:write"), false, "the capability name stays server-side");
    assert.equal(repo.listComments(draftId).length, 0);

    const suggest = parse((await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 21, method: "tools/call",
      params: { name: "suggestion_create", arguments: { draftId, baseRevision: 1, changes: { caption: "x" } } },
    })).body)["error"] as { code: number };
    assert.equal(suggest.code, -32602);

    for (const name of ["approve_draft", "publish_draft", "schedule_draft", "update_settings", "expand_source"]) {
      const refused = parse((await rpc(url, WRITE_TOKEN, {
        jsonrpc: "2.0", id: 22, method: "tools/call", params: { name, arguments: {} },
      })).body)["error"] as { code: number; message: string };
      assert.equal(refused.code, -32602, name);
      assert.match(refused.message, /unknown tool/u);
    }
  });
});

test("MCP transport: auth, origin, content type, notifications, SSE and protocol errors", async () => {
  await withWorld(async ({ url }) => {
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    const anonymous = await rpc(url, null, initialize);
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get("www-authenticate") ?? "", /Bearer/u);
    assert.equal((await rpc(url, "unknown-token", initialize)).status, 401);

    const evilOrigin = await rpc(url, READ_TOKEN, initialize, { headers: { origin: "https://evil.example" } });
    assert.equal(evilOrigin.status, 403);

    const wrongType = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${READ_TOKEN}`, "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(wrongType.status, 415);

    const notification = await rpc(url, READ_TOKEN, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notification.status, 202);
    assert.equal(notification.body, "");

    // A request-shaped message without an id is a notification too.
    const idless = await rpc(url, READ_TOKEN, { jsonrpc: "2.0", method: "ping" });
    assert.equal(idless.status, 202);
    assert.equal(idless.body, "");

    const invalidArgs = parse((await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "draft_get", arguments: {} },
    })).body);
    assert.equal((invalidArgs["error"] as { code: number }).code, -32602, "invalid arguments are a protocol error");

    const substringType = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${READ_TOKEN}`, "content-type": "text/application/json" },
      body: "{}",
    });
    assert.equal(substringType.status, 415, "the content type is matched exactly");

    const huge = await rpc(url, READ_TOKEN, null, { raw: "x".repeat(1_000_001) });
    assert.equal(huge.status, 413, "an oversized body gets a 413, not a reset");

    const badJson = await rpc(url, READ_TOKEN, null, { raw: "{nope" });
    assert.equal((parse(badJson.body)["error"] as { code: number }).code, -32700);

    const unknown = parse((await rpc(url, READ_TOKEN, { jsonrpc: "2.0", id: 2, method: "resources/list" })).body);
    assert.equal((unknown["error"] as { code: number }).code, -32601);

    const sse = await rpc(url, READ_TOKEN, { jsonrpc: "2.0", id: 3, method: "ping" }, {
      headers: { accept: "text/event-stream" },
    });
    assert.equal(sse.status, 200);
    assert.match(sse.body, /^event: message\ndata: /u);

    const get = await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${READ_TOKEN}` } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");

    // No capability token ever appears in a response body.
    const responses = [anonymous.body, evilOrigin.body, notification.body, badJson.body, unknown.body ? JSON.stringify(unknown) : "", sse.body];
    for (const body of responses) {
      assert.equal(body.includes(READ_TOKEN), false);
      assert.equal(body.includes(WRITE_TOKEN), false);
    }
  });
});

test("MCP through the trusted proxy: origin checked, tool calls still work", async () => {
  await withWorld(async ({ url, repo }) => {
    const draftId = seededDraft(repo);
    const base = {
      "x-forwarded-host": "planer.example",
      "x-forwarded-proto": "https",
      "x-authentik-username": "alice",
      origin: "https://planer.example",
    };
    const ok = await rpc(url, READ_TOKEN, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "draft_get", arguments: { draftId } },
    }, { headers: base });
    assert.equal(ok.status, 200);
    assert.equal((parse(ok.body)["result"] as { isError: boolean }).isError, false);

    const badOrigin = await rpc(url, READ_TOKEN, { jsonrpc: "2.0", id: 2, method: "ping" }, {
      headers: { ...base, origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);
  }, { publicHosts: ["planer.example"], trustProxy: true });
});
