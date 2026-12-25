import { createHash, randomBytes } from "node:crypto";
import type { Database } from "../store/db.ts";

/**
 * Server-side session store (#51): one session per person instead of one
 * process-wide token. The cookie carries only the opaque session id; identity
 * and CSRF secret stay on the server. With a SQLite database (#124) sessions
 * survive a server restart/deploy, so an already-open UI keeps its session and
 * CSRF token without another Authentik login.
 */

export interface Session {
  token: string;
  csrf: string;
  /** Proxy-asserted identity, or "operator" for the local single-user mode. */
  identity: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface SessionStoreOptions {
  /** Hard lifetime regardless of activity (default 12 h). */
  absoluteMs?: number;
  /** Idle lifetime (default 30 min). */
  idleMs?: number;
  /** Total sessions kept; least recently seen are evicted first (default 1000). */
  maxSessions?: number;
  /** Sessions per identity; least recently seen are evicted first (default 50). */
  maxPerIdentity?: number;
  /** Optional SQLite backend; without it sessions live only in this process. */
  database?: Database;
  /** Test seam. */
  now?: () => number;
}

interface SessionRow {
  tokenHash: string;
  csrf: string;
  identity: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export const SESSION_LIMITS = {
  absoluteMs: 12 * 60 * 60 * 1000,
  idleMs: 30 * 60 * 1000,
  maxSessions: 1_000,
  maxPerIdentity: 50,
} as const;

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sessionOf(token: string, row: SessionRow): Session {
  return {
    token,
    csrf: row.csrf,
    identity: row.identity,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  };
}

/** One cookie value from a Cookie header; malformed input is just no cookie. */
export function cookieValue(header: string | undefined, name: string): string {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRow>();
  private readonly db: Database | null;
  private readonly absoluteMs: number;
  private readonly idleMs: number;
  private readonly maxSessions: number;
  private readonly maxPerIdentity: number;
  private readonly now: () => number;

  constructor(options: SessionStoreOptions = {}) {
    this.db = options.database ?? null;
    this.absoluteMs = options.absoluteMs ?? SESSION_LIMITS.absoluteMs;
    this.idleMs = options.idleMs ?? SESSION_LIMITS.idleMs;
    this.maxSessions = Math.max(1, options.maxSessions ?? SESSION_LIMITS.maxSessions);
    this.maxPerIdentity = Math.max(1, options.maxPerIdentity ?? SESSION_LIMITS.maxPerIdentity);
    this.now = options.now ?? Date.now;
  }

  private all(): SessionRow[] {
    if (this.db === null) return [...this.sessions.values()];
    return this.db.prepare(
      "SELECT token_hash AS tokenHash, csrf, identity, created_at AS createdAt, " +
      "last_seen_at AS lastSeenAt, expires_at AS expiresAt FROM ui_sessions",
    ).all() as unknown as SessionRow[];
  }

  private find(hash: string): SessionRow | null {
    if (this.db === null) return this.sessions.get(hash) ?? null;
    return (this.db.prepare(
      "SELECT token_hash AS tokenHash, csrf, identity, created_at AS createdAt, " +
      "last_seen_at AS lastSeenAt, expires_at AS expiresAt FROM ui_sessions WHERE token_hash = ?",
    ).get(hash) as unknown as SessionRow | undefined) ?? null;
  }

  private put(row: SessionRow): void {
    if (this.db === null) {
      this.sessions.set(row.tokenHash, row);
      return;
    }
    this.db.prepare(
      "INSERT INTO ui_sessions (token_hash, csrf, identity, created_at, last_seen_at, expires_at) " +
      "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET " +
      "csrf = excluded.csrf, identity = excluded.identity, created_at = excluded.created_at, " +
      "last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at",
    ).run(row.tokenHash, row.csrf, row.identity, row.createdAt, row.lastSeenAt, row.expiresAt);
  }

  private remove(hash: string): void {
    if (this.db === null) {
      this.sessions.delete(hash);
      return;
    }
    this.db.prepare("DELETE FROM ui_sessions WHERE token_hash = ?").run(hash);
  }

  /** Store a session, first sweeping expired ones and enforcing both caps. */
  private insert(token: string, identity: string): Session {
    const at = this.now();
    const row: SessionRow = {
      tokenHash: tokenHash(token),
      csrf: newSecret(),
      identity,
      createdAt: at,
      lastSeenAt: at,
      expiresAt: at + this.absoluteMs,
    };
    this.sweep();
    this.evict((entry) => entry.identity === row.identity, this.maxPerIdentity - 1);
    this.evict(() => true, this.maxSessions - 1);
    this.put(row);
    return sessionOf(token, row);
  }

  private sweep(): void {
    const at = this.now();
    for (const row of this.all()) {
      if (at >= row.expiresAt || at - row.lastSeenAt >= this.idleMs) this.remove(row.tokenHash);
    }
  }

  /** Drop least recently seen matching sessions until at most `keep` remain. */
  private evict(match: (row: SessionRow) => boolean, keep: number): void {
    let count = 0;
    for (const row of this.all()) if (match(row)) count += 1;
    while (count > keep) {
      let oldest: SessionRow | undefined;
      for (const row of this.all()) {
        if (!match(row)) continue;
        if (oldest === undefined || row.lastSeenAt < oldest.lastSeenAt) oldest = row;
      }
      if (oldest === undefined) return;
      this.remove(oldest.tokenHash);
      count -= 1;
    }
  }

  create(identity: string | null): Session {
    return this.insert(newSecret(), identity ?? "operator");
  }

  /** Register an externally fixed token (tests, CLI-provided session). */
  register(token: string, identity: string | null = "operator"): Session {
    return this.insert(token, identity ?? "operator");
  }

  /**
   * Valid session or null; an expired session is removed, not returned.
   * `touch: false` validates without refreshing the idle timer, so a caller can
   * check the identity first and only then count the request as activity.
   */
  get(token: string, options: { touch?: boolean } = {}): Session | null {
    if (token === "") return null;
    const row = this.find(tokenHash(token));
    if (row === null) return null;
    const at = this.now();
    if (at >= row.expiresAt || at - row.lastSeenAt >= this.idleMs) {
      this.remove(row.tokenHash);
      return null;
    }
    if (options.touch !== false) this.touch(token);
    return sessionOf(token, row);
  }

  /** Refresh the idle timer of a session that was already validated. */
  touch(token: string): void {
    const hash = tokenHash(token);
    const row = this.find(hash);
    if (row === null) return;
    row.lastSeenAt = this.now();
    if (this.db !== null) {
      this.db.prepare("UPDATE ui_sessions SET last_seen_at = ? WHERE token_hash = ?").run(
        row.lastSeenAt,
        hash,
      );
    }
  }

  /** Test/debug view; never enumerates tokens in an API response. */
  size(): number {
    if (this.db === null) return this.sessions.size;
    return Number((this.db.prepare("SELECT count(*) AS n FROM ui_sessions").get() as Record<string, unknown>)["n"]);
  }
}
