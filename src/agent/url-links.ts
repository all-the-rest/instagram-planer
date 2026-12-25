/**
 * Capability URLs for MCP agents (#120).
 *
 * An operator runs `igplan agent connect` on the private host and pastes one
 * `https://…/mcp?access=agurl_…` URL into the agent config. The secret is
 * *derivable*, not stored: `agurl_` + base64url(HMAC-SHA256(key, row_id)), where
 * `key` is a 32-byte local file at `<dataDir>/keys/agent-url.key` and `row_id`
 * is the non-secret id of the `agent_tokens` row (`kind='url'`). SQLite holds
 * only `hashAgentToken(secret)`, so a copied database or audit row contains
 * neither the secret nor the key. The same URL can be copied repeatedly from
 * `igplan agent connect list|show` until it is revoked or expires.
 *
 * The key file follows the approval/keystore boundary: directory 0700, file
 * 0600 or stricter, owned by the current user, no symlinks, atomically
 * published with a hard link on first use. A missing/corrupt/too-open key
 * fails closed when displaying or authenticating existing links; a fresh key
 * is created only when the first new link is issued.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Database } from "../store/db.ts";
import {
  expiryFromDays,
  generateAgentTokenId,
  hashAgentToken,
  mapAgentTokenRecord,
  validateAgentCapabilities,
  validateAgentTokenName,
  type AgentTokenRecord,
} from "./tokens.ts";

const KEYS_DIR = "keys";
const KEY_FILE = "agent-url.key";
const KEY_FILE_MODE = 0o600;
const KEYS_DIR_MODE = 0o700;
const KEY_BYTES = 32;
const HEX_KEY = /^[0-9a-f]{64}$/u;

export const AGENT_URL_SECRET_PREFIX = "agurl_";
export const AGENT_URL_KEY_MISSING_MESSAGE =
  "agent URL key is missing; restore it from a backup or create a new connect link";
export const AGENT_URL_KEY_PERMISSIONS_MESSAGE =
  "agent URL key file must be owned by the current user and readable only by the owner (mode 0600 or stricter)";
export const AGENT_URL_KEY_UNAVAILABLE_MESSAGE = "agent URL key is unavailable or corrupt";

function unavailable(message = AGENT_URL_KEY_UNAVAILABLE_MESSAGE): AppError {
  return new AppError(ERROR_CODES.unavailable, message);
}

function permissions(): AppError {
  return new AppError(ERROR_CODES.unavailable, AGENT_URL_KEY_PERMISSIONS_MESSAGE);
}

export function agentUrlKeyPath(dataDir: string): string {
  return join(dataDir, KEYS_DIR, KEY_FILE);
}

function checkOwnerOnly(info: { uid: number; mode: number }, isDir: boolean): void {
  if (process.platform === "win32") return;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && info.uid !== uid) throw permissions();
  // Group/world access is refused, never silently chmodded: a too-open key
  // may already have been copied by another local user.
  const bits = info.mode & 0o077;
  if (bits !== 0 || (!isDir && (info.mode & 0o400) === 0)) throw permissions();
}

/**
 * Read the key through one descriptor: `O_NOFOLLOW` refuses a symlink and
 * `fstat` checks the opened file itself, so a path swap between a check and a
 * read cannot redirect the load. `O_NONBLOCK` avoids hanging on a FIFO. Only
 * `ENOENT` is distinguished from a corrupt/unreadable key; callers that may
 * create the first key handle that case explicitly.
 */
export function readAgentUrlKey(dataDir: string): Buffer {
  const keysDir = join(dataDir, KEYS_DIR);
  const keyPath = agentUrlKeyPath(dataDir);
  try {
    const dirInfo = lstatSync(keysDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw unavailable();
    checkOwnerOnly(dirInfo, true);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw unavailable(AGENT_URL_KEY_MISSING_MESSAGE);
    throw unavailable();
  }
  let fd: number | undefined;
  try {
    fd = openSync(
      keyPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw unavailable(AGENT_URL_KEY_MISSING_MESSAGE);
    throw unavailable();
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw unavailable();
    checkOwnerOnly(info, false);
    const hex = readFileSync(fd, "utf8").trim();
    if (!HEX_KEY.test(hex)) throw unavailable();
    return Buffer.from(hex, "hex");
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the constant error surface; never leak an OS detail.
      }
    }
  }
}

function ensureKeysDir(dataDir: string): string {
  const keysDir = join(dataDir, KEYS_DIR);
  try {
    const info = lstatSync(keysDir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw unavailable();
    checkOwnerOnly(info, true);
    return keysDir;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable();
  }
  try {
    mkdirSync(keysDir, { recursive: true, mode: KEYS_DIR_MODE });
    chmodSync(keysDir, KEYS_DIR_MODE);
  } catch {
    throw unavailable();
  }
  const info = lstatSync(keysDir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw unavailable();
  checkOwnerOnly(info, true);
  return keysDir;
}

/** Publish the first key without ever replacing an existing one. */
function publishKeyAtomically(keysDir: string, keyPath: string, hex: string): void {
  const temporary = join(keysDir, `.tmp-agent-url-${process.pid}-${randomBytes(8).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", KEY_FILE_MODE);
    writeSync(fd, hex, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(temporary, KEY_FILE_MODE);
    try {
      linkSync(temporary, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw unavailable();
      // Another process published its key first; the winner is loaded below.
      return;
    }
    const dirFd = openSync(keysDir, "r");
    try {
      fsyncSync(dirFd);
    } catch {
      // Directory fsync is not supported everywhere; the link is durable.
    } finally {
      closeSync(dirFd);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the constant error surface.
      }
    }
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Keep the constant error surface.
    }
  }
}

/** Load the existing key, or publish a fresh one on first link creation. */
export function loadOrCreateAgentUrlKey(dataDir: string): Buffer {
  const keyPath = agentUrlKeyPath(dataDir);
  if (existsSync(keyPath)) return readAgentUrlKey(dataDir);
  const keysDir = ensureKeysDir(dataDir);
  if (existsSync(keyPath)) return readAgentUrlKey(dataDir);
  const hex = randomBytes(KEY_BYTES).toString("hex");
  publishKeyAtomically(keysDir, keyPath, hex);
  return readAgentUrlKey(dataDir);
}

/** Deterministic per-link secret; the id must be the stored row id. */
export function deriveAgentUrlSecret(key: Buffer, id: string): string {
  if (key.length !== KEY_BYTES) throw unavailable();
  return `${AGENT_URL_SECRET_PREFIX}${createHmac("sha256", key).update(id, "utf8").digest("base64url")}`;
}

/** Normalize any http(s) base URL so the path is exactly `/mcp`. */
export function normalizeMcpBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new AppError(ERROR_CODES.usage, "--base-url must be an http(s) URL");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.host === "" || parsed.username !== "" || parsed.password !== "") {
    throw new AppError(ERROR_CODES.usage, "--base-url must be an http(s) URL without credentials");
  }
  return `${parsed.origin}/mcp`;
}

export function mcpUrlFor(secret: string, baseUrl: string): string {
  return `${normalizeMcpBaseUrl(baseUrl)}?access=${encodeURIComponent(secret)}`;
}

export interface UrlLinkInput {
  name: string;
  capabilities: readonly string[];
  expiresInDays?: number;
}

/** Lifecycle of `agent connect` capability URLs over the shared `agent_tokens` table. */
export class AgentUrlLinkStore {
  private readonly db: Database;
  private readonly dataDir: string;
  private readonly now: () => Date;

  constructor(db: Database, dataDir: string, now: () => Date = () => new Date()) {
    this.db = db;
    this.dataDir = dataDir;
    this.now = now;
  }

  /** Derive the secret from a fresh row id; only its SHA-256 hash is stored. */
  createUrlLink(input: UrlLinkInput): { record: AgentTokenRecord; secret: string } {
    const name = validateAgentTokenName(input.name);
    const capabilities = validateAgentCapabilities(input.capabilities);
    const expiresAt = expiryFromDays(input.expiresInDays, this.now());
    const key = loadOrCreateAgentUrlKey(this.dataDir);
    const id = generateAgentTokenId();
    const secret = deriveAgentUrlSecret(key, id);
    const createdAt = this.now().toISOString();
    this.db
      .prepare(
        "INSERT INTO agent_tokens (id, token_hash, name, capabilities_json, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?, ?, 'url')",
      )
      .run(id, hashAgentToken(secret), name, JSON.stringify(capabilities), createdAt, expiresAt);
    const record = this.getUrlLink(id);
    if (record === null) throw new Error("agent connect link insert vanished");
    return { record, secret };
  }

  /** Newest first; never includes the hash or the secret. */
  listUrlLinks(): AgentTokenRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_tokens WHERE kind = 'url' ORDER BY created_at DESC, id DESC")
      .all() as Record<string, unknown>[];
    return rows.map(mapAgentTokenRecord);
  }

  getUrlLink(id: string): AgentTokenRecord | null {
    const row = this.db.prepare("SELECT * FROM agent_tokens WHERE id = ? AND kind = 'url'").get(id) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? null : mapAgentTokenRecord(row);
  }

  /** Hard revocation; idempotent. Returns whether a URL link with this id exists. */
  revokeUrlLink(id: string): boolean {
    const result = this.db
      .prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND kind = 'url' AND revoked_at IS NULL")
      .run(this.now().toISOString(), id);
    return Number(result.changes) > 0 || this.getUrlLink(id) !== null;
  }

  /** Recreate the copyable URL from the local key; fails closed if it is missing. */
  urlFor(record: { id: string }, baseUrl: string): string {
    return mcpUrlFor(deriveAgentUrlSecret(readAgentUrlKey(this.dataDir), record.id), baseUrl);
  }
}

/** Non-secret status derived from the stored timestamps. */
export function urlLinkStatus(record: AgentTokenRecord, now: Date = new Date()): "active" | "revoked" | "expired" {
  if (record.revokedAt !== null) return "revoked";
  if (record.expiresAt !== null && now.getTime() >= Date.parse(record.expiresAt)) return "expired";
  return "active";
}
