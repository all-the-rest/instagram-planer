import type { IncomingMessage } from "node:http";

/**
 * Request access for the opt-in reverse-proxy mode (#51).
 *
 * Default: loopback only, Host must be a loopback name.
 * Opt-in: an exact allowlist of public hostnames, plus trusted forwarded
 * headers - but only from a loopback peer (the proxy on this machine).
 * Forwarding headers are never authentication; they only select the effective
 * host/scheme and the proxy-asserted identity.
 */

export interface AccessOptions {
  /** Exact public hostnames (optionally host:port) accepted besides loopback. */
  publicHosts?: readonly string[];
  /** Honour X-Forwarded-* and identity headers, only from a loopback peer. */
  trustProxy?: boolean;
  /** Forward-auth identity header (default: Authentik's username header). */
  identityHeader?: string;
  /** Optional groups header, kept for the later role mapping (#53). */
  groupsHeader?: string;
}

export interface RequestAccess {
  /** Effective host (host:port), normalized; from X-Forwarded-Host only when trusted. */
  host: string;
  /** Scheme the browser used; https only from a trusted X-Forwarded-Proto. */
  secure: boolean;
  /** Effective origin for the Origin/CSRF comparison. */
  origin: string;
  /** Whether the Host (effective) is loopback or on the public allowlist. */
  hostAllowed: boolean;
  /** Whether the request may be served at all (loopback peer + allowed host). */
  allowed: boolean;
  /** Proxy-asserted identity; null unless the proxy is trusted. */
  identity: string | null;
  groups: string[];
  /** True when forwarded headers were honoured (loopback peer + opt-in). */
  trustedProxy: boolean;
}

export const DEFAULT_IDENTITY_HEADER = "x-authentik-username";
export const DEFAULT_GROUPS_HEADER = "x-authentik-groups";

/**
 * Normalize a Host/forwarded value to a bare authority (`host[:port]` or
 * `[v6][:port]`), or "" when it is not one. The URL parser would silently drop
 * userinfo, path or fragment (`evil.example@127.0.0.1`, `127.0.0.1/x`), so such
 * values are rejected before parsing instead of being normalized into a host.
 */
export function normalizeHost(value: string): string {
  const trimmed = value.trim().toLowerCase().replace(/\.$/u, "");
  if (trimmed === "" || /[@/\\?#%\s\u0000-\u001f\u007f]/u.test(trimmed)) return "";
  try {
    const url = new URL(`http://${trimmed}`);
    return url.host.toLowerCase();
  } catch {
    return "";
  }
}

export function hostnameOf(host: string): string {
  const normalized = normalizeHost(host);
  if (normalized === "") return "";
  return new URL(`http://${normalized}`).hostname.toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  const name = hostnameOf(host).replace(/^\[|\]$/gu, "");
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/u, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

/** First comma-separated value, or null when absent or empty. */
function firstHeader(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  return first === "" ? null : first;
}

/** First comma-separated value, keeping "" (present but empty) distinct from absent. */
function firstValue(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null) return null;
  return raw.split(",")[0]?.trim() ?? "";
}

/**
 * A single-valued header. Duplicate headers arrive comma-joined, so a comma
 * means the proxy appended to a client-supplied value; the first value would
 * then be the client's choice. Such a header is treated as no identity.
 */
function singleHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.length === 1 ? singleHeader(value[0]) : null;
  if (value === undefined || value.includes(",")) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function allValues(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).flatMap((entry) => entry.split(/[|,]/u));
}

export function resolveRequestAccess(req: IncomingMessage, options: AccessOptions = {}): RequestAccess {
  const peerLoopback = isLoopbackAddress(req.socket?.remoteAddress);
  const publicHosts = new Set((options.publicHosts ?? []).map(normalizeHost).filter((host) => host !== ""));
  const trust = options.trustProxy === true && peerLoopback;
  const identityHeader = (options.identityHeader ?? DEFAULT_IDENTITY_HEADER).toLowerCase();
  const groupsHeader = (options.groupsHeader ?? DEFAULT_GROUPS_HEADER).toLowerCase();

  const rawHost = normalizeHost(String(req.headers.host ?? ""));
  const forwardedHostValue = trust ? firstValue(req.headers["x-forwarded-host"]) : null;
  const forwardedHost = forwardedHostValue === null ? null : normalizeHost(forwardedHostValue);
  // A present-but-empty forwarded host is invalid, not "fall back to Host".
  const host = forwardedHost === null ? rawHost : forwardedHost;
  const forwardedProto = trust ? firstHeader(req.headers["x-forwarded-proto"])?.toLowerCase() : null;
  const secure = forwardedProto === "https";

  const hostAllowed = host !== "" && (isLoopbackHost(host) || publicHosts.has(host));
  const identity = trust ? singleHeader(req.headers[identityHeader]) : null;
  // Any proxy header - even a malformed one - marks the request as proxied, so
  // it can never receive the local operator session.
  const sawProxyHeaders = trust && (
    req.headers["x-forwarded-host"] !== undefined
    || req.headers["x-forwarded-proto"] !== undefined
    || req.headers["x-forwarded-for"] !== undefined
    || req.headers["x-real-ip"] !== undefined
    || req.headers["forwarded"] !== undefined
    || req.headers[identityHeader] !== undefined
  );

  return {
    host,
    secure,
    origin: `${secure ? "https" : "http"}://${host}`,
    hostAllowed,
    // A non-loopback peer can never be the local proxy; reject it even when
    // its Host header claims a loopback or allowlisted name.
    allowed: peerLoopback && hostAllowed,
    identity,
    groups: allValues(trust ? req.headers[groupsHeader] : undefined)
      .map((entry) => entry.trim())
      .filter(Boolean),
    trustedProxy: sawProxyHeaders,
  };
}
