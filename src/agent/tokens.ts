import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Database } from "../store/db.ts";

/**
 * Agent/MCP capability tokens (#66, #120).
 *
 * Three sources exist side by side:
 * - persistent bearer tokens in SQLite (`agent_tokens`, `kind='bearer'`,
 *   migration V10), managed with `igplan agent token …`; only the SHA-256 hash
 *   is stored, the plaintext is returned once at creation/rotation;
 * - capability URLs (`kind='url'`, migration V12, see `url-links.ts`): the
 *   `agurl_…` secret is derived from the row id via a local HMAC key, so it can
 *   be copied repeatedly from `igplan agent connect list|show` while only its
 *   hash is stored;
 * - the existing environment tokens (`IGPLAN_AGENT_TOKEN[S]`), kept for
 *   backwards compatibility and for ephemeral deployments.
 *
 * Resolution happens on every request (no cache), so revocation and expiry
 * take effect immediately, without a restart.
 */

/** Capabilities an agent token can carry (the Agent API's capability names). */
export const AGENT_CAPABILITIES = [
  "draft:read", "draft:propose", "comment:write", "suggest:write",
  "archive:read", "archive:propose", "archive:sync", "asset:upload",
] as const;

export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/** Prefix of a plaintext secret; ids use a shorter, distinct prefix. */
export const AGENT_TOKEN_PREFIX = "agtok_";
export const AGENT_TOKEN_ID_PREFIX = "agt_";
const TOKEN_RANDOM_BYTES = 32;
const ID_RANDOM_BYTES = 8;
/** At most one `last_used_at` write per token per minute. */
const LAST_USED_THROTTLE_MS = 60_000;
const MAX_TOUCH_ENTRIES = 1024;

/**
 * Bounded LRU of the last `last_used_at` write per token. Exported for its own
 * test: `Map.set` keeps an existing key's position, so an update must delete
 * first - otherwise eviction drops the oldest insertion, not the least
 * recently used token.
 */
export class LastUsedThrottle {
  private readonly entries = new Map<string, number>();
  private readonly limit: number;

  constructor(limit: number = MAX_TOUCH_ENTRIES) {
    this.limit = limit;
  }

  /** True when the caller should write; refreshes the LRU position either way. */
  shouldWrite(id: string, nowMs: number): boolean {
    const last = this.entries.get(id);
    const write = last === undefined || nowMs - last >= LAST_USED_THROTTLE_MS;
    this.entries.delete(id);
    this.entries.set(id, write ? nowMs : (last as number));
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return write;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Forget one token (rotation replaces its secret). */
  reset(id: string): void {
    this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Non-secret view of one stored token. Never carries the secret or its hash. */
export interface AgentTokenRecord {
  id: string;
  name: string;
  capabilities: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** `bearer` = agent token, `url` = `agent connect` capability URL (#120). */
  kind: "bearer" | "url";
}

/** Result of resolving a presented bearer token. */
export interface AgentTokenEntry {
  /** Non-secret identity: the row id, or the hash for an environment token. */
  id: string;
  capabilities: string[];
  source: "environment" | "database";
}

/** SHA-256 hex of the token; the only value ever stored or compared. */
export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Cryptographically random opaque secret, 32 bytes of entropy. */
export function generateAgentToken(): string {
  return `${AGENT_TOKEN_PREFIX}${randomBytes(TOKEN_RANDOM_BYTES).toString("base64url")}`;
}

/** Non-secret row id shared by bearer tokens and capability URLs. */
export function generateAgentTokenId(): string {
  return `${AGENT_TOKEN_ID_PREFIX}${randomBytes(ID_RANDOM_BYTES).toString("hex")}`;
}

/**
 * Compare two hex hashes without an early exit. Both are produced by the same
 * hash function; a corrupted stored value can never make timingSafeEqual throw.
 */
function constantTimeHashEqual(stored: string, computed: string): boolean {
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(computed, "hex");
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function parseCapabilities(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

/** Shared validation for both bearer tokens and capability URLs (#120). */
export function validateAgentTokenName(raw: string): string {
  const name = raw.trim();
  if (name === "") throw new AppError(ERROR_CODES.usage, "agent token name must not be empty");
  return name;
}

export function validateAgentCapabilities(capabilities: readonly string[]): string[] {
  const unique = [...new Set(capabilities)];
  if (unique.length === 0) {
    throw new AppError(ERROR_CODES.usage, "agent token needs at least one capability");
  }
  for (const capability of unique) {
    if (!(AGENT_CAPABILITIES as readonly string[]).includes(capability)) {
      throw new AppError(ERROR_CODES.usage, `unknown agent capability: ${capability}`);
    }
  }
  return unique;
}

export function expiryFromDays(days: number | undefined, now: Date): string | null {
  if (days === undefined) return null;
  if (!Number.isSafeInteger(days) || days <= 0) {
    throw new AppError(ERROR_CODES.usage, "--expires-in-days must be a positive integer");
  }
  const target = now.getTime() + days * 86_400_000;
  // ECMAScript Date range is +/- 8.64e15 ms around the epoch; outside it
  // toISOString throws a RangeError that would surface as "internal".
  if (!Number.isSafeInteger(target) || Math.abs(target) > 8.64e15) {
    throw new AppError(ERROR_CODES.usage, "--expires-in-days is outside the supported date range");
  }
  return new Date(target).toISOString();
}

export function mapAgentTokenRecord(row: Record<string, unknown>): AgentTokenRecord {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    capabilities: parseCapabilities(row["capabilities_json"]),
    createdAt: String(row["created_at"]),
    expiresAt: row["expires_at"] === null ? null : String(row["expires_at"]),
    lastUsedAt: row["last_used_at"] === null ? null : String(row["last_used_at"]),
    revokedAt: row["revoked_at"] === null ? null : String(row["revoked_at"]),
    kind: row["kind"] === "url" ? "url" : "bearer",
  };
}

/**
 * Persistent token lifecycle over the private database. The plaintext secret
 * exists only in the return value of `create`/`rotate`; callers print it once.
 */
export class AgentTokenStore {
  private readonly db: Database;
  private readonly now: () => Date;
  /** token id -> last `last_used_at` write (ms); bounded, throttled writes. */
  private readonly lastTouched = new LastUsedThrottle();

  constructor(db: Database, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  create(input: { name: string; capabilities: readonly string[]; expiresInDays?: number }): {
    record: AgentTokenRecord;
    token: string;
  } {
    const name = validateAgentTokenName(input.name);
    const capabilities = validateAgentCapabilities(input.capabilities);
    const expiresAt = this.expiryFromDays(input.expiresInDays);
    const token = generateAgentToken();
    const id = generateAgentTokenId();
    const createdAt = this.now().toISOString();
    this.db
      .prepare(
        "INSERT INTO agent_tokens (id, token_hash, name, capabilities_json, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?, ?, 'bearer')",
      )
      .run(id, hashAgentToken(token), name, JSON.stringify(capabilities), createdAt, expiresAt);
    const record = this.get(id);
    if (record === null) throw new Error("agent token insert vanished");
    return { record, token };
  }

  /**
   * Hash lookup plus constant-time hash comparison, then the live checks.
   * Expired/revoked tokens return null exactly like unknown ones (the caller
   * answers one constant 401). A successful lookup touches `last_used_at`,
   * throttled to one write per minute per token.
   */
  findByToken(token: string): AgentTokenRecord | null {
    if (token === "") return null;
    const computed = hashAgentToken(token);
    const row = this.db
      .prepare("SELECT * FROM agent_tokens WHERE token_hash = ?")
      .get(computed) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    if (!constantTimeHashEqual(String(row["token_hash"]), computed)) return null;
    const record = mapAgentTokenRecord(row);
    if (record.revokedAt !== null) return null;
    if (record.expiresAt !== null && this.now().getTime() >= Date.parse(record.expiresAt)) return null;
    this.touch(record.id);
    return record;
  }

  get(id: string): AgentTokenRecord | null {
    const row = this.db.prepare("SELECT * FROM agent_tokens WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? null : mapAgentTokenRecord(row);
  }

  /** Newest first; bearer tokens only (URL links live under `agent connect`). */
  list(): AgentTokenRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_tokens WHERE kind = 'bearer' ORDER BY created_at DESC, id DESC")
      .all() as Record<string, unknown>[];
    return rows.map(mapAgentTokenRecord);
  }

  /**
   * Replace the stored hash with a fresh secret. The old secret stops working
   * immediately; name, capabilities and expiry stay. A revoked or expired
   * token cannot be rotated back to life - a fresh secret would be dead on
   * arrival, so the operator must create a new token instead. Both states are
   * `conflict`: the row exists, but its state forbids rotation (not a usage
   * error of the command).
   */
  rotate(id: string): { record: AgentTokenRecord; token: string } | null {
    const existing = this.get(id);
    if (existing === null) return null;
    if (existing.kind === "url") {
      // URL secrets are derived from the row id; rotating the hash would
      // detach the row from its link and leave a meaningless bearer token.
      throw new AppError(ERROR_CODES.conflict, "capability URL links cannot be rotated; revoke and create a new link");
    }
    if (existing.revokedAt !== null) {
      throw new AppError(ERROR_CODES.conflict, "agent token is revoked and cannot be rotated");
    }
    if (existing.expiresAt !== null && this.now().getTime() >= Date.parse(existing.expiresAt)) {
      throw new AppError(ERROR_CODES.conflict, "agent token is expired; create a new token instead of rotating it");
    }
    const token = generateAgentToken();
    this.db.prepare("UPDATE agent_tokens SET token_hash = ? WHERE id = ?").run(hashAgentToken(token), id);
    this.lastTouched.reset(id);
    const record = this.get(id);
    if (record === null) return null;
    return { record, token };
  }

  /** Hard revocation; idempotent. Returns whether the token exists. */
  revoke(id: string): boolean {
    const result = this.db
      .prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(this.now().toISOString(), id);
    return Number(result.changes) > 0 || this.get(id) !== null;
  }

  private expiryFromDays(days: number | undefined): string | null {
    return expiryFromDays(days, this.now());
  }

  /** One write per token per minute; the map is bounded like the MCP guard. */
  private touch(id: string): void {
    const nowMs = this.now().getTime();
    if (!this.lastTouched.shouldWrite(id, nowMs)) return;
    this.db.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").run(new Date(nowMs).toISOString(), id);
  }
}

/**
 * Resolve a presented bearer token against the environment map first (the
 * established source) and the persistent store second. `id` is never the
 * secret: env tokens keep their SHA-256 hash (the existing audit/agent
 * identity), database tokens use their row id.
 */
export function resolveAgentToken(
  environmentTokens: ReadonlyMap<string, { capabilities: string[] }> | undefined,
  store: AgentTokenStore | undefined,
  bearer: string,
): AgentTokenEntry | null {
  if (bearer === "") return null;
  const environment = environmentTokens?.get(bearer);
  if (environment !== undefined) {
    return {
      id: hashAgentToken(bearer),
      capabilities: [...environment.capabilities],
      source: "environment",
    };
  }
  const record = store?.findByToken(bearer) ?? null;
  if (record === null) return null;
  return { id: record.id, capabilities: record.capabilities, source: "database" };
}
