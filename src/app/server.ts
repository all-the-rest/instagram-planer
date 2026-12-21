import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { chmodSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import type { Repository } from "../store/repository.ts";
import type { TokenStore } from "../accounts/token-store.ts";
import { renderIndex } from "./ui.ts";
import { APP_ICON_SVG, WEB_MANIFEST } from "./pwa.ts";
import { AccountOAuthFlow, type AccountOAuthSettings } from "./oauth-flow.ts";
import { handleApiRequest, type AgentToken } from "./routes.ts";
import { isLoopbackHost as accessIsLoopbackHost, resolveRequestAccess, type AccessOptions, type RequestAccess } from "./access.ts";
import { SESSION_LIMITS, SessionStore, cookieValue } from "./sessions.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import { McpGuard } from "../mcp/guard.ts";
import type { AgentTokenStore } from "../agent/tokens.ts";
import type { EligibilityPlugin } from "../policy/contract.ts";

export interface AppServerOptions {
  config: AppConfig;
  /** When present, the local draft/archive API is served. */
  repo?: Repository;
  /** Host is always loopback; the control server is never tunnelled. */
  host?: string;
  port?: number;
  /**
   * Unix-domain socket path (#86); when set it replaces the TCP listener.
   * The socket is created with mode 0660 after a 0077 umask, so only the
   * serving user and its group can connect (docs/security-model.md).
   */
  unixSocket?: string;
  /** Fixed token for tests; otherwise one is generated per server start. */
  sessionToken?: string;
  /** Operator-issued capability tokens for the agent (never for the human UI). */
  agentTokens?: Map<string, AgentToken>;
  /** Persistent agent tokens (#66) from SQLite; resolved after the env map. */
  agentTokenStore?: AgentTokenStore;
  /** Test seam; otherwise one throttle/lockout guard per server. */
  mcpGuard?: McpGuard;
  /** Meta Graph access for archive sync (only when credentials exist). */
  graph?: GraphClient;
  igUserId?: string;
  accountId?: string;
  /** Secure token storage for account connect/disconnect (#36). */
  tokenStore?: TokenStore;
  /** OAuth app credentials and redirect settings from the serve environment. */
  oauth?: AccountOAuthSettings;
  /** Opt-in reverse-proxy mode (#51); absent = loopback-only as before. */
  access?: AccessOptions;
  /** Test seam; otherwise one store per server. */
  sessions?: SessionStore;
  /** Upload policy (#52); absent = the upload route answers "not configured". */
  upload?: { plugin: EligibilityPlugin; maxBytes?: number };
}

export interface RunningAppServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

interface Route {
  method: "GET" | "POST";
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse, access: RequestAccess) => void | Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

/**
 * Minimal loopback control server. Even though the human needs no login,
 * requests must come with a loopback Host header and only same-origin
 * browser requests are allowed to mutate state later (capability checks are
 * added with the agent API).
 */
export function createAppServer(options: AppServerOptions): RunningAppServer {
  const sessions = options.sessions ?? new SessionStore();
  // Local single-operator fallback: the former process-wide token, now one
  // session among many. It expires and can be evicted like any other session,
  // so it is recreated on demand instead of handing out a dead token forever.
  let localSession = options.sessionToken ? sessions.register(options.sessionToken) : sessions.create(null);
  const currentLocalSession = () => {
    const existing = sessions.get(localSession.token);
    if (existing !== null) return existing;
    localSession = options.sessionToken ? sessions.register(options.sessionToken) : sessions.create(null);
    return localSession;
  };
  const accessOptions = options.access ?? {};
  // One background login flow per server; without oauth settings it only
  // answers "disabled" (the UI shows the terminal fallback).
  const accountOAuth = options.repo !== undefined && options.tokenStore !== undefined
    ? new AccountOAuthFlow({
      repo: options.repo,
      tokenStore: options.tokenStore,
      ...(options.oauth === undefined ? {} : { settings: options.oauth }),
    })
    : undefined;
  // One guard per server: the throttle/lockout state must not leak between
  // server instances (tests, or a restart that intentionally clears it).
  const mcpGuard = options.mcpGuard ?? new McpGuard();
  const routes: Route[] = [
    {
      method: "GET",
      path: "/",
      handler: (req, res, access) => {
        const existing = sessions.get(cookieValue(req.headers.cookie, "igplan_session"), { touch: false });
        let session = existing;
        if (access.identity !== null) {
          // A session is bound to one proxy identity. A different identity
          // never inherits it: a fresh session is issued instead, and the
          // other identity's session is left untouched (no logout by probe).
          if (session === null || session.identity !== access.identity) {
            session = sessions.create(access.identity);
          }
        } else if (access.trustedProxy) {
          // A request that came through the proxy must assert an identity;
          // it never falls back to the local operator session.
          session = null;
        } else if (session === null && access.hostAllowed && accessIsLoopbackHost(access.host)) {
          session = currentLocalSession();
        }
        if (session === null) {
          sendJson(res, 401, { error: { code: "unauthorized", message: "proxy identity required" } });
          return;
        }
        // Only a request that passed the identity resolution counts as activity.
        sessions.touch(session.token);
        const html = renderIndex({ csrfToken: session.csrf, role: access.role ?? "viewer", identity: session.identity });
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          "cache-control": "no-store",
          "set-cookie": `igplan_session=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_LIMITS.absoluteMs / 1000)}${access.secure ? "; Secure" : ""}`,
        });
        res.end(html);
      },
    },
    {
      // Browsers still probe /favicon.ico even when the document links an
      // icon; answer it so the console stays free of 404 noise. The actual
      // icon is the inline data URI in the document head.
      method: "GET",
      path: "/favicon.ico",
      handler: (_req, res) => {
        res.writeHead(204, { "cache-control": "max-age=86400" });
        res.end();
      },
    },
    {
      // Installable PWA shell (#70). Public static metadata only - no asset
      // data, no API response and nothing private ever reaches these routes.
      method: "GET",
      path: "/manifest.webmanifest",
      handler: (_req, res) => {
        const payload = JSON.stringify(WEB_MANIFEST);
        res.writeHead(200, {
          "content-type": "application/manifest+json; charset=utf-8",
          "content-length": Buffer.byteLength(payload),
          "cache-control": "no-cache",
        });
        res.end(payload);
      },
    },
    {
      method: "GET",
      path: "/icon.svg",
      handler: (_req, res) => {
        res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "content-length": Buffer.byteLength(APP_ICON_SVG),
          "cache-control": "max-age=86400",
        });
        res.end(APP_ICON_SVG);
      },
    },
    {
      method: "GET",
      path: "/api/health",
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true });
      },
    },
  ];

  const server = createServer((req, res) => {
    const access = resolveRequestAccess(req, accessOptions);
    if (!access.allowed) {
      sendJson(res, 421, { error: { code: "validation", message: "unexpected host" } });
      return;
    }
    let url: URL;
    try {
      // The Host is validated above, but never let a malformed authority crash
      // the handler (or hang the request) with a thrown Invalid URL.
      url = new URL(req.url ?? "/", access.origin);
    } catch {
      sendJson(res, 400, { error: { code: "validation", message: "malformed request target" } });
      return;
    }
    if (url.pathname === "/mcp") {
      void handleMcpRequest(req, res, {
        ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
        ...(options.agentTokenStore === undefined ? {} : { agentTokenStore: options.agentTokenStore }),
        access,
        // The MCP adapter forwards tool calls back to this same server: over
        // the Unix socket when we serve one, otherwise over the loopback port.
        agentApi: options.unixSocket === undefined
          ? { port: req.socket.localPort ?? 0 }
          : { socketPath: options.unixSocket },
        guard: mcpGuard,
        ...(options.repo === undefined ? {} : {
          // One non-secret row per tools/call: token id, tool, capability and
          // result. Arguments and tool output never reach the audit trail.
          audit: (event) => {
            options.repo?.appendAuditEvent({
              actorKind: "agent",
              actorSubject: `agent:${event.tokenId.slice(0, 12)}`,
              actorRole: event.capabilities.join("+") || "agent",
              action: "mcp.tools/call",
              targetKind: "mcp_tool",
              targetId: event.tool,
              outcome: event.outcome,
              detail: { capability: event.capability, result: event.result },
            });
          },
        }),
      }).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
        else res.destroy();
      });
      return;
    }
    if (url.pathname.startsWith("/api/v1/") && options.repo) {
      void handleApiRequest(req, res, url, {
        repo: options.repo,
        config: options.config,
        sessions,
        access,
        ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
        ...(options.agentTokenStore === undefined ? {} : { agentTokenStore: options.agentTokenStore }),
        ...(options.graph === undefined ? {} : { graph: options.graph }),
        ...(options.igUserId === undefined ? {} : { igUserId: options.igUserId }),
        ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
        ...(options.tokenStore === undefined ? {} : { tokenStore: options.tokenStore }),
        ...(accountOAuth === undefined ? {} : { accountOAuth }),
        ...(options.upload === undefined ? {} : { upload: options.upload }),
      }).then((handled) => {
        if (!handled) sendJson(res, 404, { error: { code: "not_found", message: "no such route" } });
      });
      return;
    }
    const route = routes.find((r) => r.method === req.method && r.path === url.pathname);
    if (!route) {
      sendJson(res, 404, { error: { code: "not_found", message: "no such route" } });
      return;
    }
    Promise.resolve(route.handler(req, res, access)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
      else res.destroy();
    });
  });

  return {
    server,
    url: "",
    close: () => {
      // A waiting login keeps a callback listener (and a 10-minute timer) open.
      accountOAuth?.cancel();
      return new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections();
      });
    },
  };
}

/** Mode of the created Unix socket: owner + group only, never others. */
export const UNIX_SOCKET_MODE = 0o660;

/**
 * Is a process accepting connections on this socket path? A connect that is
 * refused proves the file is stale; every other answer (success, permission
 * error, timeout on a full backlog) keeps the file - we never delete what we
 * cannot verify as unused.
 */
function unixSocketIsLive(path: string): Promise<boolean> {
  return new Promise((resolveLive) => {
    const probe = connect(path);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolveLive(live);
    };
    probe.once("connect", () => finish(true));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
    probe.setTimeout(1_000, () => finish(true));
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Start listening on the Unix socket path; rejects with the raw listen error. */
function listenUnix(server: Server, path: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(path);
    } catch (error) {
      server.off("error", onError);
      server.off("listening", onListening);
      rejectListen(error);
    }
  });
}

/**
 * Temporary name next to the socket for the atomic rename. It must stay
 * within the platform's Unix-socket path limit (104 bytes on macOS, 108 on
 * Linux), which the original socket path already satisfies - so the name is
 * built from the same directory with a bounded stem instead of appending.
 */
function stalePathFor(path: string): string {
  const dir = dirname(path);
  const suffix = `.stale-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const room = 100 - dir.length - 1 - suffix.length;
  if (room < 1) throw new Error(`cannot move the stale socket aside, path too long: ${path}`);
  return join(dir, `${basename(path).slice(0, room)}${suffix}`);
}

/**
 * Move a verified-dead socket out of the way after a bind failed with
 * EADDRINUSE (#86). The file is renamed atomically instead of unlinked in
 * place, so a listener that appears concurrently keeps its inode - a live
 * socket is put back (or reported) and never deleted. The caller retries the
 * bind exactly once.
 */
async function clearStaleUnixSocket(path: string): Promise<void> {
  const existing = lstatSync(path);
  if (!existing.isSocket()) {
    throw new Error(`Unix socket path exists and is not a socket: ${path}`);
  }
  if (await unixSocketIsLive(path)) {
    throw new Error(`Unix socket is already in use: ${path}`);
  }
  const aside = stalePathFor(path);
  renameSync(path, aside);
  // The random name cannot be bound by anyone else, so checks on it are
  // race-free. Restore the file whenever it turns out not to be the dead
  // socket that was probed (a concurrent swap between probe and rename).
  try {
    const moved = lstatSync(aside);
    if (!moved.isSocket() || moved.dev !== existing.dev || moved.ino !== existing.ino) {
      throw new Error(`Unix socket path changed while checking it: ${path}`);
    }
    if (await unixSocketIsLive(aside)) {
      throw new Error(`Unix socket is already in use: ${path}`);
    }
  } catch (error) {
    const restored = restoreUnixSocket(aside, path);
    if (restored) throw error;
    throw new Error(`${errorMessage(error)}; the moved file stays at ${aside}`);
  }
  unlinkSync(aside);
}

/** Put a moved socket back; false when a new file already occupies the path. */
function restoreUnixSocket(aside: string, path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  renameSync(aside, path);
  return true;
}

/**
 * Run `run` under a temporary 0077 umask. umask is process-global, so the
 * windows are serialized: with two concurrent startAppServer calls one would
 * otherwise restore the old umask while the other is still binding, leaving
 * its socket briefly world-accessible.
 */
let umaskQueue: Promise<void> = Promise.resolve();
async function withSocketUmask<T>(run: () => Promise<T>): Promise<T> {
  const previous = umaskQueue;
  let release!: () => void;
  umaskQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
  await previous;
  const saved = process.umask(0o077);
  try {
    return await run();
  } finally {
    process.umask(saved);
    release();
  }
}

/** Start listening on an OS-assigned port by default, or on a Unix socket. */
export async function startAppServer(options: AppServerOptions): Promise<RunningAppServer> {
  const running = createAppServer(options);
  const unixSocket = options.unixSocket;
  if (unixSocket === undefined) {
    await new Promise<void>((resolveListen, rejectListen) => {
      running.server.once("error", rejectListen);
      const onListening = (): void => {
        running.server.off("error", rejectListen);
        resolveListen();
      };
      running.server.listen(options.port ?? 0, options.host ?? "127.0.0.1", onListening);
    });
    const address = running.server.address() as AddressInfo;
    running.url = `http://${address.address}:${address.port}`;
    return running;
  }

  // The file is created by bind(2) under this umask; the explicit chmod below
  // sets the final mode. The window exists only during startup.
  await withSocketUmask(async () => {
    try {
      await listenUnix(running.server, unixSocket);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        throw new Error(`cannot listen on Unix socket ${unixSocket}: ${errorMessage(error)}`);
      }
    }
    // Something is at the path. Only a socket without a listener is replaced,
    // then the bind is retried once; a concurrent listener wins that retry with
    // EADDRINUSE and is reported, never deleted.
    try {
      await clearStaleUnixSocket(unixSocket);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`cannot listen on Unix socket ${unixSocket}: ${errorMessage(error)}`);
      }
      // The stale file vanished on its own; retry directly.
    }
    try {
      await listenUnix(running.server, unixSocket);
    } catch (error) {
      throw new Error(`cannot listen on Unix socket ${unixSocket}: ${errorMessage(error)}`);
    }
  });

  // Install the close wrapper before chmod: when the mode cannot be set, the
  // error path must close the listener AND remove the socket we just created.
  const listenClose = running.close;
  let created: ReturnType<typeof lstatSync> | undefined;
  running.close = async () => {
    await listenClose();
    try {
      const current = lstatSync(unixSocket);
      // Remove only the socket this process created (same inode), never a
      // foreign file that replaced it.
      if (created !== undefined && current.isSocket() && current.dev === created.dev && current.ino === created.ino) {
        unlinkSync(unixSocket);
      }
    } catch {
      // Already gone; nothing to clean up.
    }
  };
  try {
    // lstat, never stat: a directory writer must not be able to swap the
    // socket for a symlink and make us chmod its target (e.g. a token key).
    created = lstatSync(unixSocket);
    if (!created.isSocket()) throw new Error(`socket path is no longer a socket: ${unixSocket}`);
    chmodSync(unixSocket, UNIX_SOCKET_MODE);
    // chmod(2) follows symlinks; verify the path still names the inode we bound
    // so a swap during chmod is detected instead of silently served.
    const after = lstatSync(unixSocket);
    if (!after.isSocket() || after.dev !== created.dev || after.ino !== created.ino) {
      throw new Error(`socket path changed while setting its mode: ${unixSocket}`);
    }
  } catch (error) {
    // Never keep serving with the temporary 0700 umask mode when the operator
    // asked for the documented group-accessible socket.
    await running.close();
    throw new Error(`cannot set Unix socket mode: ${errorMessage(error)}`);
  }
  running.url = `unix:${unixSocket}`;
  return running;
}
