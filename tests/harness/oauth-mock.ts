/**
 * Tiny loopback-only OAuth mock for the planned account/token work (#9).
 *
 * It never contacts Meta or any other host: the HTTP server binds 127.0.0.1 on
 * an OS-assigned port, and even `redirect_uri` values must stay loopback so a
 * test cannot accidentally navigate off-machine. There is no real client in
 * `src/` yet; the self-test in `acceptance-harness.test.ts` exercises this
 * server directly and documents what a future #9 client must reject.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AppError, ERROR_CODES } from "../../src/core/errors.ts";

export interface OAuthRequest {
  method: string;
  path: string;
  params: Record<string, string>;
}

export type OAuthOperation = "authorize" | "exchange" | "refresh" | "revoke";

export interface OAuthResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface OAuthMock {
  readonly url: string;
  readonly requests: readonly OAuthRequest[];
  readonly lastState: string | null;
  /** Perform GET /authorize and return the raw redirect Location header. */
  authorize(state: string, redirectUri?: string): Promise<string>;
  /** Perform a form-encoded POST /token (or /revoke via `op=revoke`). */
  fetchToken(params: Record<string, string>): Promise<OAuthResponse>;
  setError(operation: OAuthOperation, error: Error): void;
  /** Throw when the server did not echo the state the caller started with. */
  assertStateEcho(expected: string): void;
  assertLocationState(location: string, expected: string): void;
  close(): Promise<void>;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost";
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>, location?: string): void {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (location !== undefined) headers["location"] = location;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
}

class MockOAuthServer implements OAuthMock {
  readonly requests: OAuthRequest[] = [];
  private readonly server: Server;
  private readonly errors = new Map<OAuthOperation, Error>();
  private urlValue = "";
  private stateValue: string | null = null;

  constructor() {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => send(res, 500, { error: { code: "internal", message: "mock failure" } }));
    });
  }

  get url(): string {
    return this.urlValue;
  }

  get lastState(): string | null {
    return this.stateValue;
  }

  setError(operation: OAuthOperation, error: Error): void {
    this.errors.set(operation, error);
  }

  assertStateEcho(expected: string): void {
    if (this.stateValue !== expected) {
      throw new AppError(
        ERROR_CODES.validation,
        `oauth state mismatch: expected ${expected}, got ${String(this.stateValue)}`,
      );
    }
  }

  assertLocationState(location: string, expected: string): void {
    const state = new URL(location, this.urlValue).searchParams.get("state");
    if (state !== expected) {
      throw new AppError(
        ERROR_CODES.validation,
        `oauth state mismatch: expected ${expected}, got ${String(state)}`,
      );
    }
  }

  async authorize(state: string, redirectUri?: string): Promise<string> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "igplan-test-client",
      state,
      ...(redirectUri === undefined ? {} : { redirect_uri: redirectUri }),
    });
    const response = await fetch(`${this.urlValue}/authorize?${query.toString()}`, { redirect: "manual" });
    const location = response.headers.get("location");
    if (location === null) throw new Error(`authorize returned ${response.status} without a redirect`);
    return location;
  }

  async fetchToken(params: Record<string, string>): Promise<OAuthResponse> {
    const response = await fetch(`${this.urlValue}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server.close((error) => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") rejectClose(error);
        else resolveClose();
      });
      this.server.closeAllConnections();
    });
  }

  listen(): Promise<void> {
    return new Promise((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", rejectListen);
        const address = this.server.address() as AddressInfo;
        this.urlValue = `http://127.0.0.1:${address.port}`;
        resolveListen();
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    if (!isLoopback(host)) {
      send(res, 421, { error: { code: "misdirected_request", message: "loopback only" } });
      return;
    }

    const url = new URL(req.url ?? "/", this.urlValue);
    const method = req.method ?? "GET";
    const params = method === "POST" ? await readForm(req) : Object.fromEntries(url.searchParams);
    this.requests.push({ method, path: url.pathname, params });

    if (url.pathname === "/authorize" && method === "GET") {
      const error = this.errors.get("authorize");
      if (error) {
        send(res, 400, { error: { code: error.name, message: error.message } });
        return;
      }
      const state = url.searchParams.get("state");
      if (state === null || state === "") {
        send(res, 400, { error: { code: "validation", message: "state required" } });
        return;
      }
      this.stateValue = state;
      const rawRedirect = url.searchParams.get("redirect_uri") ?? `${this.urlValue}/callback`;
      let redirect: URL;
      try {
        redirect = new URL(rawRedirect);
      } catch {
        send(res, 400, { error: { code: "validation", message: "invalid redirect_uri" } });
        return;
      }
      if (!isLoopback(redirect.hostname)) {
        send(res, 400, { error: { code: "validation", message: "redirect_uri must be loopback" } });
        return;
      }
      redirect.searchParams.set("code", "igp-code-synthetic");
      redirect.searchParams.set("state", state);
      send(res, 302, { code: "igp-code-synthetic", state }, redirect.toString());
      return;
    }

    if (url.pathname === "/callback" && method === "GET") {
      send(res, 200, {
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
      });
      return;
    }

    if ((url.pathname === "/token" || url.pathname === "/revoke") && method === "POST") {
      const operation: OAuthOperation = url.pathname === "/revoke" || params["op"] === "revoke"
        ? "revoke"
        : params["grant_type"] === "authorization_code"
          ? "exchange"
          : "refresh";
      const error = this.errors.get(operation);
      if (error) {
        const status = error instanceof AppError && error.code === ERROR_CODES.unauthorized ? 401 : 400;
        send(res, status, { error: { code: error.name, message: error.message } });
        return;
      }
      if (operation === "revoke") {
        send(res, 200, {});
        return;
      }
      if (operation === "exchange") {
        send(res, 200, {
          access_token: "short-token-synthetic",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "short-refresh-synthetic",
        });
        return;
      }
      send(res, 200, {
        access_token: "long-token-synthetic",
        token_type: "Bearer",
        expires_in: 5_184_000,
        refresh_token: "long-refresh-synthetic",
      });
      return;
    }

    send(res, 404, { error: { code: "not_found", message: "Not Found" } });
  }
}

export async function startOAuthMock(): Promise<OAuthMock> {
  const mock = new MockOAuthServer();
  await mock.listen();
  return mock;
}
