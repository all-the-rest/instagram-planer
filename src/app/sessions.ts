import { randomBytes } from "node:crypto";

/**
 * Server-side session store (#51): one session per person instead of one
 * process-wide token. The cookie carries only the opaque session id; identity
 * and CSRF secret stay on the server.
 */

export interface Session {
  token: string;
  csrf: string;
  /** Proxy-asserted identity, or "operator" for the local single-user mode. */
  identity: string;
  groups: string[];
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
  /** Test seam. */
  now?: () => number;
}

interface StoredSession extends Session {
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
  private readonly sessions = new Map<string, StoredSession>();
  private readonly absoluteMs: number;
  private readonly idleMs: number;
  private readonly maxSessions: number;
  private readonly maxPerIdentity: number;
  private readonly now: () => number;

  constructor(options: SessionStoreOptions = {}) {
    this.absoluteMs = options.absoluteMs ?? SESSION_LIMITS.absoluteMs;
    this.idleMs = options.idleMs ?? SESSION_LIMITS.idleMs;
    this.maxSessions = Math.max(1, options.maxSessions ?? SESSION_LIMITS.maxSessions);
    this.maxPerIdentity = Math.max(1, options.maxPerIdentity ?? SESSION_LIMITS.maxPerIdentity);
    this.now = options.now ?? Date.now;
  }

  /** Store a session, first sweeping expired ones and enforcing both caps. */
  private insert(session: StoredSession): Session {
    this.sweep();
    this.evict((entry) => entry.identity === session.identity, this.maxPerIdentity - 1);
    this.evict(() => true, this.maxSessions - 1);
    this.sessions.set(session.token, session);
    return session;
  }

  private sweep(): void {
    const at = this.now();
    for (const [token, session] of this.sessions) {
      if (at >= session.expiresAt || at - session.lastSeenAt >= this.idleMs) this.sessions.delete(token);
    }
  }

  /** Drop least recently seen matching sessions until at most `keep` remain. */
  private evict(match: (session: StoredSession) => boolean, keep: number): void {
    let count = 0;
    for (const session of this.sessions.values()) if (match(session)) count += 1;
    while (count > keep) {
      let oldest: StoredSession | undefined;
      for (const session of this.sessions.values()) {
        if (!match(session)) continue;
        if (oldest === undefined || session.lastSeenAt < oldest.lastSeenAt) oldest = session;
      }
      if (oldest === undefined) return;
      this.sessions.delete(oldest.token);
      count -= 1;
    }
  }

  create(identity: string | null, groups: string[] = []): Session {
    const at = this.now();
    return this.insert({
      token: newSecret(),
      csrf: newSecret(),
      identity: identity ?? "operator",
      groups: [...groups],
      createdAt: at,
      lastSeenAt: at,
      expiresAt: at + this.absoluteMs,
    });
  }

  /** Register an externally fixed token (tests, CLI-provided session). */
  register(token: string, identity: string | null = "operator", groups: string[] = []): Session {
    const at = this.now();
    return this.insert({
      token,
      csrf: newSecret(),
      identity: identity ?? "operator",
      groups: [...groups],
      createdAt: at,
      lastSeenAt: at,
      expiresAt: at + this.absoluteMs,
    });
  }

  /**
   * Valid session or null; an expired session is removed, not returned.
   * `touch: false` validates without refreshing the idle timer, so a caller can
   * check the identity first and only then count the request as activity.
   */
  get(token: string, options: { touch?: boolean } = {}): Session | null {
    if (token === "") return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    const at = this.now();
    if (at >= session.expiresAt || at - session.lastSeenAt >= this.idleMs) {
      this.sessions.delete(token);
      return null;
    }
    if (options.touch !== false) session.lastSeenAt = at;
    return session;
  }

  /** Refresh the idle timer of a session that was already validated. */
  touch(token: string): void {
    const session = this.sessions.get(token);
    if (session) session.lastSeenAt = this.now();
  }

  /** Test/debug view; never enumerates tokens in an API response. */
  size(): number {
    return this.sessions.size;
  }
}
