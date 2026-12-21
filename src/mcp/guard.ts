/**
 * In-memory abuse limits for the MCP endpoint (#66).
 *
 * Two independent limits, both bounded so a flood of unique tokens or source
 * addresses cannot grow the process without end:
 * - per token: a fixed window (default 60 requests per minute) -> 429 with
 *   `Retry-After`;
 * - per source address: fail2ban-style lockout after repeated invalid
 *   credentials (default 10 failures in 5 minutes -> blocked for 5 minutes).
 *
 * The state is intentionally not persisted: a restart clears counters and
 * blocks. That is a rate limit, not an authorization decision - revocation and
 * expiry are checked against the database on every request.
 */

export interface McpGuardOptions {
  /** Requests allowed per token and window. */
  tokenLimit?: number;
  tokenWindowMs?: number;
  /** Invalid credentials per source before the source is blocked. */
  failureLimit?: number;
  failureWindowMs?: number;
  blockMs?: number;
  /** Hard cap per map; the oldest entry is evicted first. */
  maxEntries?: number;
  /** Test seam; defaults to the wall clock. */
  now?: () => number;
}

export type McpGuardDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

interface WindowEntry {
  windowStart: number;
  count: number;
}

interface SourceEntry {
  failures: number[];
  blockedUntil: number;
}

const ALLOWED: McpGuardDecision = { allowed: true };

function retryAfter(untilMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
}

/**
 * Normalize the peer address to the form used as map key. `::ffff:127.0.0.1`
 * and `127.0.0.1` are the same source; a missing address is its own bucket.
 * Forwarded headers are deliberately never consulted here - a client value
 * must not select or reset a lockout bucket. A Unix-socket peer has no
 * address, so all socket clients share the `unknown` bucket: deliberate
 * over-throttling, documented in docs/security-model.md.
 */
export function normalizeSourceAddress(address: string | undefined): string {
  if (address === undefined || address === "") return "unknown";
  return address.replace(/^::ffff:/iu, "");
}

export class McpGuard {
  private readonly tokenLimit: number;
  private readonly tokenWindowMs: number;
  private readonly failureLimit: number;
  private readonly failureWindowMs: number;
  private readonly blockMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly tokens = new Map<string, WindowEntry>();
  private readonly sources = new Map<string, SourceEntry>();

  constructor(options: McpGuardOptions = {}) {
    this.tokenLimit = options.tokenLimit ?? 60;
    this.tokenWindowMs = options.tokenWindowMs ?? 60_000;
    this.failureLimit = options.failureLimit ?? 10;
    this.failureWindowMs = options.failureWindowMs ?? 5 * 60_000;
    this.blockMs = options.blockMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 4096;
    this.now = options.now ?? Date.now;
  }

  /** Call before any credential lookup so a blocked source stays uniform. */
  checkSource(source: string): McpGuardDecision {
    const entry = this.sources.get(source);
    if (entry === undefined) return ALLOWED;
    const nowMs = this.now();
    if (entry.blockedUntil > nowMs) {
      return { allowed: false, retryAfterSeconds: retryAfter(entry.blockedUntil, nowMs) };
    }
    if (entry.blockedUntil !== 0) this.sources.delete(source);
    return ALLOWED;
  }

  /** One failed guess; the attempt that reaches the limit blocks the source. */
  recordFailure(source: string): void {
    const nowMs = this.now();
    const entry = this.sources.get(source) ?? { failures: [], blockedUntil: 0 };
    entry.failures = entry.failures.filter((at) => nowMs - at < this.failureWindowMs);
    entry.failures.push(nowMs);
    if (entry.failures.length >= this.failureLimit) {
      entry.blockedUntil = nowMs + this.blockMs;
      entry.failures = [];
    }
    // Re-insert so eviction treats the entry as recent.
    this.sources.delete(source);
    this.sources.set(source, entry);
    this.bound(this.sources);
  }

  /** A valid credential clears this source's failure history. */
  recordSuccess(source: string): void {
    this.sources.delete(source);
  }

  /** Fixed window per token; counts every authenticated MCP request. */
  checkToken(tokenId: string): McpGuardDecision {
    const nowMs = this.now();
    let entry = this.tokens.get(tokenId);
    if (entry === undefined || nowMs - entry.windowStart >= this.tokenWindowMs) {
      entry = { windowStart: nowMs, count: 0 };
    }
    entry.count++;
    this.tokens.set(tokenId, entry);
    this.bound(this.tokens);
    if (entry.count > this.tokenLimit) {
      return { allowed: false, retryAfterSeconds: retryAfter(entry.windowStart + this.tokenWindowMs, nowMs) };
    }
    return ALLOWED;
  }

  /** Diagnostic sizes only (tests assert the maps stay bounded). */
  sizes(): { tokens: number; sources: number } {
    return { tokens: this.tokens.size, sources: this.sources.size };
  }

  private bound<K, V>(map: Map<K, V>): void {
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;
      map.delete(oldest);
    }
  }
}
