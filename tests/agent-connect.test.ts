/** #120: copyable MCP capability URLs (`igplan agent connect`) end to end. */

import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { startAppServer } from "../src/app/server.ts";
import {
  CONNECT_PRESETS,
  copyToClipboard,
  parseCapabilitySelection,
  parseConnectPreset,
  resolveConnectBaseUrl,
} from "../src/agent/connect-cli.ts";
import {
  AgentUrlLinkStore,
  agentUrlKeyPath,
  deriveAgentUrlSecret,
  normalizeMcpBaseUrl,
  readAgentUrlKey,
} from "../src/agent/url-links.ts";
import { AgentTokenStore, hashAgentToken } from "../src/agent/tokens.ts";
import { McpGuard } from "../src/mcp/guard.ts";
import { resolveConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { AppError } from "../src/core/errors.ts";

const run = promisify(execFile);
const UNAUTHORIZED = JSON.stringify({ error: { code: "unauthorized", message: "agent capability token required" } });

function baseEnv(env: Record<string, string> = {}): Record<string, string> {
  const next: Record<string, string | undefined> = { ...process.env };
  delete next["IGPLAN_PUBLIC_HOSTS"];
  delete next["IGPLAN_PORT"];
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...next, ...env })) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env: baseEnv(env) });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

async function startServe(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: baseEnv(env),
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  let url: string;
  try {
    url = await new Promise<string>((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not print its URL: ${stderr}`)), 10_000);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = /Local review: (http:\/\/\S+)/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[1] as string);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early (${code}): ${stderr}`));
      });
    });
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  const stop = async (): Promise<void> => {
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) { resolveExit(); return; }
      const timer = setTimeout(resolveExit, 5_000);
      child.once("exit", () => { clearTimeout(timer); resolveExit(); });
    });
  };
  return { url, stop };
}

interface World {
  url: string;
  db: ReturnType<typeof openDatabase>;
  store: AgentUrlLinkStore;
  bearer: AgentTokenStore;
  repo: Repository;
  clock: { now: Date };
}

async function withWorld(
  body: (world: World) => Promise<void>,
  options: { guard?: McpGuard } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "igplan-agent-connect-"));
  const clock = { now: new Date("2026-06-01T00:00:00.000Z") };
  const now = () => clock.now;
  const config = resolveConfig({ dataDir: dir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const store = new AgentUrlLinkStore(db, dir, now);
  const bearer = new AgentTokenStore(db, now);
  const running = await startAppServer({
    config,
    repo,
    sessionToken: "connect-session",
    agentTokenStore: bearer,
    ...(options.guard === undefined ? {} : { mcpGuard: options.guard }),
  });
  try {
    await body({ url: running.url, db, store, bearer, repo, clock });
  } finally {
    await running.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function rpc(
  url: string,
  payload: unknown,
  options: { access?: string | null; bearer?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  const query = options.access ? `?access=${encodeURIComponent(options.access)}` : "";
  const response = await fetch(`${url}/mcp${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(options.bearer === undefined || options.bearer === null ? {} : { authorization: `Bearer ${options.bearer}` }),
      ...options.headers,
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.text() };
}

const initialize = (id = 1): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "initialize", params: {} });
const toolsList = (id = 2): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "tools/list" });
const toolCall = (id: number, name: string, args: Record<string, unknown> = {}): Record<string, unknown> => ({
  jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
});

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

test("capability URL authenticates MCP initialize, tools/list and tools/call with its capabilities", async () => {
  await withWorld(async ({ url, store, repo }) => {
    repo.registerAsset({ id: "as_url", classification: "green", contentHash: "hu" });
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "URL" });
    repo.addDraftImage(draft.id, "as_url", { altText: "Szene" });
    const { record, secret } = store.createUrlLink({ name: "opencode", capabilities: ["draft:read", "comment:write"] });
    assert.match(secret, /^agurl_[A-Za-z0-9_-]{43}$/u);
    assert.equal(store.listUrlLinks().length, 1);

    const init = await rpc(url, initialize(), { access: secret });
    assert.equal(init.status, 200);
    assert.equal((parse(init.body)["result"] as { serverInfo: { name: string } }).serverInfo.name, "instagram-planer");

    const listed = await rpc(url, toolsList(), { access: secret });
    const names = ((parse(listed.body)["result"] as { tools: { name: string }[] }).tools).map((tool) => tool.name);
    assert.ok(names.includes("draft_list") && names.includes("comment_create"));
    assert.equal(names.includes("suggestion_create"), false, "denied capability is hidden from tools/list");

    const created = await rpc(url, toolCall(3, "comment_create", { draftId: draft.id, body: "Hallo" }), { access: secret });
    const result = parse(created.body)["result"] as { isError: boolean; content: { text: string }[] };
    assert.equal(result.isError, false);
    assert.equal(repo.listComments(draft.id).length, 1);

    const denied = await rpc(url, toolCall(4, "suggestion_create", { draftId: draft.id, changes: {} }), { access: secret });
    const error = parse(denied.body)["error"] as { code: number; message: string };
    assert.equal(error.code, -32602);
    assert.match(error.message, /not available/u);

    const events = repo.listAuditEvents(50).filter((event) => event.action === "mcp.tools/call");
    assert.equal(events.length, 2);
    assert.equal(events[0]?.actorSubject, `agent:${record.id.slice(0, 12)}`);
    const serialized = JSON.stringify(events) + created.body + denied.body;
    assert.equal(serialized.includes(secret), false, "the URL secret never reaches audit or responses");
    assert.equal(serialized.includes(hashAgentToken(secret)), false, "nor its hash");
  });
});

test("missing, wrong, expired and revoked access all answer the same constant 401", async () => {
  await withWorld(async ({ url, store, clock }) => {
    const expiring = store.createUrlLink({ name: "short", capabilities: ["draft:read"], expiresInDays: 1 });
    const revocable = store.createUrlLink({ name: "revoked", capabilities: ["draft:read"] });
    for (const access of [null, "", "agurl_wrong", expiring.secret.slice(0, -1) + "x"]) {
      const response = await rpc(url, initialize(), { access });
      assert.equal(response.status, 401);
      assert.equal(response.body, UNAUTHORIZED);
      if (access) assert.equal(response.body.includes(access), false);
    }
    assert.equal((await rpc(url, initialize(), { access: expiring.secret })).status, 200);
    clock.now = new Date("2026-06-02T00:00:00.000Z");
    const expired = await rpc(url, initialize(), { access: expiring.secret });
    assert.equal(expired.status, 401);
    assert.equal(expired.body, UNAUTHORIZED);

    clock.now = new Date("2026-06-01T00:00:00.000Z");
    assert.equal((await rpc(url, initialize(), { access: revocable.secret })).status, 200);
    assert.equal(store.revokeUrlLink(revocable.record.id), true);
    assert.equal(store.revokeUrlLink(revocable.record.id), true, "revocation is idempotent");
    const revoked = await rpc(url, initialize(), { access: revocable.secret });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.body, UNAUTHORIZED);
  });
});

test("Authorization: Bearer takes precedence over ?access; no fallback", async () => {
  await withWorld(async ({ url, store, bearer }) => {
    const { secret } = store.createUrlLink({ name: "url", capabilities: ["draft:read"] });
    const { token } = bearer.create({ name: "header", capabilities: ["draft:read"] });

    const validBearerWrongAccess = await rpc(url, initialize(), { access: "agurl_wrong", bearer: token });
    assert.equal(validBearerWrongAccess.status, 200);
    const invalidBearerValidAccess = await rpc(url, initialize(), { access: secret, bearer: "agtok_wrong" });
    assert.equal(invalidBearerValidAccess.status, 401);
    assert.equal(invalidBearerValidAccess.body, UNAUTHORIZED);
    const nonBearerHeaderValidAccess = await rpc(url, initialize(), {
      access: secret,
      headers: { authorization: "Basic Zm9vOmJhcg==" },
    });
    assert.equal(nonBearerHeaderValidAccess.status, 401, "any Authorization header suppresses ?access");
    const cookieWithAccess = await rpc(url, initialize(), { access: secret, headers: { cookie: "igplan_session=other" } });
    assert.equal(cookieWithAccess.status, 200, "the URL credential authenticates, not the cookie");
  });
});

test("?access authenticates Agent API routes, never human-only routes, and misattribution is avoided", async () => {
  await withWorld(async ({ url, db, store }) => {
    const { secret } = store.createUrlLink({ name: "api", capabilities: ["draft:read", "asset:upload"] });
    const read = await fetch(`${url}/api/v1/drafts?access=${encodeURIComponent(secret)}`);
    assert.equal(read.status, 200);

    const denied = await fetch(`${url}/api/v1/drafts?access=${encodeURIComponent(secret)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "feed", assetIds: ["as_x"] }),
    });
    assert.equal(denied.status, 403);
    assert.match(JSON.stringify(await denied.json()), /agent may not perform this action/u);

    const bad = await fetch(`${url}/api/v1/drafts?access=agurl_bad`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "feed", assetIds: ["as_x"] }),
    });
    assert.equal(bad.status, 401);
    const audit = db.prepare("SELECT actor_kind, actor_subject FROM audit_events ORDER BY rowid DESC LIMIT 1").get() as
      | Record<string, unknown>
      | undefined;
    assert.equal(audit?.["actor_kind"], "agent", "failed ?access attempts are attributed to an agent, not a human");
    assert.equal(audit?.["actor_subject"], "agent:unknown");
    assert.equal(JSON.stringify(audit).includes("agurl_bad"), false);

    const invalidBearerValidAccess = await fetch(`${url}/api/v1/drafts?access=${encodeURIComponent(secret)}`, {
      headers: { authorization: "Bearer agtok_wrong" },
    });
    assert.equal(invalidBearerValidAccess.status, 401, "Bearer precedence applies to Agent API routes too");
  });
});

test("MCP guard applies to ?access authentication (token limit and source lockout)", async () => {
  const tokenGuard = new McpGuard({ tokenLimit: 2, tokenWindowMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { secret } = store.createUrlLink({ name: "limited", capabilities: ["draft:read"] });
    assert.equal((await rpc(url, initialize(1), { access: secret })).status, 200);
    assert.equal((await rpc(url, toolsList(2), { access: secret })).status, 200);
    const limited = await rpc(url, initialize(3), { access: secret });
    assert.equal(limited.status, 429);
    assert.equal(limited.body, JSON.stringify({ error: { code: "rate_limited", message: "too many requests" } }));
  }, { guard: tokenGuard });

  const sourceGuard = new McpGuard({ failureLimit: 2, blockMs: 60_000 });
  await withWorld(async ({ url, store }) => {
    const { secret } = store.createUrlLink({ name: "blocked", capabilities: ["draft:read"] });
    assert.equal((await rpc(url, initialize(1), { access: "agurl_bad_1" })).status, 401);
    assert.equal((await rpc(url, initialize(2), { access: "agurl_bad_2" })).status, 401);
    const blocked = await rpc(url, initialize(3), { access: secret });
    assert.equal(blocked.status, 429, "a blocked source cannot use even a valid capability URL");
  }, { guard: sourceGuard });
});

test("CLI creates a link whose URL is reproducible and whose secret/key never touch SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-connect-cli-"));
  const dataDir = join(dir, "data");
  try {
    const created = await cli([
      "agent", "connect", "--name", "opencode", "--preset", "propose",
      "--base-url", "https://planner.example/", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(created.code, 0, created.stderr);
    const issued = JSON.parse(created.stdout) as {
      id: string; name: string; capabilities: string[]; url: string; config: { mcp: { servers: Record<string, Record<string, unknown>> } };
    };
    assert.match(issued.id, /^agt_[0-9a-f]{16}$/u);
    assert.deepEqual(issued.capabilities, ["draft:read", "draft:propose", "suggest:write", "comment:write", "asset:upload"]);
    assert.match(issued.url, /^https:\/\/planner\.example\/mcp\?access=agurl_[A-Za-z0-9_-]{43}$/u);
    const secret = new URL(issued.url).searchParams.get("access") as string;
    const serverConfig = issued.config.mcp["servers"]?.["igplan"] as Record<string, unknown>;
    assert.equal(serverConfig["url"], issued.url);
    assert.equal("headers" in serverConfig, false, "no Authorization header in config");
    assert.equal(created.stdout.includes("IGPLAN_AGENT_TOKEN"), false, "no env var in config");

    const keyPath = agentUrlKeyPath(dataDir);
    assert.ok(existsSync(keyPath));
    const keyHex = readFileSync(keyPath, "utf8").trim();
    assert.match(keyHex, /^[0-9a-f]{64}$/u);
    assert.equal(deriveAgentUrlSecret(Buffer.from(keyHex, "hex"), issued.id), secret);
    if (process.platform !== "win32") {
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
      assert.equal(statSync(join(dataDir, "keys")).mode & 0o777, 0o700);
    }
    const dbBytes = readFileSync(join(dataDir, "planer.sqlite"));
    assert.equal(dbBytes.includes(Buffer.from(secret)), false, "the secret is not in SQLite");
    assert.equal(dbBytes.includes(Buffer.from(keyHex)), false, "the key is not in SQLite");
    assert.ok(dbBytes.includes(Buffer.from(hashAgentToken(secret), "utf8")), "only the hash is stored");

    const baseFlag = ["--base-url", "https://planner.example/"];
    const listed = await cli(["agent", "connect", "list", ...baseFlag, "--data-dir", dataDir, "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    const links = (JSON.parse(listed.stdout) as { links: { id: string; url: string; status: string }[] }).links;
    assert.equal(links.find((row) => row.id === issued.id)?.url, issued.url);
    assert.equal(links.find((row) => row.id === issued.id)?.status, "active");
    assert.equal((await cli(["agent", "connect", "list", ...baseFlag, "--data-dir", dataDir])).stdout.includes(secret), true);

    const shown = await cli(["agent", "connect", "show", issued.id, ...baseFlag, "--data-dir", dataDir, "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal((JSON.parse(shown.stdout) as { url: string }).url, issued.url);
    assert.equal((await cli(["agent", "connect", "show", issued.id, ...baseFlag, "--data-dir", dataDir])).stdout.includes(secret), true);

    const served = await startServe(["--data-dir", dataDir, "--port", "5199"]);
    try {
      const init = await rpc(served.url, initialize(), { access: secret });
      assert.equal(init.status, 200);
      const api = await fetch(`${served.url}/api/v1/drafts`, { headers: { authorization: `Bearer ${secret}` } });
      assert.equal(api.status, 200, "the derived secret works as a bearer on the Agent API too");

      const revoked = await cli(["agent", "connect", "revoke", issued.id, "--data-dir", dataDir, "--json"]);
      assert.equal(revoked.code, 0, revoked.stderr);
      assert.deepEqual(JSON.parse(revoked.stdout), { id: issued.id, revoked: true });
      assert.equal((await rpc(served.url, initialize(), { access: secret })).status, 401);
      assert.equal((await cli(["agent", "connect", "revoke", issued.id, "--data-dir", dataDir])).code, 0, "idempotent");
      const after = JSON.parse((await cli(["agent", "connect", "show", issued.id, "--data-dir", dataDir, "--json"])).stdout) as { status: string };
      assert.equal(after.status, "revoked");
    } finally {
      await served.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI presets, capability validation and base URL resolution", async () => {
  assert.deepEqual(CONNECT_PRESETS["read"], ["draft:read", "archive:read"]);
  assert.deepEqual(CONNECT_PRESETS["propose"], ["draft:read", "draft:propose", "suggest:write", "comment:write", "asset:upload"]);
  assert.equal(CONNECT_PRESETS["all"]?.length, 8);
  assert.deepEqual(parseCapabilitySelection("1,3,archive:read"), ["draft:read", "comment:write", "archive:read"]);
  assert.throws(() => parseConnectPreset("root"), /unknown permission preset/u);
  assert.equal(normalizeMcpBaseUrl("https://planner.example/some/path/?x=1"), "https://planner.example/mcp");
  assert.equal(resolveConnectBaseUrl(), "http://127.0.0.1:5173/mcp");
  assert.equal(resolveConnectBaseUrl("https://planner.example/mcp/"), "https://planner.example/mcp");
  assert.equal(resolveConnectBaseUrl(undefined), "http://127.0.0.1:5173/mcp");

  const dir = mkdtempSync(join(tmpdir(), "igplan-connect-presets-"));
  try {
    const dataDir = join(dir, "data");
    const env = { IGPLAN_PUBLIC_HOSTS: "planner.reisinger.pictures,other.example", IGPLAN_PORT: "6200" };
    const all = await cli(["agent", "connect", "--name", "all", "--preset", "all", "--data-dir", dataDir, "--json"], env);
    assert.equal(all.code, 0, all.stderr);
    const allIssued = JSON.parse(all.stdout) as { capabilities: string[]; url: string };
    assert.equal(allIssued.capabilities.length, 8);
    assert.ok(allIssued.url.startsWith("https://planner.reisinger.pictures/mcp?access=agurl_"));

    const local = await cli(
      ["agent", "connect", "--name", "local", "--preset", "read", "--data-dir", dataDir, "--json"],
      { IGPLAN_PORT: "6200" },
    );
    assert.equal(local.code, 0, local.stderr);
    assert.ok((JSON.parse(local.stdout) as { url: string }).url.startsWith("http://127.0.0.1:6200/mcp?access=agurl_"));

    for (const args of [
      ["agent", "connect", "--preset", "read", "--data-dir", dataDir],
      ["agent", "connect", "--name", "x", "--preset", "bogus", "--data-dir", dataDir],
      ["agent", "connect", "--name", "x", "--capability", "root:everything", "--data-dir", dataDir],
      ["agent", "connect", "--name", "x", "--preset", "read", "--expires-in-days", "0", "--data-dir", dataDir],
      ["agent", "connect", "show", "--data-dir", dataDir],
      ["agent", "connect", "nope", "agt_x", "--data-dir", dataDir],
    ]) {
      const result = await cli(args);
      assert.equal(result.code, 2, `expected usage error for ${args.join(" ")}: ${result.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing, corrupt or too-open key fails closed without silent creation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-connect-key-"));
  const dataDir = join(dir, "data");
  try {
    const created = await cli(["agent", "connect", "--name", "x", "--preset", "read", "--data-dir", dataDir, "--json"]);
    assert.equal(created.code, 0, created.stderr);
    const { id, url } = JSON.parse(created.stdout) as { id: string; url: string };
    const secret = new URL(url).searchParams.get("access") as string;
    const keyPath = agentUrlKeyPath(dataDir);

    unlinkSync(keyPath);
    const missing = await cli(["agent", "connect", "show", id, "--data-dir", dataDir]);
    assert.equal(missing.code, 8, missing.stderr);
    assert.match(missing.stderr, /agent URL key is missing/u);
    assert.equal(existsSync(keyPath), false, "displaying links never creates a key");
    assert.equal((await cli(["agent", "connect", "list", "--data-dir", dataDir])).code, 8);

    const served = await startServe(["--data-dir", dataDir, "--port", "5201"]);
    try {
      const response = await rpc(served.url, initialize(), { access: secret });
      assert.equal(
        response.status,
        200,
        "key loss does not break already-copied URLs (hash lookup); reproduction and revocation still work by id",
      );
    } finally {
      await served.stop();
    }

    writeFileSync(keyPath, "corrupt", { mode: 0o600 });
    const corrupt = await cli(["agent", "connect", "show", id, "--data-dir", dataDir]);
    assert.equal(corrupt.code, 8);
    assert.match(corrupt.stderr, /unavailable or corrupt/u);

    chmodSync(keyPath, 0o644);
    const tooOpen = await cli(["agent", "connect", "show", id, "--data-dir", dataDir]);
    assert.equal(tooOpen.code, 8);
    assert.match(tooOpen.stderr, /mode 0600 or stricter/u);
    assert.equal(statSync(keyPath).mode & 0o777, 0o644, "a too-open key is refused, never chmodded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("symlinked key file or keys directory fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-connect-symlink-"));
  const dataDir = join(dir, "data");
  const outside = join(dir, "outside.key");
  try {
    writeFileSync(outside, new Uint8Array(32).fill(7), { mode: 0o600 });
    const keysDir = join(dataDir, "keys");
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(keysDir, "agent-url.key"));

    assert.throws(() => readAgentUrlKey(dataDir), (error: unknown) =>
      error instanceof AppError && error.code === "unavailable" && /symlink|unavailable|corrupt/u.test(error.message));

    unlinkSync(join(keysDir, "agent-url.key"));
    rmdirSync(keysDir);
    symlinkSync(join(dir, "elsewhere"), keysDir);
    assert.throws(() => readAgentUrlKey(dataDir), (error: unknown) =>
      error instanceof AppError && error.code === "unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("key reader and clipboard helpers fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-connect-helpers-"));
  try {
    assert.throws(() => readAgentUrlKey(dir), (error: unknown) =>
      error instanceof AppError && error.code === "unavailable" && /missing/u.test(error.message));
    assert.throws(() => copyToClipboard("https://example/mcp?access=agurl_x", () => {
      throw new Error("no pbcopy");
    }), (error: unknown) => error instanceof AppError && error.code === "unavailable" && /pbcopy/u.test(error.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
