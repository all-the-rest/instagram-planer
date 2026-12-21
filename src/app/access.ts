import type { IncomingMessage } from "node:http";
import { roleForGroups, type Role } from "./roles.ts";

/**
 * Request access for the opt-in reverse-proxy mode (#51).
 *
 * Default: local peers only (loopback TCP or a Unix-domain socket, #86), Host
 * must be a loopback name.
 * Opt-in: an exact allowlist of public hostnames, plus trusted forwarded
 * headers - but only from a local peer (the proxy on this machine).
 * Forwarding headers are never authentication; they only select the effective
 * host/scheme and the proxy-asserted identity.
 */

export interface AccessOptions {
  /** Exact public hostnames (optionally host:port) accepted besides loopback. */
  publicHosts?: readonly string[];
  /** Honour X-Forwarded-* and identity headers, only from a local peer (loopback or Unix socket). */
  trustProxy?: boolean;
  /** Forward-auth identity header (default: Authentik's username header). */
  identityHeader?: string;
  /** Optional groups header, read per request for the role mapping (#53). */
  groupsHeader?: string;
  /** Group-to-role mapping (#53); read at server start, empty = all viewers. */
  roleMap?: ReadonlyMap<string, Role>;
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
  /** Whether the request may be served at all (local peer + allowed host). */
  allowed: boolean;
  /** Proxy-asserted identity; null unless the proxy is trusted. */
  identity: string | null;
  groups: string[];
  /**
   * Human role resolved for this request (#53): the highest mapped group role,
   * `operator` for the local single-operator mode, null when a proxied request
   * asserts no identity. Never stored in the session.
   */
  role: Role | null;
  /** True when forwarded headers were honoured (local peer + opt-in). */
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

/** The socket facts needed to classify the peer; TCP sockets always carry an address. */
export interface PeerSocket {
  remoteAddress?: string | undefined;
  remoteFamily?: string | undefined;
}

/**
 * A peer is local when it is loopback or has no IP address at all (#86).
 * Unix-domain sockets (and other local IPC transports) report neither a
 * remote address nor a family; reaching one already requires local access to
 * the socket file, so it is host-local like loopback - never remote.
 */
export function isLocalPeer(socket: PeerSocket | undefined): boolean {
  if (socket === undefined) return false;
  if (isLoopbackAddress(socket.remoteAddress)) return true;
  return socket.remoteAddress === undefined && socket.remoteFamily === undefined;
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
  const peerLocal = isLocalPeer(req.socket);
  const publicHosts = new Set((options.publicHosts ?? []).map(normalizeHost).filter((host) => host !== ""));
  const trust = options.trustProxy === true && peerLocal;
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

  const groups = allValues(trust ? req.headers[groupsHeader] : undefined)
    .map((entry) => entry.trim())
    .filter(Boolean);
  // Resolved from THIS request's groups, never from groups captured in the
  // session: a demoted subject loses the role on the next request. A request
  // with no proxy headers is the local operator; a proxied one without an
  // asserted identity has no role at all.
  const role: Role | null = !sawProxyHeaders
    ? "operator"
    : identity === null ? null : roleForGroups(groups, options.roleMap ?? new Map());

  return {
    host,
    secure,
    origin: `${secure ? "https" : "http"}://${host}`,
    hostAllowed,
    // A non-local peer can never be the local proxy; reject it even when its
    // Host header claims a loopback or allowlisted name.
    allowed: peerLocal && hostAllowed,
    identity,
    groups,
    role,
    trustedProxy: sawProxyHeaders,
  };
}
