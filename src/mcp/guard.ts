import { isIP } from "node:net";

/**
 * In-memory abuse limits for the MCP endpoint (#66).
 *
 * Two independent limits, both bounded so a flood of unique tokens or source
 * addresses cannot grow the process without end:
 * - per token: a fixed window (default 60 requests per minute) -> 429 with
 *   `Retry-After`;
 * - per source address: fail2ban-style lockout after repeated invalid
 *   credentials (default 10 failures in 5 minutes -> blocked for 5 minutes).
 *   A successful credential does not erase the failure history: otherwise a
 *   caller holding one valid token could interleave bad guesses forever and
 *   never reach the limit. Failures age out of the window instead.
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

/** Canonical key for every loopback spelling; 127.0.0.0/8 is all loopback. */
const LOOPBACK_KEY = "127.0.0.1";

function ipv4Bytes(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => Number(part));
  return bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255) ? bytes : null;
}

function ipv4Text(bytes: readonly number[]): string {
  return bytes.join(".");
}

/** Decompose a valid IPv6 text form into its 16 bytes (zone id ignored). */
function ipv6Bytes(input: string): number[] | null {
  const address = input.split("%")[0] ?? input;
  const pieces = address.split("::");
  if (pieces.length > 2) return null;
  const parseSection = (text: string): number[] | null => {
    if (text === "") return [];
    const words: number[] = [];
    const groups = text.split(":");
    for (const [index, group] of groups.entries()) {
      if (group.includes(".")) {
        // An embedded IPv4 address is only valid as the last group.
        if (index !== groups.length - 1) return null;
        const bytes = ipv4Bytes(group);
        if (bytes === null) return null;
        words.push(((bytes[0] as number) << 8) | (bytes[1] as number));
        words.push(((bytes[2] as number) << 8) | (bytes[3] as number));
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return null;
      words.push(Number.parseInt(group, 16));
    }
    return words;
  };
  const head = parseSection(pieces[0] ?? "");
  const tail = pieces.length === 2 ? parseSection(pieces[1] ?? "") : [];
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  // "::" must stand for at least one group; without it the count must be exact.
  if (pieces.length === 2 ? missing < 1 : missing !== 0) return null;
  const words = [...head, ...Array<number>(missing).fill(0), ...tail];
  return words.flatMap((word) => [word >> 8, word & 0xff]);
}

function isIpv4Loopback(bytes: readonly number[]): boolean {
  return bytes.length === 4 && bytes[0] === 127;
}

function isIpv6Loopback(bytes: readonly number[]): boolean {
  return bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
}

/**
 * The IPv4 address embedded in an IPv4-mapped (`::ffff:a.b.c.d`), -compatible
 * (`::a.b.c.d`) or -translated (`::ffff:0:a.b.c.d`) IPv6 form. `mapped` marks
 * the standard dual-stack form, which is the same source as the plain IPv4
 * peer.
 */
function embeddedIpv4(bytes: readonly number[]): { bytes: number[]; mapped: boolean } | null {
  const prefix = bytes.slice(0, 12);
  const zeros = prefix.every((byte) => byte === 0);
  const mapped = prefix.slice(0, 10).every((byte) => byte === 0) && prefix[10] === 0xff && prefix[11] === 0xff;
  const translated = prefix.slice(0, 8).every((byte) => byte === 0)
    && prefix[8] === 0xff && prefix[9] === 0xff && prefix[10] === 0 && prefix[11] === 0;
  if (mapped) return { bytes: bytes.slice(12), mapped: true };
  if (zeros || translated) return { bytes: bytes.slice(12), mapped: false };
  return null;
}

/**
 * Normalize the peer address to the form used as map key. Every loopback
 * spelling is one source: the whole `127.0.0.0/8` (RFC 1122), `::1` in any
 * written form, and the IPv4-mapped/compatible/translated forms whose embedded
 * address is loopback all map to `127.0.0.1`, so a proxy cannot pick a fresh
 * lockout bucket by switching address family or notation. Non-loopback
 * IPv4-mapped peers share the bucket of their IPv4 address. A missing address
 * is its own bucket. Forwarded headers are deliberately never consulted here -
 * a client value must not select or reset a lockout bucket. A Unix-socket peer
 * has no address, so all socket clients share the `unknown` bucket: deliberate
 * over-throttling, documented in docs/security-model.md.
 */
export function normalizeSourceAddress(address: string | undefined): string {
  if (address === undefined || address === "") return "unknown";
  const family = isIP(address);
  if (family === 4) {
    const bytes = ipv4Bytes(address);
    return bytes !== null && isIpv4Loopback(bytes) ? LOOPBACK_KEY : address;
  }
  if (family === 6) {
    const bytes = ipv6Bytes(address);
    if (bytes === null) return address;
    if (isIpv6Loopback(bytes)) return LOOPBACK_KEY;
    const embedded = embeddedIpv4(bytes);
    if (embedded !== null) {
      if (isIpv4Loopback(embedded.bytes)) return LOOPBACK_KEY;
      if (embedded.mapped) return ipv4Text(embedded.bytes);
    }
    return address;
  }
  return address;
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

  /**
   * A valid credential deliberately does NOT clear this source's failure
   * history: an attacker who holds one valid token could otherwise interleave
   * guesses with successes and never reach the limit. Failures expire with the
   * failure window on the next recorded failure.
   */
  recordSuccess(source: string): void {
    const entry = this.sources.get(source);
    if (entry === undefined) return;
    // Keep the entry (and thus the failures) but treat it as recently used.
    this.sources.delete(source);
    this.sources.set(source, entry);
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
