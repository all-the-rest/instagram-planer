import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Tunnel boundary. The parent owns the tunnel identity and the route; the
 * image child never sees an SDK, token or profile. No route name, URL or
 * identity is written to the repository: routes live per connection in memory.
 * The OAuth callback deliberately reuses one fixed route on the persistent
 * profile so an externally registered redirect URI stays stable; a route name
 * is never authentication (the OAuth state is).
 */

const DEFAULT_SPECIFIER = "@opentunnel/client";
const PROFILE = "instagram-planer";
const ROUTE_PATTERN = /^igp-[0-9a-f]{16}$/;

/**
 * Fixed route for the OAuth callback tunnel. Meta matches redirect URIs
 * exactly, so this label (together with the profile's persistent hostname)
 * keeps the public callback URL stable across runs.
 */
export const OAUTH_ROUTE = "igplan-oauth";

/** The random per-job label, or the fixed OAuth label (never a foreign name). */
export function isValidRouteName(name: string): boolean {
  return name === OAUTH_ROUTE || ROUTE_PATTERN.test(name);
}

/** One lowercase DNS label, generated per job and never persisted. */
export function newRouteName(): string {
  return `igp-${randomBytes(8).toString("hex")}`;
}

export interface TunnelConnectArgs {
  routeName: string;
  localPort: number;
  signal?: AbortSignal;
}

export interface TunnelConnection {
  urls: Record<string, string>;
  close(): Promise<void>;
}

export interface TunnelProvider {
  connect(args: TunnelConnectArgs): Promise<TunnelConnection>;
}

/** Local test provider: the "public" URL points straight at loopback. */
export class SimulatedTunnelProvider implements TunnelProvider {
  async connect(args: TunnelConnectArgs): Promise<TunnelConnection> {
    return {
      urls: { [args.routeName]: `http://127.0.0.1:${args.localPort}` },
      close: async () => {},
    };
  }
}

/** Public HTTPS callback URL for a route, validated before use or printing. */
export function tunnelCallbackUrl(base: string | undefined, path: string): string {
  if (base === undefined || base === "") {
    throw new AppError(ERROR_CODES.unavailable, "opentunnel did not return a url for the oauth route");
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    throw new AppError(ERROR_CODES.unavailable, "opentunnel returned an invalid url for the oauth route");
  }
  if (baseUrl.protocol !== "https:" || baseUrl.username !== "" || baseUrl.password !== "") {
    throw new AppError(ERROR_CODES.unavailable, "opentunnel returned an unusable url for the oauth route");
  }
  const url = new URL(path, baseUrl);
  // A protocol-relative path must not replace the tunnel host.
  if (url.host !== baseUrl.host || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new AppError(ERROR_CODES.unavailable, "opentunnel returned an unusable url for the oauth route");
  }
  // The callback is printed for one-time Meta registration, so it must be a
  // public DNS host: IP literals (and loopback aliases) can resolve to
  // loopback and are never a tunnel route.
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".") || isIP(host) !== 0) {
    throw new AppError(ERROR_CODES.unavailable, "opentunnel returned a non-public url for the oauth route");
  }
  return url.toString();
}

export interface OAuthTunnel {
  redirectUri: string;
  close(): Promise<void>;
}

/**
 * Open the OAuth callback route and return its validated public URL. The
 * connection is closed if the URL is unusable, so a caller never holds a
 * route it cannot redirect to.
 */
export async function openOAuthTunnel(
  provider: TunnelProvider,
  options: { localPort: number; path: string; routeName?: string; signal?: AbortSignal },
): Promise<OAuthTunnel> {
  const routeName = options.routeName ?? OAUTH_ROUTE;
  if (!isValidRouteName(routeName)) {
    throw new AppError(ERROR_CODES.validation, "invalid route name");
  }
  const connection = await provider.connect({
    routeName,
    localPort: options.localPort,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    const redirectUri = tunnelCallbackUrl(connection.urls[routeName], options.path);
    return { redirectUri, close: () => connection.close() };
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
}

// Structural types only: importing this module must never require the SDK.
// The specifier is a variable so TypeScript cannot create a hard dependency.
interface SdkConnection {
  urls?: unknown;
  close?: () => Promise<void>;
}

interface SdkTunnel {
  connect: (options: Record<string, unknown>) => Promise<SdkConnection>;
  remove?: (options: Record<string, unknown>) => Promise<void>;
}

interface SdkClient {
  tunnel: SdkTunnel;
  dispose?: () => Promise<void>;
}

interface SdkModule {
  create?: (options?: { store?: unknown }) => SdkClient | undefined;
  OpenTunnelStorage?: { xdg?: () => unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unavailable(message: string): AppError {
  return new AppError(ERROR_CODES.unavailable, message);
}

async function loadSdk(specifier: string): Promise<SdkModule> {
  try {
    const module = (await import(specifier)) as SdkModule;
    if (typeof module.create !== "function") throw new Error("SDK has no create()");
    return module;
  } catch {
    throw unavailable(
      "@opentunnel/client is not installed; install it on the operator Mac to enable real tunnelling",
    );
  }
}

/**
 * The promise entrypoint (`@opentunnel/client`) takes `{ store }`, while the
 * effect entrypoint takes `{ storage }`. We use the promise client so no
 * effect types leak into our tsconfig. xdg storage gives the dedicated
 * persistent profile certificate reuse; it never stores a route name.
 */
function createClient(module: SdkModule): SdkClient {
  const storage = module.OpenTunnelStorage;
  const store = storage !== undefined && typeof storage.xdg === "function" ? storage.xdg() : undefined;
  const options: { store?: unknown } = {};
  if (store !== undefined) options.store = store;
  const client = module.create?.(options);
  if (client === undefined || client === null || typeof client.tunnel?.connect !== "function") {
    throw unavailable("opentunnel client is unusable");
  }
  return client;
}

async function disposeClient(client: SdkClient): Promise<void> {
  try {
    if (typeof client.dispose === "function") await client.dispose();
  } catch {
    // Teardown must not turn a stop into an error.
  }
}

async function closeConnection(connection: SdkConnection, client: SdkClient): Promise<void> {
  try {
    if (typeof connection.close === "function") await connection.close();
  } catch {
    // Still dispose the client below.
  }
  await disposeClient(client);
}

export interface OpenTunnelProviderOptions {
  /** Test seam for the missing-SDK path; production always uses the default. */
  specifier?: string;
}

export class OpenTunnelProvider implements TunnelProvider {
  private readonly specifier: string;

  constructor(options: OpenTunnelProviderOptions = {}) {
    this.specifier = options.specifier ?? DEFAULT_SPECIFIER;
  }

  async connect(args: TunnelConnectArgs): Promise<TunnelConnection> {
    if (!isValidRouteName(args.routeName)) {
      throw new AppError(ERROR_CODES.validation, "invalid route name");
    }
    const module = await loadSdk(this.specifier);
    const client = createClient(module);
    const options: Record<string, unknown> = {
      profile: PROFILE,
      routes: { [args.routeName]: `127.0.0.1:${args.localPort}` },
      onRouteConflict: "fail",
    };
    if (args.signal !== undefined) options.signal = args.signal;

    let connection: SdkConnection;
    try {
      connection = await client.tunnel.connect(options);
    } catch {
      await disposeClient(client);
      throw unavailable("opentunnel connect failed");
    }

    const rawUrls = connection.urls;
    const base = isRecord(rawUrls) ? rawUrls[args.routeName] : undefined;
    if (typeof base !== "string" || base === "") {
      await closeConnection(connection, client);
      throw unavailable("opentunnel did not return a public url for the route");
    }
    const urls: Record<string, string> = {};
    if (isRecord(rawUrls)) {
      for (const [name, value] of Object.entries(rawUrls)) {
        if (typeof value === "string") urls[name] = value;
      }
    }
    return {
      urls,
      close: () => closeConnection(connection, client),
    };
  }

  /** Explicit removal of this tool's dedicated profile; never a foreign one. */
  async removeProfile(): Promise<void> {
    await removeProfile({ specifier: this.specifier });
  }
}

export async function removeProfile(options: OpenTunnelProviderOptions = {}): Promise<void> {
  const module = await loadSdk(options.specifier ?? DEFAULT_SPECIFIER);
  const client = createClient(module);
  const remove = client.tunnel.remove;
  if (typeof remove !== "function") {
    await disposeClient(client);
    throw unavailable("installed @opentunnel/client does not expose tunnel.remove");
  }
  try {
    await remove({ profile: PROFILE });
  } finally {
    await disposeClient(client);
  }
}
