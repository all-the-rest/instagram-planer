/** #66: persistent agent tokens (hash-only) and the bounded MCP guard. */

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgentTokenStore,
  hashAgentToken,
  resolveAgentToken,
} from "../src/agent/tokens.ts";
import { McpGuard, normalizeSourceAddress } from "../src/mcp/guard.ts";
import { openDatabase } from "../src/store/db.ts";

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
    assert.throws(() => store.rotate(record.id), /revoked/u, "a revoked token cannot be rotated back to life");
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
    const { token } = store.create({ name: "short", capabilities: ["draft:read"], expiresInDays: 1 });
    assert.notEqual(store.findByToken(token), null);
    clock = new Date("2026-06-01T23:59:59.999Z");
    assert.notEqual(store.findByToken(token), null, "one millisecond before the deadline is valid");
    clock = new Date("2026-06-02T00:00:00.000Z");
    assert.equal(store.findByToken(token), null, "at the deadline the token is expired");
  } finally {
    close();
  }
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
  assert.deepEqual(guard.checkSource("127.0.0.1"), { allowed: true }, "a valid credential clears the failures");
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

test("source addresses are normalized without trusting forwarded values", () => {
  assert.equal(normalizeSourceAddress("::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeSourceAddress("127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeSourceAddress("::1"), "::1");
  assert.equal(normalizeSourceAddress(undefined), "unknown");
});
