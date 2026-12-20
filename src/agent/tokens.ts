import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Database } from "../store/db.ts";

/**
 * Agent/MCP bearer tokens (#66).
 *
 * Two sources exist side by side:
 * - persistent tokens in SQLite (`agent_tokens`, migration V10), managed with
 *   `igplan agent token …`; only the SHA-256 hash is stored, the plaintext is
 *   returned once at creation/rotation;
 * - the existing environment tokens (`IGPLAN_AGENT_TOKEN[S]`), kept for
 *   backwards compatibility and for ephemeral deployments.
 *
 * Resolution happens on every request (no cache), so revocation and expiry
 * take effect immediately, without a restart.
 */

/** Capabilities an agent token can carry (the Agent API's capability names). */
export const AGENT_CAPABILITIES = [
  "draft:read", "draft:propose", "comment:write", "suggest:write",
  "archive:read", "archive:propose", "archive:sync",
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

/** Non-secret view of one stored token. Never carries the secret or its hash. */
export interface AgentTokenRecord {
  id: string;
  name: string;
  capabilities: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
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

function mapRow(row: Record<string, unknown>): AgentTokenRecord {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    capabilities: parseCapabilities(row["capabilities_json"]),
    createdAt: String(row["created_at"]),
    expiresAt: row["expires_at"] === null ? null : String(row["expires_at"]),
    lastUsedAt: row["last_used_at"] === null ? null : String(row["last_used_at"]),
    revokedAt: row["revoked_at"] === null ? null : String(row["revoked_at"]),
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
  private readonly lastTouched = new Map<string, number>();

  constructor(db: Database, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  create(input: { name: string; capabilities: readonly string[]; expiresInDays?: number }): {
    record: AgentTokenRecord;
    token: string;
  } {
    const name = input.name.trim();
    if (name === "") throw new AppError(ERROR_CODES.usage, "agent token name must not be empty");
    const capabilities = [...new Set(input.capabilities)];
    if (capabilities.length === 0) {
      throw new AppError(ERROR_CODES.usage, "agent token needs at least one capability");
    }
    for (const capability of capabilities) {
      if (!(AGENT_CAPABILITIES as readonly string[]).includes(capability)) {
        throw new AppError(ERROR_CODES.usage, `unknown agent capability: ${capability}`);
      }
    }
    const expiresAt = this.expiryFromDays(input.expiresInDays);
    const token = generateAgentToken();
    const id = `${AGENT_TOKEN_ID_PREFIX}${randomBytes(ID_RANDOM_BYTES).toString("hex")}`;
    const createdAt = this.now().toISOString();
    this.db
      .prepare(
        "INSERT INTO agent_tokens (id, token_hash, name, capabilities_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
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
    const record = mapRow(row);
    if (record.revokedAt !== null) return null;
    if (record.expiresAt !== null && this.now().getTime() >= Date.parse(record.expiresAt)) return null;
    this.touch(record.id);
    return record;
  }

  get(id: string): AgentTokenRecord | null {
    const row = this.db.prepare("SELECT * FROM agent_tokens WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? null : mapRow(row);
  }

  /** Newest first; never includes the hash or the secret. */
  list(): AgentTokenRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_tokens ORDER BY created_at DESC, id DESC")
      .all() as Record<string, unknown>[];
    return rows.map(mapRow);
  }

  /**
   * Replace the stored hash with a fresh secret. The old secret stops working
   * immediately; name, capabilities and expiry stay. A revoked token cannot
   * be rotated back to life.
   */
  rotate(id: string): { record: AgentTokenRecord; token: string } | null {
    const existing = this.get(id);
    if (existing === null) return null;
    if (existing.revokedAt !== null) {
      throw new AppError(ERROR_CODES.conflict, "agent token is revoked and cannot be rotated");
    }
    const token = generateAgentToken();
    this.db.prepare("UPDATE agent_tokens SET token_hash = ? WHERE id = ?").run(hashAgentToken(token), id);
    this.lastTouched.delete(id);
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
    if (days === undefined) return null;
    if (!Number.isSafeInteger(days) || days <= 0) {
      throw new AppError(ERROR_CODES.usage, "--expires-in-days must be a positive integer");
    }
    return new Date(this.now().getTime() + days * 86_400_000).toISOString();
  }

  /** One write per token per minute; the map is bounded like the MCP guard. */
  private touch(id: string): void {
    const nowMs = this.now().getTime();
    const last = this.lastTouched.get(id);
    if (last !== undefined && nowMs - last < LAST_USED_THROTTLE_MS) return;
    if (!this.lastTouched.has(id) && this.lastTouched.size >= MAX_TOUCH_ENTRIES) {
      const oldest = this.lastTouched.keys().next().value;
      if (oldest !== undefined) this.lastTouched.delete(oldest);
    }
    this.lastTouched.set(id, nowMs);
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
