/**
 * Account connection lifecycle (#9): OAuth connect, account selection, token
 * status, refresh and disconnect. The secret never leaves the TokenStore; the
 * repository and all return values carry only non-secret metadata.
 */

import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import { GRAPH_API_BASE } from "../core/meta.ts";
import type { Repository } from "../store/repository.ts";
import {
  assertRedirectUri,
  buildAuthorizeUrl,
  createState,
  DEFAULT_CALLBACK_PATH,
  exchangeCode,
  isLoopbackHost,
  LOGIN_METHODS,
  LOGIN_SCOPES,
  normalizeHostname,
  refreshToken,
  startLoopbackCallback,
  statesMatch,
  type ExchangeOptions,
  type LoginMethod,
  type LoopbackCallback,
  type LoopbackCallbackOptions,
  type TokenExchange,
} from "./oauth.ts";
import {
  EncryptedFileTokenStore,
  KEYCHAIN_SERVICE,
  MacKeychainTokenStore,
  tokenMetadataKey,
  UNSUPPORTED_TOKEN_STORE_MESSAGE,
  type StoredToken,
  type TokenMetadata,
  type TokenStore,
} from "./token-store.ts";

const DAY_MS = 86_400_000;
const EXPIRING_SOON_DAYS = 7;

export interface CapabilityMatrix {
  publish: boolean;
  insights: boolean;
  refresh: "ig_refresh_token" | "bisu_management";
  notes: string[];
}

export function capabilitiesFor(loginMethod: LoginMethod): CapabilityMatrix {
  if (loginMethod === "instagram_login") {
    return {
      publish: true,
      insights: false,
      refresh: "ig_refresh_token",
      notes: [
        "Instagram Login: 60-day long-lived token; refresh only when >=24h old, unexpired and scoped.",
        "Story publishing and collaborations still need the real-account capability check (#1).",
      ],
    };
  }
  return {
    publish: true,
    insights: false,
    refresh: "bisu_management",
    notes: [
      "Unified Login/BISU: token lifetime and refresh belong to the BISU token configuration; this tool never refreshes them itself.",
      "Real login-path/scope verification is blocked on the operator account check (#1).",
    ],
  };
}

export interface Identity {
  externalAccountId: string;
  username: string;
  accountType: string | null;
}

/**
 * Identity lookup through the Graph API with the token in the Authorization
 * header (never in a URL). Injectable in tests; no network in account tests.
 *
 * An explicit `igUserId` (unified_login only) is read directly
 * (`/{id}?fields=id,username`): a Unified Login user token can read that
 * account even when `me/assigned_instagram_accounts` returns nothing (#90).
 * Without it the discovery path applies.
 */
export function createGraphIdentityFetcher(options: {
  loginMethod: LoginMethod;
  /** Explicit Meta IG user id; digits only. */
  igUserId?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}): (accessToken: string) => Promise<Identity> {
  const baseUrl = options.baseUrl ?? GRAPH_API_BASE;
  const fetchFn = options.fetchFn ?? fetch;
  const requestedId = options.igUserId;
  // The id becomes a URL path segment: digits only, so it can never add a
  // path, query or another host (the CLI validates the same way).
  if (requestedId !== undefined && !/^[0-9]+$/u.test(requestedId)) {
    throw new AppError(ERROR_CODES.validation, "igUserId must be a numeric Meta IG user id");
  }
  // The explicit id replaces the assigned-accounts discovery, which only
  // unified_login has. On instagram_login it would silently drop account_type.
  if (requestedId !== undefined && options.loginMethod !== "unified_login") {
    throw new AppError(ERROR_CODES.validation, "igUserId is only supported with unified_login");
  }
  return async (accessToken: string): Promise<Identity> => {
    const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    // Unified Login without an explicit id: /me is the user/system user, the
    // Instagram accounts it can act for are listed as assigned accounts.
    const unified = options.loginMethod === "unified_login";
    // Relative to the base path so a version segment (/v25.0) is preserved.
    const url = new URL(requestedId ?? (unified ? "me/assigned_instagram_accounts" : "me"), base);
    url.searchParams.set(
      "fields",
      requestedId !== undefined || unified ? "id,username" : "user_id,username,account_type",
    );
    let response: Response;
    try {
      response = await fetchFn(url, {
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        redirect: "error",
      });
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: network error");
    }
    if (!response.ok) {
      throw new AppError(ERROR_CODES.unavailable, `identity lookup failed: HTTP ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: invalid JSON");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: no JSON object");
    }
    if (requestedId !== undefined) {
      const record = body as Record<string, unknown>;
      const id = record["id"];
      const username = record["username"];
      // The URL already names the account: never accept a different one.
      if (typeof id !== "string" || id !== requestedId) {
        throw new AppError(ERROR_CODES.unavailable,
          `identity lookup failed: returned id does not match the requested IG user id ${requestedId}`);
      }
      if (typeof username !== "string" || username === "") {
        throw new AppError(ERROR_CODES.unavailable,
          `identity lookup failed: missing username for IG user id ${requestedId}`);
      }
      return { externalAccountId: id, username, accountType: null };
    }
    if (unified) {
      const data = (body as Record<string, unknown>)["data"];
      if (!Array.isArray(data)) {
        throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: missing assigned accounts list");
      }
      if (data.length !== 1) {
        throw new AppError(ERROR_CODES.unavailable,
          `identity lookup failed: expected exactly one assigned Instagram account, got ${data.length}; ` +
          "pass --ig-user-id <id> or set IGPLAN_IG_USER_ID to choose one explicitly");
      }
      const entry = data[0];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: no JSON object");
      }
      const record = entry as Record<string, unknown>;
      const id = record["id"];
      const username = record["username"];
      if (typeof id !== "string" || id === "" || typeof username !== "string" || username === "") {
        throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: missing account id or username");
      }
      return { externalAccountId: id, username, accountType: null };
    }
    const record = body as Record<string, unknown>;
    const externalId = record["user_id"] ?? record["id"];
    const username = record["username"] ?? record["name"];
    if (typeof externalId !== "string" || externalId === "" || typeof username !== "string" || username === "") {
      throw new AppError(ERROR_CODES.unavailable, "identity lookup failed: missing account id or username");
    }
    const accountType = record["account_type"];
    return {
      externalAccountId: externalId,
      username,
      ...(typeof accountType === "string" && accountType !== "" ? { accountType } : { accountType: null }),
    };
  };
}

/** Non-secret Page projection; the Page access token is kept separately. */
export interface ManagedPage {
  pageId: string;
  name: string;
  instagramAccountId: string | null;
  instagramUsername: string | null;
}

export interface ManagedPages {
  pages: ManagedPage[];
  /**
   * pageId -> Page access token. Secret: hand it only to a publish call or the
   * token store; never print, log, put it in a URL or persist it in the DB.
   */
  pageTokens: Map<string, string>;
}

const PAGE_FIELDS = "id,name,access_token,instagram_business_account{id,username}";
const MAX_PAGE_REQUESTS = 10;

/**
 * Discover the Facebook Pages assigned to the connected system user and their
 * Page access tokens (#29). The Page asset must be assigned to the system user
 * in the Meta dashboard first; an empty list is the expected answer until then
 * (verified for the current account on 2026-12-17). Pagination is followed by
 * cursor only: a `paging.next` URL from the response is never fetched, so the
 * bearer token cannot be sent to a host the response chooses.
 */
export function createManagedPagesFetcher(
  options: { baseUrl?: string; fetchFn?: typeof fetch } = {},
): (accessToken: string) => Promise<ManagedPages> {
  const baseUrl = options.baseUrl ?? GRAPH_API_BASE;
  const fetchFn = options.fetchFn ?? fetch;
  return async (accessToken: string): Promise<ManagedPages> => {
    const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    const pages: ManagedPage[] = [];
    const pageTokens = new Map<string, string>();
    const seen = new Set<string>();
    let after: string | null = null;
    for (let request = 0; request < MAX_PAGE_REQUESTS; request++) {
      const url = new URL("me/accounts", base);
      url.searchParams.set("fields", PAGE_FIELDS);
      url.searchParams.set("limit", "100");
      if (after !== null) url.searchParams.set("after", after);
      let response: Response;
      try {
        response = await fetchFn(url, {
          headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
          redirect: "error",
        });
      } catch {
        throw new AppError(ERROR_CODES.unavailable, "page lookup failed: network error");
      }
      if (!response.ok) {
        throw new AppError(ERROR_CODES.unavailable, `page lookup failed: HTTP ${response.status}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new AppError(ERROR_CODES.unavailable, "page lookup failed: invalid JSON");
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new AppError(ERROR_CODES.unavailable, "page lookup failed: no JSON object");
      }
      const data = (body as Record<string, unknown>)["data"];
      if (!Array.isArray(data)) {
        throw new AppError(ERROR_CODES.unavailable, "page lookup failed: missing data array");
      }
      for (const entry of data) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          throw new AppError(ERROR_CODES.unavailable, "page lookup failed: invalid page entry");
        }
        const record = entry as Record<string, unknown>;
        const pageId = record["id"];
        const name = record["name"];
        if (typeof pageId !== "string" || pageId === "" || typeof name !== "string" || name === "") {
          throw new AppError(ERROR_CODES.unavailable, "page lookup failed: missing page id or name");
        }
        const token = record["access_token"];
        if (typeof token === "string" && token !== "") pageTokens.set(pageId, token);
        if (seen.has(pageId)) continue;
        seen.add(pageId);
        const ig = record["instagram_business_account"];
        const igRecord = ig !== null && typeof ig === "object" && !Array.isArray(ig)
          ? (ig as Record<string, unknown>)
          : null;
        const igId = igRecord?.["id"];
        const igUsername = igRecord?.["username"];
        pages.push({
          pageId,
          name,
          instagramAccountId: typeof igId === "string" && igId !== "" ? igId : null,
          instagramUsername: typeof igUsername === "string" && igUsername !== "" ? igUsername : null,
        });
      }
      const paging = (body as Record<string, unknown>)["paging"];
      const cursors = paging !== null && typeof paging === "object" && !Array.isArray(paging)
        ? (paging as Record<string, unknown>)["cursors"]
        : null;
      const nextAfter = cursors !== null && typeof cursors === "object" && !Array.isArray(cursors)
        ? (cursors as Record<string, unknown>)["after"]
        : null;
      const hasNext = paging !== null && typeof paging === "object" &&
        typeof (paging as Record<string, unknown>)["next"] === "string";
      if (!hasNext || typeof nextAfter !== "string" || nextAfter === "") break;
      after = nextAfter;
    }
    return { pages, pageTokens };
  };
}

/**
 * One Page's access token, or null when the Page is not assigned to the user.
 * The caller owns the secret: never print or log it.
 */
export async function resolvePageToken(
  accessToken: string,
  pageId: string,
  options: { baseUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<string | null> {
  const { pageTokens } = await createManagedPagesFetcher(options)(accessToken);
  return pageTokens.get(pageId) ?? null;
}

export interface OAuthDeps {
  createState?: () => string;
  buildAuthorizeUrl?: (options: Parameters<typeof buildAuthorizeUrl>[0]) => string;
  startLoopbackCallback?: (options: LoopbackCallbackOptions) => Promise<LoopbackCallback>;
  exchangeCode?: (options: ExchangeOptions) => Promise<TokenExchange>;
  fetchIdentity: (accessToken: string) => Promise<Identity>;
  /** Test seam: a pre-completed callback (state must still match); skips HTTP. */
  callbackResult?: { code: string; state: string };
  /** Called with the authorize URL before waiting for the browser callback. */
  onAuthorizeUrl?: (url: string) => void;
  /** Local callback port; defaults to the redirect URI's effective port for
   *  loopback, OS-assigned otherwise. Ignored with socketPath. */
  port?: number;
  /**
   * Unix-domain socket for the callback listener (#88); replaces the TCP
   * port. Requires an explicit redirectUri: a socket has no browser URL, so
   * the registered public HTTPS redirect stays the one the provider calls.
   */
  socketPath?: string;
  path?: string;
  timeoutMs?: number;
  /** Exact redirect URI (registered at the provider). Its host, port and path
   *  drive the callback server; a non-loopback host needs https. */
  redirectUri?: string;
  /** Test seam: explicitly allow a non-loopback redirect. Derived from
   *  redirectUri by default; never set by the CLI. */
  allowNonLoopbackRedirect?: boolean;
  /** Extra Host headers accepted by the callback (tunnel hostname). May be
   *  filled after the listener starts, e.g. once the tunnel URL is known. */
  allowedHosts?: readonly string[];
  /** Runs after the listener is bound and before the authorize URL is built;
   *  a returned URI replaces the redirect (e.g. a tunnel URL on that port). */
  onCallbackStarted?: (callback: LoopbackCallback) => Promise<string | undefined>;
  fetchFn?: typeof fetch;
}

export interface ConnectAccountOptions {
  repo: Repository;
  tokenStore: TokenStore;
  loginMethod: LoginMethod;
  appId: string;
  appSecret: string;
  /** Facebook Login for Business configuration (Unified Login); replaces scopes. */
  configId?: string;
  oauthDeps: OAuthDeps;
  now?: () => Date;
}

/** Non-secret account projection; never contains a token or secret. */
export interface AccountView {
  id: string;
  username: string;
  loginMethod: LoginMethod;
  externalAccountId: string;
  igUserId: string;
  accountType: string | null;
  expiresAt: string | null;
  status: string;
  active: boolean;
  capabilities: CapabilityMatrix;
}

function accountView(repo: Repository, accountId: string, activeId: string | null): AccountView {
  const account = repo.getAccount(accountId);
  const metadata = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(accountId), null);
  return {
    id: account.id,
    username: account.username,
    loginMethod: account.loginMethod as LoginMethod,
    externalAccountId: account.externalAccountId,
    igUserId: account.externalAccountId,
    accountType: metadata?.accountType ?? null,
    expiresAt: account.tokenExpiresAt ?? metadata?.expiresAt ?? null,
    status: account.status,
    active: activeId === account.id,
    capabilities: capabilitiesFor(account.loginMethod as LoginMethod),
  };
}

/**
 * Non-secret descriptor of where an account's secret lives. The encrypted
 * file store names the hashed file (the same sha256 as the file name), never
 * a path or the account id.
 */
function tokenRefFor(store: TokenStore, accountId: string): string {
  if (store instanceof MacKeychainTokenStore) return `keychain:${KEYCHAIN_SERVICE}/${accountId}`;
  if (store instanceof EncryptedFileTokenStore) {
    return `file:${createHash("sha256").update(accountId, "utf8").digest("hex")}`;
  }
  return "memory";
}

/**
 * Run one official OAuth flow and link the resulting account. The token is
 * written to the secure store before any DB row; a DB failure removes it again.
 */
export async function connectAccount(options: ConnectAccountOptions): Promise<AccountView> {
  const deps = options.oauthDeps;
  if (!LOGIN_METHODS.includes(options.loginMethod)) {
    throw new AppError(ERROR_CODES.validation, `unknown login method: ${String(options.loginMethod)}`);
  }
  const state = (deps.createState ?? createState)();
  // With a Facebook Login for Business configuration the dashboard owns the
  // granted scopes; the local scope list is never sent, so it must not be
  // recorded as if it had been requested.
  const requestedScopes = options.configId === undefined ? [...LOGIN_SCOPES[options.loginMethod]] : [];
  // One validated source owns redirect host, port and path: the callback
  // listener must accept exactly the public host the provider will call, the
  // port the redirect targets and the exact path.
  const explicitRedirect = deps.redirectUri === undefined || deps.redirectUri === ""
    ? undefined
    : assertRedirectUri(deps.redirectUri, true);
  if (deps.socketPath !== undefined && deps.socketPath.trim() === "") {
    throw new AppError(ERROR_CODES.validation, "callback socket path must be a non-empty string");
  }
  // A socket has no browser-reachable URL of its own: the public HTTPS
  // redirect the provider calls must be explicit, never a guessed loopback.
  if (deps.callbackResult === undefined && deps.socketPath !== undefined && explicitRedirect === undefined) {
    throw new AppError(ERROR_CODES.validation,
      "a callback socket requires an explicit redirect URI (the public HTTPS URL)");
  }
  const redirectPort = explicitRedirect?.port === undefined || explicitRedirect.port === ""
    ? undefined
    : Number(explicitRedirect.port);
  // A loopback redirect is called by the browser directly, so the listener
  // must own exactly its effective port (explicit, else 80/443).
  const loopbackRedirect = explicitRedirect !== undefined && isLoopbackHost(explicitRedirect.hostname);
  if (loopbackRedirect && explicitRedirect.protocol === "https:") {
    throw new AppError(ERROR_CODES.validation,
      "a loopback redirect URI must use http: the callback listener is plain HTTP");
  }
  // The callback listener binds IPv4 127.0.0.1 only; [::1] would never be served.
  if (loopbackRedirect && normalizeHostname(explicitRedirect.hostname) === "::1") {
    throw new AppError(ERROR_CODES.validation,
      "an IPv6 loopback redirect is not supported; use 127.0.0.1 or localhost");
  }
  if (explicitRedirect !== undefined && deps.path !== undefined && deps.path !== explicitRedirect.pathname) {
    throw new AppError(ERROR_CODES.validation,
      `callback path ${deps.path} does not match the redirect URI path ${explicitRedirect.pathname}`);
  }
  const effectiveRedirectPort = loopbackRedirect
    ? redirectPort ?? (explicitRedirect.protocol === "http:" ? 80 : 443)
    : undefined;
  if (explicitRedirect !== undefined && deps.socketPath === undefined && (deps.port === 0 || redirectPort === 0)) {
    // Port 0 in the advertised redirect can never be matched by the listener.
    throw new AppError(ERROR_CODES.validation, "port 0 cannot be used with an explicit redirect URI");
  }
  if (deps.socketPath === undefined && deps.port !== undefined && effectiveRedirectPort !== undefined && deps.port !== effectiveRedirectPort) {
    throw new AppError(ERROR_CODES.validation,
      `callback port ${deps.port} does not match the redirect URI port ${effectiveRedirectPort}`);
  }

  let callback: LoopbackCallback | undefined;
  const allowedHosts = deps.allowedHosts
    ?? (explicitRedirect === undefined || isLoopbackHost(explicitRedirect.hostname)
      ? undefined
      : [normalizeHostname(explicitRedirect.hostname)]);
  // With a pre-completed callback there is no live listener to derive the
  // redirect from; tests may pass their own, otherwise use a loopback default.
  let redirectUri = explicitRedirect?.toString()
    ?? (deps.callbackResult === undefined ? undefined : "http://127.0.0.1/callback");
  if (deps.callbackResult === undefined) {
    const callbackPort = deps.port ?? effectiveRedirectPort;
    callback = await (deps.startLoopbackCallback ?? startLoopbackCallback)({
      state,
      ...(deps.socketPath !== undefined
        ? { socketPath: deps.socketPath }
        : callbackPort === undefined ? {} : { port: callbackPort }),
      path: deps.path ?? explicitRedirect?.pathname ?? DEFAULT_CALLBACK_PATH,
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      ...(allowedHosts === undefined ? {} : { allowedHosts }),
    });
    redirectUri = redirectUri ?? callback.redirectUri;
    if (deps.onCallbackStarted !== undefined) {
      try {
        redirectUri = (await deps.onCallbackStarted(callback)) ?? redirectUri;
      } catch (error) {
        // A listener must not outlive a failed tunnel start (10-minute timer).
        callback.close();
        throw error;
      }
    }
  }
  if (redirectUri === undefined || redirectUri === "") {
    callback?.close();
    throw new AppError(ERROR_CODES.validation, "redirectUri is required");
  }
  let redirectUrl: URL | undefined;
  try {
    redirectUrl = new URL(redirectUri);
  } catch {
    // buildAuthorizeUrl below reports the malformed URI as a validation error.
  }
  const redirectHost = redirectUrl?.hostname;
  // The callback listener is plain HTTP; a loopback https redirect can never
  // reach it (a non-loopback https redirect is the tunnel case).
  if (redirectUrl !== undefined && isLoopbackHost(redirectUrl.hostname) && redirectUrl.protocol === "https:") {
    callback?.close();
    throw new AppError(ERROR_CODES.validation,
      "a loopback redirect URI must use http: the callback listener is plain HTTP");
  }
  // A hook-provided redirect must be accepted by the allowlist it started with.
  if (allowedHosts !== undefined && redirectHost !== undefined &&
      !allowedHosts.map(normalizeHostname).includes(normalizeHostname(redirectHost))) {
    callback?.close();
    throw new AppError(ERROR_CODES.validation, "the redirect host is not accepted by the callback allowlist");
  }
  const allowNonLoopbackRedirect = deps.allowNonLoopbackRedirect
    ?? (redirectHost !== undefined && !isLoopbackHost(redirectHost));

  let authorizeUrl: string;
  try {
    authorizeUrl = (deps.buildAuthorizeUrl ?? buildAuthorizeUrl)({
      appId: options.appId,
      redirectUri,
      state,
      scopes: requestedScopes,
      loginMethod: options.loginMethod,
      allowNonLoopbackRedirect,
      ...(options.configId === undefined ? {} : { configId: options.configId }),
    });
    deps.onAuthorizeUrl?.(authorizeUrl);
  } catch (error) {
    // A listener must not outlive a failed start (it keeps a 10-minute timer).
    callback?.close();
    throw error;
  }

  let codeResult = deps.callbackResult;
  if (codeResult === undefined) {
    const activeCallback = callback;
    if (activeCallback === undefined) throw new AppError(ERROR_CODES.internal, "oauth callback not started");
    try {
      codeResult = await activeCallback.waitForCode();
    } finally {
      activeCallback.close();
    }
  }
  if (!statesMatch(codeResult.state, state)) {
    throw new AppError(ERROR_CODES.validation, "oauth state mismatch");
  }

  const exchanged = await (deps.exchangeCode ?? exchangeCode)({
    code: codeResult.code,
    appSecret: options.appSecret,
    appId: options.appId,
    redirectUri,
    loginMethod: options.loginMethod,
    ...(deps.fetchFn === undefined ? {} : { fetchFn: deps.fetchFn }),
  });
  const identity = await deps.fetchIdentity(exchanged.accessToken);
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const expiresAt = exchanged.expiresInSeconds === null
    ? null
    : new Date(Date.parse(timestamp) + exchanged.expiresInSeconds * 1000).toISOString();
  const token: StoredToken = {
    accessToken: exchanged.accessToken,
    expiresAt,
    issuedAt: timestamp,
    scopes: [...requestedScopes],
    tokenType: exchanged.tokenType,
    refreshedAt: null,
  };

  const existing = options.repo.findAccountByExternalId(identity.externalAccountId);
  if (existing !== null && existing.loginMethod !== options.loginMethod) {
    // Never store one login path's token on another path's account.
    throw new AppError(ERROR_CODES.conflict,
      "account is already connected with a different login method; tokens must not be mixed");
  }
  const accountId = existing?.id ?? newPrefixedId("ac");
  const tokenRef = tokenRefFor(options.tokenStore, accountId);
  const metadata: TokenMetadata = {
    accountId,
    username: identity.username,
    igUserId: identity.externalAccountId,
    loginMethod: options.loginMethod,
    accountType: identity.accountType,
    expiresAt,
    issuedAt: timestamp,
    refreshedAt: null,
    scopes: [...token.scopes],
    tokenType: token.tokenType,
    revoked: false,
    tokenRef,
  };

  await options.tokenStore.set(accountId, token);
  try {
    options.repo.transaction(() => {
      options.repo.upsertAccount({
        id: accountId,
        loginMethod: options.loginMethod,
        externalAccountId: identity.externalAccountId,
        username: identity.username,
        capabilitiesJson: JSON.stringify(capabilitiesFor(options.loginMethod)),
        tokenRef,
        tokenExpiresAt: expiresAt,
        scopesJson: JSON.stringify(token.scopes),
        status: "active",
      });
      options.repo.setSetting(tokenMetadataKey(accountId), metadata);
      if (options.repo.getSetting<string | null>("accounts.active", null) === null) {
        options.repo.setSetting("accounts.active", accountId);
      }
    });
  } catch (error) {
    await options.tokenStore.delete(accountId).catch(() => undefined);
    throw error;
  }
  return accountView(options.repo, accountId, options.repo.getSetting<string | null>("accounts.active", null));
}

export type TokenState = "ok" | "expiring_soon" | "expired" | "revoked" | "locked" | "missing";

export interface AccountStatus extends AccountView {
  expiresAt: string | null;
  daysLeft: number | null;
  state: TokenState;
  reason: string | null;
}

export interface AccountStatusReport {
  activeAccountId: string | null;
  storeStatus: "available" | "locked" | "unsupported";
  accounts: AccountStatus[];
}

function daysUntil(expiresAt: string | null, now: Date): number | null {
  if (expiresAt === null) return null;
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(expiry)) return null;
  return Math.ceil((expiry - now.getTime()) / DAY_MS);
}

/** Per-account token state for the CLI/operator view; never returns tokens. */
export async function listAccountsWithStatus(
  repo: Repository,
  tokenStore: TokenStore,
  now: Date = new Date(),
): Promise<AccountStatusReport> {
  const storeStatus = await tokenStore.status();
  if (storeStatus === "unsupported") {
    throw new AppError(ERROR_CODES.unavailable, UNSUPPORTED_TOKEN_STORE_MESSAGE);
  }
  const accounts = repo.listAccountsDetailed();
  const activeAccountId = repo.getSetting<string | null>("accounts.active", null);
  const rows: AccountStatus[] = [];

  for (const account of accounts) {
    const metadata = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(account.id), null);
    let token: StoredToken | null = null;
    let readLocked = false;
    if (storeStatus === "available") {
      try {
        token = await tokenStore.get(account.id);
      } catch (error) {
        if (error instanceof AppError && /locked/iu.test(error.message)) readLocked = true;
        else throw error;
      }
    }
    const expiresAt = token?.expiresAt ?? metadata?.expiresAt ?? account.tokenExpiresAt;
    const daysLeft = daysUntil(expiresAt, now);
    let state: TokenState;
    let reason: string | null = null;
    if (storeStatus === "locked" || readLocked) {
      state = "locked";
      reason = "keychain locked: unlock or reconnect";
    } else if (metadata?.revoked === true) {
      state = "revoked";
      reason = "token revoked by Meta; reconnect required";
    } else if (account.status === "disconnected" || token === null || metadata === null) {
      state = "missing";
      reason = "no stored token; reconnect required";
    } else if (daysLeft !== null && daysLeft <= 0) {
      state = "expired";
      reason = "token expired; reconnect required";
    } else if (daysLeft !== null && daysLeft < EXPIRING_SOON_DAYS) {
      state = "expiring_soon";
    } else {
      state = "ok";
    }
    rows.push({
      ...accountView(repo, account.id, activeAccountId),
      expiresAt,
      daysLeft,
      state,
      reason,
    });
  }
  return { activeAccountId, storeStatus, accounts: rows };
}

export function switchAccount(repo: Repository, id: string): { activeAccountId: string; username: string } {
  const account = repo.getAccount(id);
  if (account.status === "disconnected") {
    throw new AppError(ERROR_CODES.conflict, "account is disconnected; reconnect before switching");
  }
  repo.setSetting("accounts.active", id);
  return { activeAccountId: id, username: account.username };
}

/** Removes the secret and its metadata; drafts/jobs keep their account_id. */
export async function disconnectAccount(
  repo: Repository,
  tokenStore: TokenStore,
  id: string,
): Promise<{ accountId: string; disconnected: true }> {
  const account = repo.getAccount(id);
  await tokenStore.delete(id);
  repo.transaction(() => {
    repo.deleteSetting(tokenMetadataKey(id));
    repo.setAccountStatus(id, "disconnected");
    if (repo.getSetting<string | null>("accounts.active", null) === id) {
      const next = repo.listAccountsDetailed().find((row) => row.id !== id && row.status !== "disconnected");
      repo.setSetting("accounts.active", next === undefined ? null : next.id);
    }
  });
  return { accountId: account.id, disconnected: true };
}

export type RefreshState = "refreshed" | "ok" | "deferred" | "revoked" | "expired" | "locked" | "missing" | "failed";

export interface RefreshAccountResult {
  accountId: string;
  state: RefreshState;
  reason: string;
  expiresAt?: string | null;
}

export interface RefreshAccountOptions {
  repo: Repository;
  tokenStore: TokenStore;
  accountId: string;
  now?: () => Date;
  fetchFn?: typeof fetch;
  /** Refresh even when the token is not near expiry (login-path rules still apply). */
  force?: boolean;
}

export async function refreshAccount(options: RefreshAccountOptions): Promise<RefreshAccountResult> {
  const { repo, tokenStore, accountId } = options;
  const account = repo.getAccount(accountId);
  const storeStatus = await tokenStore.status();
  if (storeStatus === "unsupported") throw new AppError(ERROR_CODES.unavailable, UNSUPPORTED_TOKEN_STORE_MESSAGE);
  if (storeStatus === "locked") {
    return { accountId, state: "locked", reason: "keychain locked: unlock or reconnect" };
  }
  const metadata = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(accountId), null);
  let token: StoredToken | null;
  try {
    token = await tokenStore.get(accountId);
  } catch (error) {
    if (error instanceof AppError && /locked/iu.test(error.message)) {
      return { accountId, state: "locked", reason: "keychain locked: unlock or reconnect" };
    }
    throw error;
  }
  if (token === null || metadata === null || account.status === "disconnected") {
    return { accountId, state: "missing", reason: "no stored token; reconnect required" };
  }
  if (metadata.revoked) {
    return { accountId, state: "revoked", reason: "token already marked revoked; reconnect required" };
  }

  const clock = options.now ?? (() => new Date());
  const current = clock();
  const expiresAt = token.expiresAt ?? metadata.expiresAt;
  const daysLeft = daysUntil(expiresAt, current);
  if (options.force !== true && (daysLeft === null || daysLeft >= EXPIRING_SOON_DAYS)) {
    return { accountId, state: "ok", reason: "token is not near expiry; no refresh performed" };
  }

  const outcome = await refreshToken({
    token,
    loginMethod: account.loginMethod as LoginMethod,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    now: clock,
  });
  if (!outcome.refreshed) {
    if (outcome.code === "revoked" || outcome.code === "expired") {
      repo.setSetting(tokenMetadataKey(accountId), { ...metadata, revoked: true });
      return {
        accountId,
        state: outcome.code === "revoked" ? "revoked" : "expired",
        reason: outcome.reason,
      };
    }
    const state: RefreshState = outcome.code === "unsupported_login" || outcome.code === "too_young"
      ? "deferred"
      : "failed";
    return { accountId, state, reason: outcome.reason };
  }

  const timestamp = current.toISOString();
  const updated: StoredToken = {
    ...token,
    accessToken: outcome.accessToken,
    expiresAt: outcome.expiresAt,
    issuedAt: timestamp,
    refreshedAt: outcome.refreshedAt,
  };
  await tokenStore.set(accountId, updated);
  repo.transaction(() => {
    repo.updateAccountToken(accountId, {
      tokenExpiresAt: outcome.expiresAt,
      scopesJson: JSON.stringify(updated.scopes),
    });
    repo.setSetting(tokenMetadataKey(accountId), {
      ...metadata,
      expiresAt: outcome.expiresAt,
      issuedAt: timestamp,
      refreshedAt: outcome.refreshedAt,
      revoked: false,
    });
  });
  return { accountId, state: "refreshed", reason: outcome.reason, ...(outcome.expiresAt === null ? {} : { expiresAt: outcome.expiresAt }) };
}

/**
 * Guard used by callers that publish for a specific account. Deliberately not
 * wired into the existing pipeline (#20) so legacy unassigned drafts keep
 * working; assign account ids before relying on this check.
 */
export function assertAccountMatches(
  draftAccountId: string | null | undefined,
  activeAccountId: string | null | undefined,
): void {
  if (activeAccountId === null || activeAccountId === undefined || activeAccountId === "") {
    throw new AppError(ERROR_CODES.policy, "no active account: connect and switch an account first");
  }
  if (draftAccountId !== null && draftAccountId !== undefined && draftAccountId !== activeAccountId) {
    throw new AppError(ERROR_CODES.policy, "draft belongs to a different account", {
      draftAccountId,
      activeAccountId,
    });
  }
}
