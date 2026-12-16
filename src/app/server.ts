import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppConfig } from "../core/config.ts";
import { renderIndex } from "./ui.ts";

export interface AppServerOptions {
  config: AppConfig;
  /** Host is always loopback; the control server is never tunnelled. */
  host?: string;
  port?: number;
}

export interface RunningAppServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

interface Route {
  method: "GET" | "POST";
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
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
  const host = options.host ?? "127.0.0.1";
  const routes: Route[] = [
    {
      method: "GET",
      path: "/",
      handler: (_req, res) => {
        const html = renderIndex();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          "cache-control": "no-store",
        });
        res.end(html);
      },
    },
    {
      method: "GET",
      path: "/api/health",
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true, dataDir: options.config.dataDir });
      },
    },
  ];

  const server = createServer((req, res) => {
    const hostHeader = req.headers.host ?? "";
    if (!isLoopbackHost(hostHeader)) {
      sendJson(res, 421, { error: { code: "validation", message: "unexpected host" } });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    const route = routes.find((r) => r.method === req.method && r.path === url.pathname);
    if (!route) {
      sendJson(res, 404, { error: { code: "not_found", message: "no such route" } });
      return;
    }
    Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
      else res.destroy();
    });
  });

  return {
    server,
    url: "",
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}

function isLoopbackHost(hostHeader: string): boolean {
  const name = hostHeader.replace(/:\d+$/, "").toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

/** Start listening on an OS-assigned port by default. */
export async function startAppServer(options: AppServerOptions): Promise<RunningAppServer> {
  const running = createAppServer(options);
  await new Promise<void>((resolveListen, rejectListen) => {
    running.server.once("error", rejectListen);
    running.server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      running.server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = running.server.address() as AddressInfo;
  running.url = `http://${address.address}:${address.port}`;
  return running;
}
