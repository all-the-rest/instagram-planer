/** #66: persistent agent tokens (hash-only) and the bounded MCP guard. */

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AGENT_CAPABILITIES,
  AgentTokenStore,
  hashAgentToken,
  LastUsedThrottle,
  resolveAgentToken,
} from "../src/agent/tokens.ts";
import { McpGuard, normalizeSourceAddress } from "../src/mcp/guard.ts";
import { MCP_TOOLS } from "../src/mcp/tools.ts";
import { agentRouteCapabilities } from "../src/app/routes.ts";
import { AppError } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { AgentUrlLinkStore, deriveAgentUrlSecret, readAgentUrlKey } from "../src/agent/url-links.ts";

function assertAppError(run: () => unknown, code: string, message: RegExp): void {
  assert.throws(run, (error: unknown) =>
    error instanceof AppError && error.code === code && message.test(error.message));
}

function memoryStore(now?: () => Date): { store: AgentTokenStore; close: () => void } {
  const db = openDatabase(":memory:");
  return { store: new AgentTokenStore(db, now), close: () => db.close() };
}

test("create returns the secret once; the record and list never carry it or its hash", () => {
  const { store, close } = memoryStore();
  try {
    const { record, token } = store.create({ name: "opencode", capabilities: ["draft:read", "comment:write"] });
    assert.match(token, /^agtok_[A-Za-z0-9_-]{43}$/u);
    assert.match(record.id, /^agt_[0-9a-f]{16}$/u);
    assert.deepEqual(record.capabilities, ["draft:read", "comment:write"]);
    assert.equal(record.revokedAt, null);
    assert.equal(record.expiresAt, null);
    assert.equal(record.lastUsedAt, null);

    const exposed = JSON.stringify({ record, list: store.list() });
    assert.equal(exposed.includes(token), false);
    assert.equal(exposed.includes(hashAgentToken(token)), false);
    assert.equal(exposed.includes("token_hash"), false);

    assert.equal(store.findByToken(token)?.id, record.id);
    assert.equal(store.findByToken("agtok_wrong"), null);
    assert.equal(store.findByToken(""), null);
  } finally {
    close();
  }
});

test("revoke is immediate and idempotent; rotate replaces the hash", () => {
  const { store, close } = memoryStore();
  try {
    const { record, token } = store.create({ name: "rotate-me", capabilities: ["draft:read"] });
    const rotated = store.rotate(record.id);
    assert.ok(rotated);
    assert.notEqual(rotated.token, token);
    assert.equal(store.findByToken(token), null, "the old secret stops working");
    assert.equal(store.findByToken(rotated.token)?.id, record.id, "the new secret works");
    assert.equal(rotated.record.name, "rotate-me", "identity and capabilities stay");

    assert.equal(store.revoke(record.id), true);
    assert.equal(store.revoke(record.id), true, "revoking twice is not an error");
    assert.equal(store.findByToken(rotated.token), null);
    assertAppError(() => store.rotate(record.id), "conflict", /revoked/u);
    assert.equal(store.rotate("agt_missing"), null);
    assert.equal(store.revoke("agt_missing"), false);
  } finally {
    close();
  }
});

test("expiry is a hard deadline against the store clock", () => {
  let clock = new Date("2026-06-01T00:00:00.000Z");
  const { store, close } = memoryStore(() => clock);
  try {
    const { record, token } = store.create({ name: "short", capabilities: ["draft:read"], expiresInDays: 1 });
    assert.notEqual(store.findByToken(token), null);
    clock = new Date("2026-06-01T23:59:59.999Z");
    assert.notEqual(store.findByToken(token), null, "one millisecond before the deadline is valid");
    clock = new Date("2026-06-02T00:00:00.000Z");
    assert.equal(store.findByToken(token), null, "at the deadline the token is expired");
    // Expired and revoked are both `conflict`: the row exists, its state forbids rotation.
    assertAppError(() => store.rotate(record.id), "conflict", /expired/u);
  } finally {
    close();
  }
});

test("touch throttle is a bounded LRU: an update refreshes the eviction order", () => {
  const throttle = new LastUsedThrottle(2);
  assert.equal(throttle.shouldWrite("a", 0), true);
  assert.equal(throttle.shouldWrite("b", 0), true);
  assert.equal(throttle.shouldWrite("a", 30_000), false, "inside the window: no write");
  assert.equal(throttle.shouldWrite("c", 30_000), true);
  assert.equal(throttle.has("a"), true, "a was used recently, so it must survive");
  assert.equal(throttle.has("b"), false, "b is the least recently used entry");
  assert.equal(throttle.shouldWrite("a", 61_000), true, "the window is measured from the last write");
  assert.equal(throttle.size, 2);
});

test("last_used_at is written at most once per minute per token", () => {
  let clock = new Date("2026-06-01T00:00:00.000Z");
  const { store, close } = memoryStore(() => clock);
  try {
    const { record, token } = store.create({ name: "used", capabilities: ["draft:read"] });
    store.findByToken(token);
    assert.equal(store.get(record.id)?.lastUsedAt, "2026-06-01T00:00:00.000Z");

    clock = new Date("2026-06-01T00:00:30.000Z");
    store.findByToken(token);
    assert.equal(store.get(record.id)?.lastUsedAt, "2026-06-01T00:00:00.000Z", "no write inside the throttle window");

    clock = new Date("2026-06-01T00:01:01.000Z");
    store.findByToken(token);
    assert.equal(store.get(record.id)?.lastUsedAt, "2026-06-01T00:01:01.000Z", "one write after the window");
  } finally {
    close();
  }
});

test("capabilities are validated and deduplicated; the name is required", () => {
  const { store, close } = memoryStore();
  try {
    assert.throws(() => store.create({ name: " ", capabilities: ["draft:read"] }), /name/u);
    assert.throws(() => store.create({ name: "x", capabilities: [] }), /at least one capability/u);
    assert.throws(() => store.create({ name: "x", capabilities: ["root:everything"] }), /unknown agent capability/u);
    assert.throws(() => store.create({ name: "x", capabilities: ["draft:read"], expiresInDays: 0 }), /positive integer/u);
    assert.throws(
      () => store.create({ name: "x", capabilities: ["draft:read"], expiresInDays: 100_000_000 }),
      /date range/u,
      "beyond the Date range is a usage error, not an internal RangeError",
    );
    const { record } = store.create({ name: "x", capabilities: ["draft:read", "draft:read", "comment:write"] });
    assert.deepEqual(record.capabilities, ["draft:read", "comment:write"]);
  } finally {
    close();
  }
});

test("the database file contains only the hash, never the plaintext token", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-agent-tokens-"));
  try {
    const dbPath = join(dir, "planer.sqlite");
    const db = openDatabase(dbPath);
    let token = "";
    let id = "";
    try {
      const { record, token: created } = new AgentTokenStore(db).create({
        name: "file-scan",
        capabilities: ["draft:read"],
      });
      token = created;
      id = record.id;
    } finally {
      db.close();
    }
    const contents = readdirSync(dir)
      .map((name) => readFileSync(join(dir, name)))
      .reduce((all, chunk) => Buffer.concat([all, chunk]), Buffer.alloc(0));
    const text = contents.toString("latin1");
    assert.equal(text.includes(token), false, "no plaintext token on disk");
    assert.equal(text.includes(token.slice("agtok_".length)), false, "not even the secret part");
    assert.ok(text.includes(hashAgentToken(token)), "the hash is what is stored");
    assert.ok(text.includes(id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolution prefers environment tokens and falls back to the store", () => {
  const { store, close } = memoryStore();
  try {
    const environment = new Map([["env-secret", { capabilities: ["archive:read"] }]]);
    const envEntry = resolveAgentToken(environment, store, "env-secret");
    assert.equal(envEntry?.source, "environment");
    assert.equal(envEntry?.id, hashAgentToken("env-secret"), "env identity stays the established hash");
    assert.deepEqual(envEntry?.capabilities, ["archive:read"]);

    const { record, token } = store.create({ name: "db", capabilities: ["draft:read"] });
    const dbEntry = resolveAgentToken(environment, store, token);
    assert.equal(dbEntry?.source, "database");
    assert.equal(dbEntry?.id, record.id);
    assert.equal(resolveAgentToken(environment, store, "nope"), null);
    assert.equal(resolveAgentToken(environment, undefined, "env-secret")?.source, "environment");
    assert.equal(resolveAgentToken(undefined, undefined, "env-secret"), null);
  } finally {
    close();
  }
});

test("capability URL links resolve through the same store, and cannot be rotated as bearer tokens", () => {
  let clock = new Date("2026-06-01T00:00:00.000Z");
  const dir = mkdtempSync(join(tmpdir(), "igplan-url-store-"));
  const db = openDatabase(":memory:");
  try {
    const links = new AgentUrlLinkStore(db, dir, () => clock);
    const tokens = new AgentTokenStore(db, () => clock);
    const { record, secret } = links.createUrlLink({ name: "url", capabilities: ["draft:read"], expiresInDays: 1 });
    assert.equal(record.kind, "url");
    assert.equal(secret, deriveAgentUrlSecret(readAgentUrlKey(dir), record.id));
    const entry = resolveAgentToken(undefined, tokens, secret);
    assert.equal(entry?.id, record.id);
    assert.equal(entry?.source, "database");
    assert.deepEqual(entry?.capabilities, ["draft:read"]);
    assert.notEqual(tokens.get(record.id)?.lastUsedAt, null, "last_used_at is throttled like bearer tokens");
    assertAppError(() => tokens.rotate(record.id), "conflict", /rotated/u);
    clock = new Date("2026-06-02T00:00:00.000Z");
    assert.equal(resolveAgentToken(undefined, tokens, secret), null, "expiry applies to URL links too");
    assert.equal(links.listUrlLinks().length, 1);
    assert.equal(tokens.list().filter((row) => row.kind === "bearer").length, 0);
    assert.equal(links.revokeUrlLink(record.id), true);
    assert.equal(links.revokeUrlLink(record.id), true, "idempotent");
    assert.equal(links.revokeUrlLink("agt_missing"), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("guard: fixed window per token with Retry-After", () => {
  let now = 1_000;
  const guard = new McpGuard({ tokenLimit: 2, tokenWindowMs: 1_000, now: () => now });
  assert.deepEqual(guard.checkToken("agt_a"), { allowed: true });
  assert.deepEqual(guard.checkToken("agt_a"), { allowed: true });
  const limited = guard.checkToken("agt_a");
  assert.equal(limited.allowed, false);
  assert.equal(limited.allowed === false ? limited.retryAfterSeconds : 0, 1);
  assert.deepEqual(guard.checkToken("agt_b"), { allowed: true }, "the window is per token");
  now += 1_001;
  assert.deepEqual(guard.checkToken("agt_a"), { allowed: true }, "a new window starts after the interval");
});

test("guard: lockout after repeated failures, uniform for valid tokens too", () => {
  let now = 0;
  const guard = new McpGuard({ failureLimit: 3, failureWindowMs: 10_000, blockMs: 60_000, now: () => now });
  assert.deepEqual(guard.checkSource("127.0.0.1"), { allowed: true });
  guard.recordFailure("127.0.0.1");
  guard.recordFailure("127.0.0.1");
  assert.deepEqual(guard.checkSource("127.0.0.1"), { allowed: true }, "two failures are tolerated");
  guard.recordFailure("127.0.0.1");
  const blocked = guard.checkSource("127.0.0.1");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.allowed === false ? blocked.retryAfterSeconds : 0, 60);
  assert.deepEqual(guard.checkSource("127.0.0.2"), { allowed: true }, "other sources stay unaffected");
  now += 60_001;
  assert.deepEqual(guard.checkSource("127.0.0.1"), { allowed: true }, "the block expires");

  guard.recordFailure("127.0.0.1");
  guard.recordSuccess("127.0.0.1");
  guard.recordFailure("127.0.0.1");
  assert.deepEqual(guard.checkSource("127.0.0.1"), { allowed: true }, "two failures after a success are tolerated");
  guard.recordFailure("127.0.0.1");
  assert.equal(
    guard.checkSource("127.0.0.1").allowed,
    false,
    "a valid credential does not erase the failure history (no interleaving bypass)",
  );
});

test("capability catalogs cannot drift apart", () => {
  assert.deepEqual(
    [...agentRouteCapabilities()].sort(),
    [...AGENT_CAPABILITIES].sort(),
    "every declared capability has a route and no route invents one",
  );
  for (const tool of MCP_TOOLS) {
    assert.ok(
      (AGENT_CAPABILITIES as readonly string[]).includes(tool.capability),
      `${tool.name} uses undeclared capability ${tool.capability}`,
    );
  }
});

test("guard: old failures outside the window do not accumulate", () => {
  let now = 0;
  const guard = new McpGuard({ failureLimit: 2, failureWindowMs: 1_000, blockMs: 5_000, now: () => now });
  guard.recordFailure("ip");
  now += 1_001;
  guard.recordFailure("ip");
  assert.deepEqual(guard.checkSource("ip"), { allowed: true });
});

test("guard: maps stay bounded under a flood of unique keys", () => {
  const guard = new McpGuard({ maxEntries: 3 });
  for (let index = 0; index < 100; index++) {
    guard.checkToken(`agt_${index}`);
    guard.recordFailure(`10.0.0.${index}`);
  }
  assert.deepEqual(guard.sizes(), { tokens: 3, sources: 3 });
});

test("every loopback spelling normalizes to one bucket", () => {
  const loopback = [
    "127.0.0.1",
    "127.0.0.2",
    "127.255.255.254",
    "::1",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "::127.0.0.1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1",
  ];
  for (const form of loopback) {
    assert.equal(normalizeSourceAddress(form), "127.0.0.1", form);
  }
  assert.equal(normalizeSourceAddress("::2"), "::2", "non-loopback IPv6 is never merged");
  assert.equal(normalizeSourceAddress("10.0.0.1"), "10.0.0.1");
  assert.equal(normalizeSourceAddress("::ffff:10.0.0.1"), "10.0.0.1", "mapped IPv4 shares the IPv4 bucket");
  assert.equal(normalizeSourceAddress("not-an-ip"), "not-an-ip");
  assert.equal(normalizeSourceAddress(undefined), "unknown");
});

test("guard: loopback spellings share one lockout bucket", () => {
  const guard = new McpGuard({ failureLimit: 2, blockMs: 60_000, now: () => 0 });
  guard.recordFailure(normalizeSourceAddress("0:0:0:0:0:0:0:1"));
  guard.recordFailure(normalizeSourceAddress("::ffff:7f00:1"));
  assert.equal(guard.checkSource(normalizeSourceAddress("127.0.0.1")).allowed, false);
  assert.equal(guard.checkSource(normalizeSourceAddress("127.0.0.2")).allowed, false, "the whole 127/8 is one bucket");
  assert.equal(guard.checkSource("10.0.0.1").allowed, true);
});
