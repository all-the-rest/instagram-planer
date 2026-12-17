/**
 * Official Meta OAuth flows (#9). No credentials are ever logged and no token
 * or app secret is placed in an error message. Meta's `ig_exchange_token` and
 * `ig_refresh_token` endpoints require the token (and, for the exchange, the
 * app secret) in the query string per Meta's documented API; those URLs are
 * never printed, stored or returned. Every request uses `redirect: "error"`.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { StoredToken } from "./token-store.ts";

export type LoginMethod = "instagram_login" | "unified_login";

export const LOGIN_METHODS: readonly LoginMethod[] = ["instagram_login", "unified_login"];

/** Requested scopes per login family (docs/architecture.md §7). */
export const LOGIN_SCOPES: Record<LoginMethod, readonly string[]> = {
  instagram_login: ["instagram_business_basic", "instagram_business_content_publish"],
  unified_login: ["instagram_basic", "instagram_content_publish"],
};

/** Meta requires this scope for `ig_refresh_token` to extend a token. */
export const REFRESH_REQUIRED_SCOPE = "instagram_business_basic";

const AUTHORIZE_URLS: Record<LoginMethod, string> = {
  instagram_login: "https://www.instagram.com/oauth/authorize",
  unified_login: "https://www.facebook.com/dialog/oauth",
};

const TOKEN_URLS = {
  instagramShortLived: "https://api.instagram.com/oauth/access_token",
  instagramLongLived: "https://graph.instagram.com/access_token",
  instagramRefresh: "https://graph.instagram.com/refresh_access_token",
  unified: "https://graph.facebook.com/v21.0/oauth/access_token",
} as const;

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new AppError(ERROR_CODES.validation, `${name} must be a non-empty string`);
  }
}

/** Allow only a safe, narrow token in messages (never echo raw provider text). */
function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(value) ? value : fallback;
}

/** Constant-time comparison; mismatched lengths still return false. */
export function statesMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertRedirect(raw: string, allowNonLoopbackRedirect: boolean): URL {
  requireNonEmpty(raw, "redirectUri");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(ERROR_CODES.validation, "redirectUri must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError(ERROR_CODES.validation, "redirectUri must use http or https");
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new AppError(ERROR_CODES.validation, "redirectUri must not contain credentials or a fragment");
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback && (!allowNonLoopbackRedirect || url.protocol !== "https:")) {
    throw new AppError(ERROR_CODES.validation,
      "redirectUri must be a loopback http(s) URL or an explicitly allowed https tunnel URL");
  }
  return url;
}

export interface AuthorizeOptions {
  appId: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  loginMethod: LoginMethod;
  /** Test seam only; defaults to the official host for the login method. */
  baseUrl?: string;
  /** Operator-approved dedicated isolated tunnel; false by default. */
  allowNonLoopbackRedirect?: boolean;
}

export function buildAuthorizeUrl(options: AuthorizeOptions): string {
  if (!LOGIN_METHODS.includes(options.loginMethod)) {
    throw new AppError(ERROR_CODES.validation, `unknown login method: ${String(options.loginMethod)}`);
  }
  requireNonEmpty(options.appId, "appId");
  requireNonEmpty(options.state, "state");
  if (!Array.isArray(options.scopes) || options.scopes.length === 0 ||
      options.scopes.some((scope) => typeof scope !== "string" || scope.trim() === "")) {
    throw new AppError(ERROR_CODES.validation, "scopes must be a non-empty array of scope strings");
  }
  const redirect = assertRedirect(options.redirectUri, options.allowNonLoopbackRedirect === true);

  let url: URL;
  const base = options.baseUrl ?? AUTHORIZE_URLS[options.loginMethod];
  try {
    url = new URL(base);
  } catch {
    throw new AppError(ERROR_CODES.validation, "baseUrl must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError(ERROR_CODES.validation, "baseUrl must use http or https");
  }
  url.hash = "";
  url.search = "";
  const params = new URLSearchParams({
    client_id: options.appId,
    redirect_uri: redirect.toString(),
    response_type: "code",
    scope: options.scopes.join(","),
    state: options.state,
  });
  url.search = params.toString();
  return url.toString();
}

export function createState(): string {
  return randomBytes(32).toString("base64url");
}

export interface LoopbackCallbackOptions {
  /** 0 = OS-assigned port (default, avoids reusing a control/image listener). */
  port?: number;
  path?: string;
  state: string;
  timeoutMs?: number;
}

export interface LoopbackCode {
  code: string;
  state: string;
}

export interface LoopbackCallback {
  redirectUri: string;
  waitForCode(): Promise<LoopbackCode>;
  close(): void;
}

function sendPage(res: ServerResponse, status: number, text: string): void {
  const body = `<!doctype html><html lang="en"><meta charset="utf-8"><title>OAuth</title><body>${text}</body></html>`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'",
  });
  res.end(body);
}

/**
 * One-shot loopback callback server. It binds 127.0.0.1 on a dedicated
 * OS-assigned port, requires a loopback Host header and the exact path, checks
 * state in constant time, and closes after a single successful code.
 */
export async function startLoopbackCallback(options: LoopbackCallbackOptions): Promise<LoopbackCallback> {
  requireNonEmpty(options.state, "state");
  const port = options.port ?? 0;
  const path = options.path ?? "/callback";
  const timeoutMs = options.timeoutMs ?? 600_000;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new AppError(ERROR_CODES.validation, "port must be a valid TCP port number");
  }
  if (!path.startsWith("/") || path.includes("?")) {
    throw new AppError(ERROR_CODES.validation, "callback path must start with / and contain no query");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new AppError(ERROR_CODES.validation, "timeoutMs must be positive");
  }

  let resolveCode!: (value: LoopbackCode) => void;
  let rejectCode!: (error: unknown) => void;
  const pending = new Promise<LoopbackCode>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Prevent an unhandled rejection if the callback fails before waitForCode().
  void pending.catch(() => undefined);

  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendPage(res, 500, "OAuth callback failed");
      else res.destroy();
    });
  });

  function finish(code: LoopbackCode | null, error: Error | null, res: ServerResponse | null, pageStatus: number, pageText: string): void {
    if (settled) {
      if (res !== null) sendPage(res, 400, "OAuth callback already used");
      return;
    }
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (res !== null) {
      // Let the page flush before stopping the listener; closing with
      // closeAllConnections() here could cut off the response to the browser.
      res.once("finish", () => close());
      sendPage(res, pageStatus, pageText);
    } else {
      close();
    }
    if (code !== null) resolveCode(code);
    else rejectCode(error ?? new AppError(ERROR_CODES.unavailable, "oauth callback failed"));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    if (host !== "127.0.0.1" && host !== "localhost") {
      sendPage(res, 421, "Loopback only");
      return;
    }
    const url = new URL(req.url ?? "/", redirectUri);
    if (url.pathname !== path) {
      sendPage(res, 404, "Not found");
      return;
    }
    const providerError = url.searchParams.get("error");
    if (providerError !== null && providerError !== "") {
      finish(null, new AppError(ERROR_CODES.unauthorized, `authorization failed: ${safeCode(providerError, "provider_error")}`),
        res, 400, "Authorization was denied.");
      return;
    }
    const returnedState = url.searchParams.get("state") ?? "";
    if (!statesMatch(returnedState, options.state)) {
      finish(null, new AppError(ERROR_CODES.validation, "oauth state mismatch"), res, 400, "Invalid state.");
      return;
    }
    const code = url.searchParams.get("code") ?? "";
    if (code === "") {
      finish(null, new AppError(ERROR_CODES.validation, "oauth callback without code"), res, 400, "Missing code.");
      return;
    }
    finish({ code, state: returnedState }, null, res, 200, "Done. You can close this window.");
  }

  function close(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (server.listening) server.close();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${address.port}${path}`;
  timer = setTimeout(() => {
    finish(null, new AppError(ERROR_CODES.unavailable, "oauth callback timed out"), null, 400, "Timed out.");
  }, timeoutMs);

  return { redirectUri, waitForCode: () => pending, close };
}

export interface ExchangeOptions {
  code: string;
  appSecret: string;
  appId: string;
  redirectUri: string;
  loginMethod: LoginMethod;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

export interface TokenExchange {
  accessToken: string;
  /** null when the provider did not report a lifetime (unified login). */
  expiresInSeconds: number | null;
  tokenType: StoredToken["tokenType"];
}

function exchangeError(status: number, body: Record<string, unknown>): AppError {
  const nested = body["error"];
  const code = typeof nested === "object" && nested !== null && !Array.isArray(nested)
    ? safeCode((nested as Record<string, unknown>)["code"] ?? (nested as Record<string, unknown>)["type"], "request_failed")
    : "request_failed";
  return new AppError(ERROR_CODES.unavailable, `oauth exchange failed: HTTP ${status} ${code}`);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Fall through to a generic, non-leaking error.
  }
  return {};
}

function readAccessToken(body: Record<string, unknown>): string {
  const token = body["access_token"];
  if (typeof token !== "string" || token === "") {
    throw new AppError(ERROR_CODES.unavailable, "oauth exchange failed: missing access token");
  }
  return token;
}

function readExpiresIn(body: Record<string, unknown>): number | null {
  const value = body["expires_in"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Instagram Login: short-lived code exchange, then 60-day token exchange. */
async function exchangeInstagram(options: ExchangeOptions, fetchFn: typeof fetch, baseUrl: string | undefined): Promise<TokenExchange> {
  const shortUrl = new URL(baseUrl ?? TOKEN_URLS.instagramShortLived);
  const shortResponse = await postForm(fetchFn, shortUrl, {
    client_id: options.appId,
    client_secret: options.appSecret,
    grant_type: "authorization_code",
    redirect_uri: options.redirectUri,
    code: options.code,
  });
  const shortToken = readAccessToken(shortResponse);

  // Meta documents this endpoint with grant_type/secret/token in the query.
  // There is no supported header-only variant; the URL is never logged or
  // returned and errors are always generic.
  const longUrl = new URL(baseUrl ?? TOKEN_URLS.instagramLongLived);
  longUrl.searchParams.set("grant_type", "ig_exchange_token");
  longUrl.searchParams.set("client_secret", options.appSecret);
  longUrl.searchParams.set("access_token", shortToken);
  const longResponse = await getJson(fetchFn, longUrl);
  return {
    accessToken: readAccessToken(longResponse),
    expiresInSeconds: readExpiresIn(longResponse),
    tokenType: "long_lived",
  };
}

async function postForm(fetchFn: typeof fetch, url: URL, form: Record<string, string>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
    });
  } catch {
    throw new AppError(ERROR_CODES.unavailable, "oauth exchange failed: network error");
  }
  const body = await readJson(response);
  if (!response.ok) throw exchangeError(response.status, body);
  return body;
}

async function getJson(fetchFn: typeof fetch, url: URL): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchFn(url, { headers: { accept: "application/json" }, redirect: "error" });
  } catch {
    throw new AppError(ERROR_CODES.unavailable, "oauth exchange failed: network error");
  }
  const body = await readJson(response);
  if (!response.ok) throw exchangeError(response.status, body);
  return body;
}

export async function exchangeCode(options: ExchangeOptions): Promise<TokenExchange> {
  if (!LOGIN_METHODS.includes(options.loginMethod)) {
    throw new AppError(ERROR_CODES.validation, `unknown login method: ${String(options.loginMethod)}`);
  }
  requireNonEmpty(options.code, "code");
  requireNonEmpty(options.appId, "appId");
  requireNonEmpty(options.appSecret, "appSecret");
  assertRedirect(options.redirectUri, true); // the redirect was validated before starting the flow
  const fetchFn = options.fetchFn ?? fetch;

  if (options.loginMethod === "instagram_login") {
    return exchangeInstagram(options, fetchFn, options.baseUrl);
  }
  // Unified Login / Facebook Login returns a user token whose lifetime and
  // refresh are governed by the BISU configuration; this tool never guesses.
  const url = new URL(options.baseUrl ?? TOKEN_URLS.unified);
  const body = await postForm(fetchFn, url, {
    client_id: options.appId,
    client_secret: options.appSecret,
    redirect_uri: options.redirectUri,
    code: options.code,
  });
  return {
    accessToken: readAccessToken(body),
    expiresInSeconds: readExpiresIn(body),
    tokenType: "bisu_system_user",
  };
}

export type RefreshCode =
  | "refreshed" | "too_young" | "expired" | "revoked"
  | "unsupported_login" | "missing_scope" | "failed";

export type RefreshOutcome =
  | {
    refreshed: true;
    code: "refreshed";
    reason: string;
    accessToken: string;
    expiresInSeconds: number | null;
    expiresAt: string | null;
    refreshedAt: string;
    revoked: false;
  }
  | {
    refreshed: false;
    code: Exclude<RefreshCode, "refreshed">;
    reason: string;
    revoked: boolean;
  };

export interface RefreshOptions {
  token: StoredToken;
  loginMethod: LoginMethod;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const MIN_REFRESH_AGE_MS = DAY_MS;

export async function refreshToken(options: RefreshOptions): Promise<RefreshOutcome> {
  const clock = options.now ?? (() => new Date());

  if (options.loginMethod === "unified_login") {
    return {
      refreshed: false,
      code: "unsupported_login",
      reason: "unified login tokens are managed by the BISU token configuration (docs/architecture.md)",
      revoked: false,
    };
  }

  const issued = Date.parse(options.token.issuedAt);
  const current = clock();
  if (!Number.isFinite(issued)) {
    return { refreshed: false, code: "failed", reason: "token has no valid issuedAt; reconnect required", revoked: false };
  }
  if (current.getTime() - issued < MIN_REFRESH_AGE_MS) {
    return {
      refreshed: false,
      code: "too_young",
      reason: "Instagram Login tokens can only be refreshed when at least 24 hours old",
      revoked: false,
    };
  }
  const expiresAt = options.token.expiresAt;
  if (expiresAt !== null) {
    const expiry = Date.parse(expiresAt);
    if (Number.isFinite(expiry) && expiry <= current.getTime()) {
      return { refreshed: false, code: "expired", reason: "token expired; reconnect required", revoked: false };
    }
  }
  if (!options.token.scopes.includes(REFRESH_REQUIRED_SCOPE)) {
    return {
      refreshed: false,
      code: "missing_scope",
      reason: `token is missing the required ${REFRESH_REQUIRED_SCOPE} scope; reconnect required`,
      revoked: false,
    };
  }

  // Meta's refresh endpoint takes the token in the query string. Never log it.
  const url = new URL(options.baseUrl ?? TOKEN_URLS.instagramRefresh);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", options.token.accessToken);
  const fetchFn = options.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url, { headers: { accept: "application/json" }, redirect: "error" });
  } catch {
    return { refreshed: false, code: "failed", reason: "token refresh failed: network error", revoked: false };
  }
  const body = await readJson(response);
  if (!response.ok) {
    const nested = body["error"];
    const code = typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? String((nested as Record<string, unknown>)["code"] ?? "")
      : "";
    const type = typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? String((nested as Record<string, unknown>)["type"] ?? "")
      : "";
    const revoked = response.status === 401 && (code === "190" || type === "OAuthException");
    return {
      refreshed: false,
      ...(revoked
        ? { revoked: true as const }
        : { revoked: false as const }),
      code: revoked ? "revoked" : "failed",
      reason: revoked
        ? "token was revoked by Meta (error 190); reconnect required"
        : `token refresh failed: HTTP ${response.status}`,
    };
  }
  const accessToken = body["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") {
    return { refreshed: false, code: "failed", reason: "token refresh failed: no access token returned", revoked: false };
  }
  const expiresIn = readExpiresIn(body);
  const refreshedAt = current.toISOString();
  return {
    refreshed: true,
    code: "refreshed",
    reason: "token refreshed",
    accessToken,
    expiresInSeconds: expiresIn,
    expiresAt: expiresIn === null ? null : new Date(current.getTime() + expiresIn * 1000).toISOString(),
    refreshedAt,
    revoked: false,
  };
}
