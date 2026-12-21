/** #66: database agent tokens through the real MCP endpoint and Agent API. */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { AgentTokenStore, hashAgentToken } from "../src/agent/tokens.ts";
import { McpGuard } from "../src/mcp/guard.ts";

const SESSION = "mcp-token-session";

interface World {
  url: string;
  /** IPv6 loopback URL of the same server; only set with `dualStack`. */
  urlV6: string | null;
  repo: Repository;
  store: AgentTokenStore;
  clock: { now: Date };
}

async function withWorld(
  run: (world: World) => Promise<void>,
  options: { guard?: McpGuard; now?: () => Date; dualStack?: boolean } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "igplan-mcp-tokens-"));
  const clock = { now: new Date("2026-06-01T00:00:00.000Z") };
  const now = options.now ?? (() => clock.now);
  const config = resolveConfig({ dataDir: dir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const store = new AgentTokenStore(db, now);
  const running = await startAppServer({
    config,
    repo,
    sessionToken: SESSION,
    agentTokenStore: store,
    ...(options.guard === undefined ? {} : { mcpGuard: options.guard }),
    // "::" accepts both families, so one server sees ::1 and 127.0.0.1 peers.
    ...(options.dualStack === true ? { host: "::" } : {}),
  });
  const address = running.server.address() as AddressInfo;
  const url = options.dualStack === true ? `http://127.0.0.1:${address.port}` : running.url;
  const urlV6 = options.dualStack === true ? `http://[::1]:${address.port}` : null;
  try {
    await run({ url, urlV6, repo, store, clock });
  } finally {
    await running.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function rpc(
  url: string,
  token: string | null,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: string }> {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

const ping = (id: number): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "ping" });

function toolNames(body: string): string[] {
  const result = parse(body)["result"] as { tools: { name: string }[] };
  return result.tools.map((tool) => tool.name);
}

test("stored token lifecycle: create works, revoke 401, rotate swaps, expiry 401", async () => {
  await withWorld(async ({ url, store, clock }) => {
    const first = store.create({ name: "first", capabilities: ["draft:read"] });
    const listed = await rpc(url, first.token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(listed.status, 200);
    assert.ok(toolNames(listed.body).includes("draft_list"));

    store.revoke(first.record.id);
    const revoked = await rpc(url, first.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.body.includes(first.token), false);

    const second = store.create({ name: "second", capabilities: ["draft:read"] });
    const rotated = store.rotate(second.record.id);
    assert.ok(rotated);
    assert.equal((await rpc(url, second.token, ping(3))).status, 401, "the old secret is invalid");
    assert.equal((await rpc(url, rotated.token, ping(4))).status, 200, "the new secret is valid");

    const expiring = store.create({ name: "expiring", capabilities: ["draft:read"], expiresInDays: 1 });
    assert.equal((await rpc(url, expiring.token, ping(5))).status, 200);
    clock.now = new Date("2026-06-03T00:00:00.000Z");
    assert.equal((await rpc(url, expiring.token, ping(6))).status, 401, "expired like unknown");
  });
});

test("a stored token authenticates the forwarded Agent API call end to end", async () => {
  await withWorld(async ({ url, repo, store }) => {
    repo.registerAsset({ id: "as_tokens", classification: "green", contentHash: "ht" });
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "DB-Token" });
    repo.addDraftImage(draft.id, "as_tokens", { altText: "Szene" });
    const { token } = store.create({ name: "api", capabilities: ["draft:read"] });

    const list = await rpc(url, token, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "draft_list", arguments: {} },
    });
    const result = parse(list.body)["result"] as { content: { text: string }[]; isError: boolean };
    assert.equal(result.isError, false);
    assert.equal((JSON.parse(result.content[0]?.text ?? "{}") as { drafts: unknown[] }).drafts.length, 1);

    const detail = await rpc(url, token, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "draft_get", arguments: { draftId: draft.id } },
    });
    assert.equal((parse(detail.body)["result"] as { isError: boolean }).isError, false);
  });
});

test("stored token capabilities filter tools/list and are enforced on tools/call", async () => {
  await withWorld(async ({ url, store }) => {
    const { token } = store.create({ name: "reader", capabilities: ["draft:read"] });
    const names = toolNames((await rpc(url, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body);
    assert.deepEqual(names.sort(), ["draft_changes", "draft_comments", "draft_get", "draft_list", "suggestion_list"]);
    assert.equal(names.includes("comment_create"), false);

    const denied = parse((await rpc(url, token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "comment_create", arguments: { draftId: "dr_x", body: "nope" } },
    })).body)["error"] as { code: number; message: string };
    assert.equal(denied.code, -32602);
    assert.match(denied.message, /not available/u);
  });
});

test("a browser cookie or UI session header never authenticates MCP", async () => {
  await withWorld(async ({ url }) => {
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(cookie, /^igplan_session=/u);

    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    const cookieOnly = await rpc(url, null, initialize, { cookie });
    assert.equal(cookieOnly.status, 401, "a cookie is not an MCP credential");

    const headerOnly = await rpc(url, null, initialize, { "x-session-token": SESSION });
    assert.equal(headerOnly.status, 401, "the UI session header is not an MCP credential either");

    const cookieWithBadBearer = await rpc(url, "agtok_not_real", initialize, { cookie });
    assert.equal(cookieWithBadBearer.status, 401, "a cookie does not rescue an invalid bearer");
  });
});

test("audit: exactly one argument-free row per tools/call", async () => {
  await withWorld(async ({ url, repo, store }) => {
    const { record, token } = store.create({ name: "audited", capabilities: ["draft:read"] });

    await rpc(url, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "draft_list", arguments: {} } });
    await rpc(url, token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "comment_create", arguments: { draftId: "dr_x", body: "AUDIT-SECRET-BODY" } },
    });
    await rpc(url, token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
    await rpc(url, token, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "draft_get", arguments: { draftId: "dr_AUDIT_SECRET_ARGUMENT" } },
    });

    const events = repo.listAuditEvents(100).filter((event) => event.action === "mcp.tools/call");
    assert.equal(events.length, 4, "one row per call, including denials and errors");

    const byTool = new Map(events.map((event) => [event.targetId, event]));
    const ok = byTool.get("draft_list");
    assert.ok(ok);
    assert.equal(ok.actorKind, "agent");
    assert.equal(ok.actorSubject, `agent:${record.id.slice(0, 12)}`);
    assert.equal(ok.outcome, "allowed");
    assert.deepEqual(ok.detail, { capability: "draft:read", result: "ok" });

    const denied = byTool.get("comment_create");
    assert.equal(denied?.outcome, "denied");
    assert.deepEqual(denied?.detail, { capability: "comment:write", result: "error" });

    const unknown = byTool.get("no_such_tool");
    assert.equal(unknown?.outcome, "denied");
    assert.equal(unknown?.detail["capability"], null);

    const failed = byTool.get("draft_get");
    assert.equal(failed?.outcome, "failed");
    assert.deepEqual(failed?.detail, { capability: "draft:read", result: "error" });

    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(token), false, "never the token");
    assert.equal(serialized.includes(hashAgentToken(token)), false, "never the hash");
    assert.equal(serialized.includes("AUDIT-SECRET-BODY"), false, "never the arguments");
    assert.equal(serialized.includes("dr_AUDIT_SECRET_ARGUMENT"), false, "never the arguments");
    for (const event of events) {
      assert.equal(Object.hasOwn(event.detail, "arguments"), false);
    }
  });
});

test("throttle: per-token fixed window answers 429 with Retry-After", async () => {
  const guard = new McpGuard({ tokenLimit: 2, tokenWindowMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { token } = store.create({ name: "limited", capabilities: ["draft:read"] });
    assert.equal((await rpc(url, token, ping(1))).status, 200);
    assert.equal((await rpc(url, token, ping(2))).status, 200);
    const limited = await rpc(url, token, ping(3));
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    assert.equal((parse(limited.body)["error"] as { code: string }).code, "rate_limited");
    assert.equal(limited.body.includes(token), false);
  }, { guard });
});

test("lockout: repeated invalid credentials block the source, valid token included", async () => {
  const guard = new McpGuard({ failureLimit: 3, blockMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { token } = store.create({ name: "blocked-source", capabilities: ["draft:read"] });
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.equal((await rpc(url, `agtok_wrong_${attempt}`, ping(attempt))).status, 401);
    }
    const blocked = await rpc(url, token, ping(99));
    assert.equal(blocked.status, 429, "the block is checked before the credential");
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  }, { guard });
});

test("lockout: a valid token between bad guesses does not reset the failure count", async () => {
  const guard = new McpGuard({ failureLimit: 3, blockMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { token } = store.create({ name: "interleaved", capabilities: ["draft:read"] });
    assert.equal((await rpc(url, "agtok_wrong_a", ping(1))).status, 401);
    assert.equal((await rpc(url, "agtok_wrong_b", ping(2))).status, 401);
    assert.equal((await rpc(url, token, ping(3))).status, 200, "the valid token still works below the limit");
    assert.equal((await rpc(url, "agtok_wrong_c", ping(4))).status, 401);
    const blocked = await rpc(url, token, ping(5));
    assert.equal(blocked.status, 429, "the third failure blocks even though a success happened in between");
  }, { guard });
});

test("lockout: ::1 and 127.0.0.1 share one bucket at the MCP endpoint", async () => {
  const guard = new McpGuard({ failureLimit: 2, blockMs: 60_000 });
  await withWorld(async ({ url, urlV6, store }) => {
    assert.ok(urlV6);
    const { token } = store.create({ name: "dual-stack", capabilities: ["draft:read"] });
    assert.equal((await rpc(urlV6, "agtok_wrong_v6", ping(1))).status, 401);
    assert.equal((await rpc(url, "agtok_wrong_v4", ping(2))).status, 401);
    const blocked = await rpc(url, token, ping(3));
    assert.equal(blocked.status, 429, "failures over both families block the shared loopback bucket");
  }, { guard, dualStack: true });
});

test("lockout: forwarded headers never select or reset the source bucket", async () => {
  const guard = new McpGuard({ failureLimit: 2, blockMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { token } = store.create({ name: "header-proof", capabilities: ["draft:read"] });
    assert.equal((await rpc(url, "agtok_wrong_a", ping(1), { "x-forwarded-for": "203.0.113.7" })).status, 401);
    assert.equal((await rpc(url, "agtok_wrong_b", ping(2), {
      forwarded: "for=203.0.113.8",
      "x-forwarded-for": "203.0.113.9",
    })).status, 401);
    const blocked = await rpc(url, token, ping(3), { "x-forwarded-for": "203.0.113.10" });
    assert.equal(blocked.status, 429, "headers neither split the bucket nor reset the failures");
  }, { guard });
});
