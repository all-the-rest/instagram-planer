import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * One opaque id per approved JPEG: 32 random bytes, hex encoded. The id is a
 * capability, not a name: it carries no filename, person, slug or provenance.
 */
export function newOpaqueImageId(): string {
  return randomBytes(32).toString("hex");
}

const ID_PATTERN = /^\/m\/([0-9a-f]{64})\.jpg$/;
const OPAQUE_ID_PATTERN = /^[0-9a-f]{64}$/;
const NEUTRAL_BODY = "Not Found";

/** A file id is exactly 64 lowercase hex characters; nothing else is accepted. */
export function isValidImageId(id: string): boolean {
  return OPAQUE_ID_PATTERN.test(id);
}

/** Every rejection is byte-for-byte identical: no route, id or reason leaks. */
const NEUTRAL_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/plain; charset=utf-8",
  "content-length": String(Buffer.byteLength(NEUTRAL_BODY)),
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  connection: "close",
};

export interface ImageServerOptions {
  /** After this instant every request is rejected, even if the tunnel is alive. */
  deadlineAt?: Date;
  /** Serve at most this many image requests (retry reserve is the caller's job). */
  maxRequests?: number;
  /** Serve at most this many image body bytes. */
  maxBytes?: number;
}

export interface ImageServerStats {
  requestsServed: number;
  bytesServed: number;
  rejected: number;
}

export interface ImageServer {
  readonly server: Server;
  stats(): ImageServerStats;
  /** Register one more immutable byte mapping (used for the harmless preflight resource). */
  addFile(id: string, bytes: Buffer): void;
  removeFile(id: string): void;
  /** Drop all ids immediately; in-flight sockets keep running but see 404s. */
  invalidate(): void;
  close(): Promise<void>;
}

export interface RunningImageServer extends ImageServer {
  readonly port: number;
  readonly url: string;
}

function hasBody(req: IncomingMessage): boolean {
  const length = req.headers["content-length"];
  if (length !== undefined && String(length) !== "0") return true;
  return req.headers["transfer-encoding"] !== undefined;
}

/**
 * The smallest possible listener: no routes table beyond the single regex,
 * no filesystem, no framework, no redirects, no diagnostics, no body reading.
 * Call startImageServer() to bind it to 127.0.0.1 on an OS-assigned port.
 *
 * The Host header is deliberately NOT an allowlist: the tunnel forwards raw
 * TLS-decrypted bytes and does not rewrite Host, so Meta requests legitimately
 * carry the public hostname. The boundary is the loopback bind plus the
 * 32-random-byte id and the GET/HEAD-only exact-path allowlist — never Host,
 * forwarding headers or the loopback peer (see docs/security-model.md).
 */
export function createImageServer(
  files: ReadonlyMap<string, Buffer>,
  options: ImageServerOptions = {},
): ImageServer {
  // Private mutable copy: invalidate() must not reach the caller's map.
  const live = new Map(files);
  let requestsServed = 0;
  let bytesServed = 0;
  let rejected = 0;
  const deadlineMs = options.deadlineAt?.getTime();
  const maxRequests = options.maxRequests;
  const maxBytes = options.maxBytes;

  const reject = (req: IncomingMessage, res: ServerResponse, dropBody = false): void => {
    rejected += 1;
    if (dropBody) {
      // A request with a body is never read. Close the socket only after the
      // neutral response has been flushed so the caller still sees the 404.
      res.once("finish", () => req.destroy());
    }
    res.writeHead(404, NEUTRAL_HEADERS);
    res.end(NEUTRAL_BODY);
  };

  const server = createServer((req, res) => {
    // Host/forwarding headers are ignored entirely: they can be attacker-
    // controlled and the public tunnel does not rewrite them to loopback.

    // Cap/ignore request bodies. GET/HEAD must never accept an upload.
    if (hasBody(req)) {
      reject(req, res, true);
      return;
    }

    const method = req.method;
    if (method !== "GET" && method !== "HEAD") {
      reject(req, res);
      return;
    }

    // URL parsing normalises ".." and leaves extra segments intact; the exact
    // regex rejects both, plus missing ".jpg", wrong case and hex of wrong size.
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      reject(req, res);
      return;
    }
    const match = ID_PATTERN.exec(pathname);
    if (!match) {
      reject(req, res);
      return;
    }
    const id = match[1] as string;

    // Validity is checked per request, independently of the tunnel connection.
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      reject(req, res);
      return;
    }
    if (maxRequests !== undefined && requestsServed >= maxRequests) {
      reject(req, res);
      return;
    }
    const bytes = live.get(id);
    if (bytes === undefined) {
      reject(req, res);
      return;
    }
    if (maxBytes !== undefined && bytesServed + bytes.length > maxBytes) {
      reject(req, res);
      return;
    }

    requestsServed += 1;
    res.writeHead(200, {
      "content-type": "image/jpeg",
      "content-length": String(bytes.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "close",
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    bytesServed += bytes.length;
    res.end(bytes);
  });

  // Node http hardening. A single job serves a handful of Meta fetches.
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 2_000;
  server.maxRequestsPerSocket = 4;

  // Expiry is also enforced by a timer so an idle listener cannot linger.
  // Node clamps delays above ~24 days to 1 ms, so skip the timer for very
  // distant deadlines; the per-request check still enforces them exactly.
  const delayMs = deadlineMs === undefined ? undefined : deadlineMs - Date.now();
  const deadlineTimer: NodeJS.Timeout | undefined = delayMs !== undefined && delayMs <= 2_147_483_647
    ? setTimeout(() => live.clear(), Math.max(0, delayMs))
    : undefined;
  deadlineTimer?.unref();

  const close = async (): Promise<void> => {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (!server.listening) return;
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") rejectClose(error);
        else resolveClose();
      });
      server.closeAllConnections();
    });
  };

  const requireId = (id: string): void => {
    if (!isValidImageId(id)) throw new AppError(ERROR_CODES.validation, "invalid image id");
  };

  return {
    server,
    stats: () => ({ requestsServed, bytesServed, rejected }),
    addFile: (id, bytes) => {
      requireId(id);
      live.set(id, bytes);
    },
    removeFile: (id) => {
      requireId(id);
      live.delete(id);
    },
    invalidate: () => {
      live.clear();
    },
    close,
  };
}

/** Bind the minimal listener to a loopback port chosen by the OS. */
export async function startImageServer(
  files: ReadonlyMap<string, Buffer>,
  options: ImageServerOptions = {},
): Promise<RunningImageServer> {
  const running = createImageServer(files, options);
  await new Promise<void>((resolveListen, rejectListen) => {
    running.server.once("error", rejectListen);
    running.server.listen(0, "127.0.0.1", () => {
      running.server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = running.server.address() as AddressInfo;
  const { server, stats, addFile, removeFile, invalidate, close } = running;
  return {
    server,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    stats,
    addFile,
    removeFile,
    invalidate,
    close,
  };
}
