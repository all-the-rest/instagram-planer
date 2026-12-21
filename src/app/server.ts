import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { bindUnixSocket, errorMessage, preserveUnixSocketPathBestEffort, secureUnixSocket } from "./unix-socket.ts";
import { AppError } from "../core/errors.ts";
import type { AppConfig } from "../core/config.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import type { Repository } from "../store/repository.ts";
import type { TokenStore } from "../accounts/token-store.ts";
import { renderIndex } from "./ui.ts";
import { APP_ICON_SVG, APPLE_TOUCH_ICON_PNG, WEB_MANIFEST } from "./pwa.ts";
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
      // iOS ignores the SVG manifest icon for the home screen (#78).
      method: "GET",
      path: "/apple-touch-icon.png",
      handler: (_req, res) => {
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": APPLE_TOUCH_ICON_PNG.length,
          "cache-control": "max-age=86400",
        });
        res.end(APPLE_TOUCH_ICON_PNG);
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

  // The file is created by bind(2) under a temporary 0077 umask; the explicit
  // chmod below sets the documented 0660 mode. The window exists only during
  // startup. A verified-dead stale socket is replaced, a live one is kept.
  const created = await bindUnixSocket(running.server, unixSocket);

  // Install the close wrapper before chmod: when the mode cannot be set, the
  // error path must close the listener AND remove the socket we just created.
  const listenClose = running.close;
  running.close = async () => {
    // A foreign file that replaced the socket path should survive the close:
    // libuv unlinks the bound path regardless of its current inode. Best
    // effort - a failed rename/lstat must never keep the listener open, and
    // then the close wins and libuv unlinks the path.
    const restoreSocketPath = preserveUnixSocketPathBestEffort(unixSocket, created);
    try {
      await listenClose();
    } finally {
      restoreSocketPath();
    }
  };
  try {
    secureUnixSocket(unixSocket, created);
  } catch (error) {
    // Never keep serving with the temporary umask mode when the operator asked
    // for the documented group-accessible socket.
    await running.close();
    // secureUnixSocket throws an actionable AppError; keep it for the CLI.
    if (error instanceof AppError) throw error;
    throw new Error(`cannot set Unix socket mode: ${errorMessage(error)}`);
  }
  running.url = `unix:${unixSocket}`;
  return running;
}

// Kept as a re-export for callers that printed the mode (src/cli.ts).
export { UNIX_SOCKET_MODE } from "./unix-socket.ts";
