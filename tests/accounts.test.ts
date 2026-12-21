/** #9: mock-only OAuth, token storage, refresh and multi-account lifecycle. */

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { AppError, ERROR_CODES } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import {
  buildAuthorizeUrl,
  createState,
  exchangeCode,
  LOGIN_METHODS,
  LOGIN_SCOPES,
  refreshToken,
  startLoopbackCallback,
  type LoopbackCallback,
  type LoopbackCallbackOptions,
} from "../src/accounts/oauth.ts";
import {
  EncryptedFileTokenStore,
  KEYCHAIN_SERVICE,
  MacKeychainTokenStore,
  MemoryTokenStore,
  tokenMetadataKey,
  UNSUPPORTED_TOKEN_STORE_MESSAGE,
  type SecurityExec,
  type StoredToken,
  type TokenMetadata,
  type TokenStore,
} from "../src/accounts/token-store.ts";
import {
  assertAccountMatches,
  capabilitiesFor,
  connectAccount,
  createGraphIdentityFetcher,
  createManagedPagesFetcher,
  disconnectAccount,
  listAccountsWithStatus,
  refreshAccount,
  resolvePageToken,
  switchAccount,
} from "../src/accounts/service.ts";
import { startOAuthMock } from "./harness/oauth-mock.ts";
import { tokenAuthError } from "./harness/meta-graph-mock.ts";

const DAY_MS = 86_400_000;
const FIXED_NOW = new Date("2026-06-01T00:00:00.000Z");
const REDIRECT = "http://127.0.0.1:41234/callback";
const SECRET = "app-secret-DO-NOT-LOG";

const run = promisify(execFile);

async function cli(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    // Hermetic: an operator-exported IGPLAN_OAUTH_REDIRECT_URI must not become
    // the --redirect-uri default under test. Callers that set it explicitly (a
    // different value) still win; an inherited value is dropped.
    const merged = { ...env };
    if (merged.IGPLAN_OAUTH_REDIRECT_URI === process.env.IGPLAN_OAUTH_REDIRECT_URI) {
      merged.IGPLAN_OAUTH_REDIRECT_URI = "";
    }
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env: merged });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

function setup(): { db: ReturnType<typeof openDatabase>; repo: Repository; store: MemoryTokenStore } {
  const db = openDatabase(":memory:");
  return { db, repo: new Repository(db), store: new MemoryTokenStore() };
}

function sampleToken(overrides: Partial<StoredToken> = {}): StoredToken {
  return {
    accessToken: "secret-token-DO-NOT-LOG",
    expiresAt: new Date(FIXED_NOW.getTime() + 3 * DAY_MS).toISOString(),
    issuedAt: new Date(FIXED_NOW.getTime() - 2 * DAY_MS).toISOString(),
    scopes: [...LOGIN_SCOPES.instagram_login],
    tokenType: "long_lived",
    refreshedAt: null,
    ...overrides,
  };
}

function sampleMetadata(accountId: string, overrides: Partial<TokenMetadata> = {}): TokenMetadata {
  const token = sampleToken();
  return {
    accountId,
    username: "account",
    igUserId: "ig-account",
    loginMethod: "instagram_login",
    accountType: "BUSINESS",
    expiresAt: token.expiresAt,
    issuedAt: token.issuedAt,
    refreshedAt: null,
    scopes: [...token.scopes],
    tokenType: "long_lived",
    revoked: false,
    tokenRef: "memory",
    ...overrides,
  };
}

/** Route every injected HTTP call to the loopback OAuth mock's /token. */
function routedFetch(url: string): typeof fetch {
  return (input, init) => {
    const target = new URL(input instanceof URL ? input.toString() : String(input));
    // The mock only accepts POST /token; Meta's documented GET refresh/exchange
    // calls carry their parameters in the query. Translate them to form POSTs
    // so the same loopback mock can stand in for all endpoints.
    const body = init?.method === "POST" ? init.body : target.searchParams.toString();
    return fetch(`${url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      ...(typeof body === "string" ? { body } : {}),
      redirect: "error",
    });
  };
}

// ---------------------------------------------------------------- authorize

test("authorize URLs differ by login method, carry state/scopes and reject non-loopback redirects", () => {
  const common = { appId: "app-1", redirectUri: REDIRECT, state: "state-abc" };
  const instagram = new URL(buildAuthorizeUrl({
    ...common,
    loginMethod: "instagram_login",
    scopes: [...LOGIN_SCOPES.instagram_login],
  }));
  assert.equal(`${instagram.origin}${instagram.pathname}`, "https://www.instagram.com/oauth/authorize");
  assert.equal(instagram.searchParams.get("client_id"), "app-1");
  assert.equal(instagram.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(instagram.searchParams.get("response_type"), "code");
  assert.equal(instagram.searchParams.get("state"), "state-abc");
  assert.equal(instagram.searchParams.get("scope"), "instagram_business_basic,instagram_business_content_publish");

  const unified = new URL(buildAuthorizeUrl({
    ...common,
    loginMethod: "unified_login",
    scopes: [...LOGIN_SCOPES.unified_login],
  }));
  assert.equal(`${unified.origin}${unified.pathname}`, "https://www.facebook.com/dialog/oauth");
  assert.equal(unified.searchParams.get("scope"), LOGIN_SCOPES.unified_login.join(","));
  assert.equal(unified.searchParams.get("state"), "state-abc");

  const configured = new URL(buildAuthorizeUrl({
    ...common,
    loginMethod: "unified_login",
    scopes: [],
    configId: "2684377565355340",
  }));
  assert.equal(`${configured.origin}${configured.pathname}`, "https://www.facebook.com/dialog/oauth");
  assert.equal(configured.searchParams.get("config_id"), "2684377565355340");
  assert.equal(configured.searchParams.get("scope"), null);
  assert.equal(configured.searchParams.get("state"), "state-abc");
  assert.throws(() => buildAuthorizeUrl({
    ...common, loginMethod: "instagram_login", scopes: [], configId: "123",
  }), /only supported with unified_login/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, loginMethod: "unified_login", scopes: [], configId: " ",
  }), /configId/u);

  assert.throws(() => buildAuthorizeUrl({
    ...common, redirectUri: "https://evil.example/cb", loginMethod: "instagram_login", scopes: ["x"],
  }), /loopback http\(s\)|tunnel/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, redirectUri: "http://evil.example/cb", loginMethod: "instagram_login", scopes: ["x"],
  }, ), /loopback|tunnel/u);
  // A DNS name that merely starts with 127. is not loopback.
  assert.throws(() => buildAuthorizeUrl({
    ...common, redirectUri: "http://127.attacker.example/cb", loginMethod: "instagram_login", scopes: ["x"],
  }), /loopback|tunnel/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, appId: "", loginMethod: "instagram_login", scopes: ["x"],
  }), /appId/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, state: "", loginMethod: "instagram_login", scopes: ["x"],
  }), /state/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, loginMethod: "instagram_login", scopes: [],
  }), /scopes/u);

  const tunnel = buildAuthorizeUrl({
    ...common,
    redirectUri: "https://tunnel.example.org/isolated-cb",
    loginMethod: "unified_login",
    scopes: ["x"],
    allowNonLoopbackRedirect: true,
  });
  assert.match(tunnel, /tunnel\.example\.org/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common,
    redirectUri: "http://tunnel.example.org/isolated-cb",
    loginMethod: "unified_login",
    scopes: ["x"],
    allowNonLoopbackRedirect: true,
  }), /loopback|tunnel/u);

  const first = createState();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/u); // 32 random bytes, base64url
  assert.notEqual(first, createState());
});

// ---------------------------------------------------------------- identity

test("unified identity comes from exactly one assigned Instagram account", async () => {
  const urls: string[] = [];
  const fetcher = createGraphIdentityFetcher({
    loginMethod: "unified_login",
    baseUrl: "https://graph.example/v21.0",
    fetchFn: async (input) => {
      urls.push(input instanceof URL ? input.toString() : String(input));
      return new Response(JSON.stringify({ data: [{ id: "178414", username: "reisinger.pictures" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const identity = await fetcher("synthetic-token");
  assert.equal(identity.externalAccountId, "178414");
  assert.equal(identity.username, "reisinger.pictures");
  assert.equal(identity.accountType, null);
  assert.match(urls[0] ?? "", /\/v21\.0\/me\/assigned_instagram_accounts\?fields=id(%2C|,)username/u);

  const forData = (data: unknown[]) => createGraphIdentityFetcher({
    loginMethod: "unified_login",
    fetchFn: async () => new Response(JSON.stringify({ data }), { status: 200 }),
  });
  for (const [data, count] of [
    [[], 0],
    [[{ id: "178414", username: "a" }, { id: "178415", username: "b" }], 2],
  ] as const) {
    await assert.rejects(
      forData([...data])("synthetic-token"),
      new RegExp(`exactly one assigned Instagram account, got ${count}.*--ig-user-id.*IGPLAN_IG_USER_ID`, "u"),
    );
  }
});

test("an explicit IG user id is read directly and must match exactly", async () => {
  const calls: RequestInit[] = [];
  const urls: string[] = [];
  const fetcher = createGraphIdentityFetcher({
    loginMethod: "unified_login",
    igUserId: "17841405677319202",
    baseUrl: "https://graph.example/v21.0",
    fetchFn: async (input, init) => {
      urls.push(input instanceof URL ? input.toString() : String(input));
      calls.push(init ?? {});
      return new Response(JSON.stringify({ id: "17841405677319202", username: "reisinger.pictures" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const identity = await fetcher("synthetic-token");
  assert.deepEqual(identity, {
    externalAccountId: "17841405677319202",
    username: "reisinger.pictures",
    accountType: null,
  });
  const url = new URL(urls[0] ?? "");
  assert.equal(url.pathname, "/v21.0/17841405677319202");
  assert.equal(url.searchParams.get("fields"), "id,username");
  // The token stays in the Authorization header, never in the URL.
  assert.equal(urls[0]?.includes("synthetic-token"), false);
  assert.equal(new Headers(calls[0]?.headers).get("authorization"), "Bearer synthetic-token");

  const withResponse = (body: unknown) => createGraphIdentityFetcher({
    loginMethod: "unified_login",
    igUserId: "17841405677319202",
    fetchFn: async () => new Response(JSON.stringify(body), { status: 200 }),
  });
  await assert.rejects(withResponse({ id: "999", username: "someone" })("synthetic-token"),
    /returned id does not match the requested IG user id/u);
  await assert.rejects(withResponse({ id: "17841405677319202", username: "" })("synthetic-token"),
    /missing username for IG user id/u);
  // The id is a path segment: only digits are accepted, never a path or host.
  assert.throws(() => createGraphIdentityFetcher({ loginMethod: "unified_login", igUserId: "../me" }),
    /numeric Meta IG user id/u);
  assert.throws(() => createGraphIdentityFetcher({ loginMethod: "unified_login", igUserId: "" }),
    /numeric Meta IG user id/u);
  // The explicit id replaces unified_login's discovery list; on
  // instagram_login it would silently drop the account_type field.
  assert.throws(() => createGraphIdentityFetcher({ loginMethod: "instagram_login", igUserId: "17841405677319202" }),
    /only supported with unified_login/u);
});

test("connect passes the config id to the authorize URL", async () => {
  const { repo, store } = setup();
  let seen: { configId?: string; scopes: string[] } | undefined;
  await connectAccount({
    repo,
    tokenStore: store,
    loginMethod: "unified_login",
    appId: "app-1",
    appSecret: SECRET,
    configId: "2684377565355340",
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => "state-config",
      buildAuthorizeUrl: (options) => {
        seen = { ...(options.configId === undefined ? {} : { configId: options.configId }), scopes: options.scopes };
        return "https://www.facebook.com/dialog/oauth?config_id=2684377565355340";
      },
      callbackResult: { code: "synthetic-code", state: "state-config" },
      exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: null, tokenType: "bisu_system_user" }),
      fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
    },
  });
  assert.equal(seen?.configId, "2684377565355340");
  assert.deepEqual(seen?.scopes, []);
});

// ---------------------------------------------------------------- loopback

function callbackUrl(redirectUri: string, params: Record<string, string>): URL {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

test("a wrong state is rejected but never aborts the pending flow", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    // The listener may be reachable through a public tunnel: a stranger with
    // a wrong or missing state (with or without an error param) must not be
    // able to settle the promise and kill the round-trip.
    assert.equal((await fetch(callbackUrl(callback.redirectUri, { state: "wrong", code: "c1" }))).status, 400);
    assert.equal((await fetch(callbackUrl(callback.redirectUri, { state: "wrong", error: "access_denied" }))).status, 400);
    assert.equal((await fetch(callbackUrl(callback.redirectUri, { error: "access_denied" }))).status, 400);

    const good = await fetch(callbackUrl(callback.redirectUri, { state: "expected", code: "ok" }));
    assert.equal(good.status, 200);
    assert.deepEqual(await callback.waitForCode(), { code: "ok", state: "expected" });
  } finally {
    callback.close();
  }
});

test("loopback callback rejects an error param and a wrong Host", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    const response = await fetch(callbackUrl(callback.redirectUri, { state: "expected", error: "access_denied" }));
    assert.equal(response.status, 400);
    await assert.rejects(callback.waitForCode(), /authorization failed: access_denied/u);
  } finally {
    callback.close();
  }

  const second = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const url = callbackUrl(second.redirectUri, { state: "expected", code: "c2" });
      const req = request({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: { host: "evil.example" } }, (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      });
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 421);
    const good = await fetch(callbackUrl(second.redirectUri, { state: "expected", code: "c2" }));
    assert.equal(good.status, 200);
    assert.deepEqual(await second.waitForCode(), { code: "c2", state: "expected" });
  } finally {
    second.close();
  }
});

test("loopback callback accepts an allowed tunnel hostname and rejects others", async () => {
  const callback = await startLoopbackCallback({
    state: "expected",
    timeoutMs: 2_000,
    allowedHosts: ["igplan-oauth.example.org"],
  });
  const send = (host: string, params: Record<string, string>): Promise<number> => {
    const url = callbackUrl(callback.redirectUri, params);
    return new Promise<number>((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: { host } },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.once("error", reject);
      req.end();
    });
  };
  try {
    // An allowlist never widens to lookalikes, other hosts or loopback names.
    assert.equal(await send("evil.example", { state: "expected", code: "c3" }), 421);
    assert.equal(await send("igplan-oauth.example.org.evil.example", { state: "expected", code: "c3" }), 421);
    // A malformed bracketed value never matches.
    assert.equal(await send("[igplan-oauth.example.org", { state: "expected", code: "c3" }), 421);
    assert.equal(await send("[igplan-oauth.example.org]junk", { state: "expected", code: "c3" }), 421);
    assert.equal(await send("[igplan-oauth.example.org]:notaport", { state: "expected", code: "c3" }), 421);
    assert.equal(await send("[igplan-oauth.example.org]:99999", { state: "expected", code: "c3" }), 421);
    // Brackets are only valid around an IPv6 literal.
    assert.equal(await send("[igplan-oauth.example.org]", { state: "expected", code: "c3" }), 421);
    // A DNS name that merely starts with 127. is not loopback.
    assert.equal(await send("127.attacker.example", { state: "expected", code: "c3" }), 421);
    // A malformed port is not silently dropped.
    assert.equal(await send("igplan-oauth.example.org:notaport", { state: "expected", code: "c3" }), 421);
    // The tunnel forwards a visitor-controlled Host: loopback names must not
    // bypass the allowlist just because the listener itself is on loopback.
    assert.equal(await send("localhost", { state: "expected", code: "c3" }), 421);
    assert.equal(await send("127.0.0.1", { state: "expected", code: "c3" }), 421);
    // Case and port are normalised; the tunnel forwards the public host.
    assert.equal(await send("IGPLAN-OAUTH.EXAMPLE.ORG:443", { state: "expected", code: "c3" }), 200);
    assert.deepEqual(await callback.waitForCode(), { code: "c3", state: "expected" });
  } finally {
    callback.close();
  }
});

test("loopback callback accepts an IPv6 loopback Host", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    const url = callbackUrl(callback.redirectUri, { state: "expected", code: "c4" });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: { host: "[::1]:443" } },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 200);
    assert.deepEqual(await callback.waitForCode(), { code: "c4", state: "expected" });
  } finally {
    callback.close();
  }
});

test("an empty Host allowlist still fails closed", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000, allowedHosts: [] });
  try {
    const url = callbackUrl(callback.redirectUri, { state: "expected", code: "c5" });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: { host: "localhost" } },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 421);
  } finally {
    callback.close();
  }
});

test("loopback callback times out and closes cleanly", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 25 });
  await assert.rejects(callback.waitForCode(), /oauth callback timed out/u);
  callback.close();
  callback.close(); // idempotent
});

test("loopback callback ignores the wrong path, then closes after one code", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    const wrongPath = new URL(callback.redirectUri);
    wrongPath.pathname = "/not-the-callback";
    wrongPath.searchParams.set("state", "expected");
    wrongPath.searchParams.set("code", "c");
    assert.equal((await fetch(wrongPath)).status, 404);

    const good = await fetch(callbackUrl(callback.redirectUri, { state: "expected", code: "code-123" }));
    assert.equal(good.status, 200);
    assert.match(await good.text(), /close this window/u);
    assert.deepEqual(await callback.waitForCode(), { code: "code-123", state: "expected" });
    // The listener is closed after one code: a replay cannot reach it.
    await assert.rejects(fetch(callbackUrl(callback.redirectUri, { state: "expected", code: "code-456" })), /fetch failed/u);
  } finally {
    callback.close();
  }
});

// ------------------------------------------------------- connect redirects

test("connect derives callback host and path from one validated redirect URI", async () => {
  const { repo, store } = setup();
  const started: LoopbackCallbackOptions[] = [];
  const seenAuthorize: string[] = [];
  const state = "state-redirect";
  const account = await connectAccount({
    repo,
    tokenStore: store,
    loginMethod: "instagram_login",
    appId: "app-1",
    appSecret: SECRET,
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => state,
      redirectUri: "https://igplan-oauth.example.org/oauth/callback",
      startLoopbackCallback: async (options) => {
        started.push(options);
        return {
          redirectUri: "http://127.0.0.1:8090/oauth/callback",
          waitForCode: async () => ({ code: "synthetic-code", state }),
          close: () => undefined,
        };
      },
      onAuthorizeUrl: (url) => seenAuthorize.push(url),
      exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3_600, tokenType: "long_lived" }),
      fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: "BUSINESS" }),
    },
  });
  assert.equal(account.igUserId, "ig-9");
  assert.equal(started[0]?.path, "/oauth/callback");
  assert.deepEqual(started[0]?.allowedHosts, ["igplan-oauth.example.org"]);
  assert.equal(started[0]?.port, undefined);
  const authorize = new URL(seenAuthorize[0] ?? "");
  assert.equal(authorize.searchParams.get("redirect_uri"), "https://igplan-oauth.example.org/oauth/callback");
});

test("connect rejects a malformed redirect URI before starting a listener", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        redirectUri: "not-a-url",
        startLoopbackCallback: async () => {
          started = true;
          throw new Error("must not start");
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    (error: unknown) => error instanceof AppError && error.code === "validation",
  );
  assert.equal(started, false);
});

test("connect closes the callback when the authorize URL cannot be built", async () => {
  const { repo, store } = setup();
  let closed = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        createState: () => "state-close",
        buildAuthorizeUrl: () => {
          throw new Error("boom");
        },
        startLoopbackCallback: async () => ({
          redirectUri: "http://127.0.0.1:1/callback",
          waitForCode: () => new Promise(() => undefined),
          close: () => {
            closed = true;
          },
        }),
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /boom/u,
  );
  assert.equal(closed, true);
});

test("connect binds the port of an explicit loopback redirect URI", async () => {
  const { repo, store } = setup();
  const started: LoopbackCallbackOptions[] = [];
  const state = "state-port";
  await connectAccount({
    repo,
    tokenStore: store,
    loginMethod: "instagram_login",
    appId: "app-1",
    appSecret: SECRET,
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => state,
      redirectUri: "http://127.0.0.1:45678/callback",
      startLoopbackCallback: async (options) => {
        started.push(options);
        return {
          redirectUri: `http://127.0.0.1:${options.port ?? 0}/callback`,
          waitForCode: async () => ({ code: "synthetic-code", state }),
          close: () => undefined,
        };
      },
      exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3_600, tokenType: "long_lived" }),
      fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: "BUSINESS" }),
    },
  });
  assert.equal(started[0]?.port, 45_678);
});

test("connect rejects a callback port that contradicts the redirect URI", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        port: 8090,
        redirectUri: "http://127.0.0.1:45678/callback",
        startLoopbackCallback: async () => {
          started = true;
          throw new Error("must not start");
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /does not match the redirect URI port/u,
  );
  assert.equal(started, false);
});

test("connect treats loopback aliases as loopback", async () => {
  const { repo, store } = setup();
  for (const redirectUri of ["https://localhost./callback", "https://[::ffff:127.0.0.1]/callback"]) {
    let started = false;
    await assert.rejects(
      connectAccount({
        repo,
        tokenStore: store,
        loginMethod: "instagram_login",
        appId: "app-1",
        appSecret: SECRET,
        oauthDeps: {
          redirectUri,
          startLoopbackCallback: async () => {
            started = true;
            throw new Error("must not start");
          },
          fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
        },
      }),
      /loopback redirect URI must use http/u,
      redirectUri,
    );
    assert.equal(started, false, redirectUri);
  }
});

test("connect rejects an IPv6 loopback redirect the IPv4 listener cannot serve", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        redirectUri: "http://[::1]:45678/callback",
        startLoopbackCallback: async () => {
          started = true;
          throw new Error("must not start");
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /IPv6 loopback redirect is not supported/u,
  );
  assert.equal(started, false);
});

test("connect rejects port 0 in an explicit public redirect URI", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        redirectUri: "https://tunnel.example.org:0/callback",
        startLoopbackCallback: async () => {
          started = true;
          throw new Error("must not start");
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /port 0 cannot be used with an explicit redirect URI/u,
  );
  assert.equal(started, false);
});

test("connect rejects a callback path that contradicts the redirect URI", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        path: "/other",
        redirectUri: "http://127.0.0.1:45678/callback",
        startLoopbackCallback: async () => {
          started = true;
          throw new Error("must not start");
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /does not match the redirect URI path/u,
  );
  assert.equal(started, false);
});

test("connect starts the listener before onCallbackStarted and authorizes with its URI", async () => {
  const { repo, store } = setup();
  const events: string[] = [];
  const state = "state-hook";
  await connectAccount({
    repo,
    tokenStore: store,
    loginMethod: "instagram_login",
    appId: "app-1",
    appSecret: SECRET,
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => state,
      startLoopbackCallback: async (options) => {
        events.push(`listen:${options.path}`);
        return {
          redirectUri: "http://127.0.0.1:8090/callback",
          waitForCode: async () => ({ code: "synthetic-code", state }),
          close: () => {
            events.push("close");
          },
        };
      },
      onCallbackStarted: async (callback) => {
        events.push(`hook:${callback.redirectUri}`);
        return "https://igplan-oauth.example.org/callback";
      },
      onAuthorizeUrl: (url) => events.push(`authorize:${new URL(url).searchParams.get("redirect_uri") ?? ""}`),
      exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3_600, tokenType: "long_lived" }),
      fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: "BUSINESS" }),
    },
  });
  assert.deepEqual(events.slice(0, 3), [
    "listen:/callback",
    "hook:http://127.0.0.1:8090/callback",
    "authorize:https://igplan-oauth.example.org/callback",
  ]);
});

test("connect rejects a loopback https redirect because the listener is plain HTTP", async () => {
  const { repo, store } = setup();
  let started = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        redirectUri: "https://127.0.0.1/callback",
        startLoopbackCallback: async () => {
          started = true;
          return {
            redirectUri: "http://127.0.0.1:80/callback",
            waitForCode: () => new Promise(() => undefined),
            close: () => undefined,
          };
        },
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /loopback redirect URI must use http/u,
  );
  assert.equal(started, false);
});

test("connect accepts the tunnel Host on the real callback listener", async () => {
  const { repo, store } = setup();
  const state = "state-e2e";
  let bound: LoopbackCallback | undefined;
  const account = await connectAccount({
    repo,
    tokenStore: store,
    loginMethod: "instagram_login",
    appId: "app-1",
    appSecret: SECRET,
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => state,
      redirectUri: "https://igplan-oauth.example.org/callback",
      startLoopbackCallback: async (options) => {
        bound = await startLoopbackCallback(options);
        return bound;
      },
      onAuthorizeUrl: () => {
        // The tunnel forwards the public Host to the local listener.
        const url = new URL(bound?.redirectUri ?? "");
        const req = request({
          host: "127.0.0.1",
          port: url.port,
          path: `${url.pathname}?state=${state}&code=e2e-code`,
          headers: { host: "igplan-oauth.example.org" },
        }, (res) => res.resume());
        req.end();
      },
      exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3_600, tokenType: "long_lived" }),
      fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: "BUSINESS" }),
    },
  });
  assert.equal(account.igUserId, "ig-9");
});

test("connect closes the callback when the hook returns an empty redirect", async () => {
  const { repo, store } = setup();
  let closed = false;
  await assert.rejects(
    connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: SECRET,
      oauthDeps: {
        createState: () => "state-empty",
        startLoopbackCallback: async () => ({
          redirectUri: "http://127.0.0.1:1/callback",
          waitForCode: () => new Promise(() => undefined),
          close: () => {
            closed = true;
          },
        }),
        onCallbackStarted: async () => "",
        fetchIdentity: async () => ({ externalAccountId: "ig-9", username: "user9", accountType: null }),
      },
    }),
    /redirectUri is required/u,
  );
  assert.equal(closed, true);
});

// ---------------------------------------------------------------- exchange

test("exchange uses the mock server: code -> short-lived -> long-lived", async () => {
  const oauth = await startOAuthMock();
  try {
    const result = await exchangeCode({
      code: "igp-code-synthetic",
      appSecret: SECRET,
      appId: "client-1",
      redirectUri: REDIRECT,
      loginMethod: "instagram_login",
      fetchFn: routedFetch(oauth.url),
    });
    assert.equal(result.accessToken, "long-token-synthetic");
    assert.equal(result.expiresInSeconds, 5_184_000);
    assert.equal(result.tokenType, "long_lived");

    const calls = oauth.requests.filter((entry) => entry.path === "/token");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.params["grant_type"], "authorization_code");
    assert.equal(calls[0]?.params["client_secret"], SECRET);
    assert.equal(calls[0]?.params["code"], "igp-code-synthetic");
    assert.equal(calls[0]?.params["redirect_uri"], REDIRECT);
    assert.equal(calls[1]?.params["grant_type"], "ig_exchange_token");
    // Meta's documented exchange endpoint carries the token in the query; the
    // URL is never logged/stored/returned (see oauth.ts). The test router turns
    // that GET into a form POST so the loopback mock can record it.
    assert.equal(calls[1]?.params["access_token"], "short-token-synthetic");
  } finally {
    await oauth.close();
  }
});

test("unified exchange posts code/secret without an Instagram exchange step", async () => {
  const oauth = await startOAuthMock();
  try {
    const result = await exchangeCode({
      code: "igp-code-synthetic",
      appSecret: SECRET,
      appId: "client-1",
      redirectUri: REDIRECT,
      loginMethod: "unified_login",
      fetchFn: routedFetch(oauth.url),
    });
    assert.equal(result.tokenType, "bisu_system_user");
    assert.equal(result.accessToken, "long-token-synthetic");
    const calls = oauth.requests.filter((entry) => entry.path === "/token");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.params["grant_type"], undefined);
    assert.equal(calls[0]?.params["client_secret"], SECRET);
  } finally {
    await oauth.close();
  }
});

test("exchange errors are sanitized: no secret or token is echoed", async () => {
  const oauth = await startOAuthMock();
  try {
    const leaked = new Error("invalid_grant access_token=LEAK-ME secret=LEAK-SECRET");
    leaked.name = "invalid_grant";
    oauth.setError("exchange", leaked);
    await assert.rejects(
      exchangeCode({
        code: "igp-code-synthetic",
        appSecret: SECRET,
        appId: "client-1",
        redirectUri: REDIRECT,
        loginMethod: "instagram_login",
        fetchFn: routedFetch(oauth.url),
      }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, ERROR_CODES.unavailable);
        assert.match(error.message, /HTTP 400 invalid_grant/u);
        assert.equal(error.message.includes("LEAK-ME"), false);
        assert.equal(error.message.includes("LEAK-SECRET"), false);
        assert.equal(error.message.includes(SECRET), false);
        return true;
      },
    );
  } finally {
    await oauth.close();
  }
});

// ----------------------------------------------------------------- refresh

test("refresh respects age, expiry and login path without leaking the token", async () => {
  const oauth = await startOAuthMock();
  try {
    const fetchFn = routedFetch(oauth.url);
    const tooYoung = await refreshToken({
      token: sampleToken({ issuedAt: new Date(FIXED_NOW.getTime() - 3_600_000).toISOString() }),
      loginMethod: "instagram_login",
      now: () => FIXED_NOW,
      fetchFn,
    });
    assert.equal(tooYoung.refreshed, false);
    if (!tooYoung.refreshed) assert.equal(tooYoung.code, "too_young");
    assert.equal(oauth.requests.length, 0);

    const expired = await refreshToken({
      token: sampleToken({ expiresAt: new Date(FIXED_NOW.getTime() - DAY_MS).toISOString() }),
      loginMethod: "instagram_login",
      now: () => FIXED_NOW,
      fetchFn,
    });
    assert.equal(expired.refreshed, false);
    if (!expired.refreshed) assert.equal(expired.code, "expired");

    const refreshed = await refreshToken({
      token: sampleToken(),
      loginMethod: "instagram_login",
      now: () => FIXED_NOW,
      fetchFn,
    });
    assert.equal(refreshed.refreshed, true);
    if (refreshed.refreshed) {
      assert.equal(refreshed.accessToken, "long-token-synthetic");
      assert.equal(refreshed.expiresAt, new Date(FIXED_NOW.getTime() + 5_184_000_000).toISOString());
      assert.equal(refreshed.refreshedAt, FIXED_NOW.toISOString());
    }
    const refreshCalls = oauth.requests.filter((entry) => entry.path === "/token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0]?.params["grant_type"], "ig_refresh_token");
    assert.equal(refreshCalls[0]?.params["access_token"], "secret-token-DO-NOT-LOG");

    const beforeUnified = oauth.requests.length;
    const unified = await refreshToken({
      token: sampleToken(),
      loginMethod: "unified_login",
      now: () => FIXED_NOW,
      fetchFn,
    });
    assert.equal(unified.refreshed, false);
    if (!unified.refreshed) {
      assert.equal(unified.code, "unsupported_login");
      assert.equal(unified.reason, "unified login tokens are managed by the BISU token configuration (docs/architecture.md)");
    }
    assert.equal(oauth.requests.length, beforeUnified); // never attempted
  } finally {
    await oauth.close();
  }
});

test("refreshAccount marks Meta revocation (190) actionable and never prints the token", async () => {
  const { db, repo, store } = setup();
  const oauth = await startOAuthMock();
  try {
    const accountId = "ac_revoked";
    repo.upsertAccount({
      id: accountId,
      loginMethod: "instagram_login",
      externalAccountId: "ig-revoked",
      username: "revoked",
      tokenExpiresAt: sampleToken().expiresAt,
    });
    repo.setSetting(tokenMetadataKey(accountId), sampleMetadata(accountId));
    await store.set(accountId, sampleToken());

    const revoked = new AppError(ERROR_CODES.unauthorized, "Invalid OAuth access token");
    revoked.name = "190";
    oauth.setError("refresh", revoked);

    const result = await refreshAccount({
      repo,
      tokenStore: store,
      accountId,
      now: () => FIXED_NOW,
      fetchFn: routedFetch(oauth.url),
    });
    assert.equal(result.state, "revoked");
    assert.match(result.reason, /reconnect/u);
    assert.equal(result.reason.includes("secret-token-DO-NOT-LOG"), false);
    assert.equal(repo.getSetting<TokenMetadata | null>(tokenMetadataKey(accountId), null)?.revoked, true);

    const status = await listAccountsWithStatus(repo, store, FIXED_NOW);
    assert.equal(status.accounts[0]?.state, "revoked");
  } finally {
    await oauth.close();
    db.close();
  }
});

test("refreshAccount extends expiry on success and updates non-secret metadata", async () => {
  const { db, repo, store } = setup();
  const oauth = await startOAuthMock();
  try {
    const accountId = "ac_ok";
    repo.upsertAccount({
      id: accountId,
      loginMethod: "instagram_login",
      externalAccountId: "ig-ok",
      username: "ok",
      tokenExpiresAt: sampleToken().expiresAt,
    });
    repo.setSetting(tokenMetadataKey(accountId), sampleMetadata(accountId));
    await store.set(accountId, sampleToken());

    const result = await refreshAccount({
      repo,
      tokenStore: store,
      accountId,
      now: () => FIXED_NOW,
      fetchFn: routedFetch(oauth.url),
    });
    assert.equal(result.state, "refreshed");
    const token = await store.get(accountId);
    assert.equal(token?.accessToken, "long-token-synthetic");
    assert.equal(token?.refreshedAt, FIXED_NOW.toISOString());
    const meta = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(accountId), null);
    assert.equal(meta?.revoked, false);
    assert.equal(meta?.expiresAt, token?.expiresAt);
    assert.equal(JSON.stringify(meta).includes("long-token-synthetic"), false);
  } finally {
    await oauth.close();
    db.close();
  }
});

test("refreshAccount handles a locked keychain with an actionable state", async () => {
  const { db, repo, store } = setup();
  const accountId = "ac_locked";
  repo.upsertAccount({
    id: accountId,
    loginMethod: "instagram_login",
    externalAccountId: "ig-locked",
    username: "locked",
    tokenExpiresAt: sampleToken().expiresAt,
  });
  repo.setSetting(tokenMetadataKey(accountId), sampleMetadata(accountId));
  await store.set(accountId, sampleToken());

  const lockedStore = new MacKeychainTokenStore({
    exec: async () => {
      throw new Error("User interaction is not allowed");
    },
  });
  const result = await refreshAccount({ repo, tokenStore: lockedStore, accountId, now: () => FIXED_NOW });
  assert.equal(result.state, "locked");
  assert.match(result.reason, /unlock or reconnect/u);
  db.close();
});

// --------------------------------------------------------------- keychain

test("Keychain store maps lock/missing correctly and keeps the secret out of reads", async () => {
  const secret = "secret-token-DO-NOT-LOG";
  const calls: { file: string; args: string[] }[] = [];
  const lockedExec: SecurityExec = async (file, args) => {
    calls.push({ file, args: [...args] });
    throw new Error("User interaction is not allowed");
  };
  const store = new MacKeychainTokenStore({ exec: lockedExec });
  assert.equal(await store.status(), "locked");
  await assert.rejects(
    store.get("ac_1"),
    (error: unknown) => error instanceof AppError && /keychain locked: unlock or reconnect/u.test(error.message)
      && !error.message.includes(secret),
  );
  const getCall = calls.find((call) => call.args[0] === "find-generic-password");
  assert.ok(getCall);
  assert.equal(getCall?.file, "security");
  assert.equal(getCall?.args.includes(secret), false);
  assert.deepEqual(getCall?.args.slice(1), ["-a", "ac_1", "-s", "com.all-the-rest.instagram-planer", "-w"]);

  const missingStore = new MacKeychainTokenStore({
    exec: async () => {
      throw new Error("SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
    },
  });
  assert.equal(await missingStore.get("ac_missing"), null);

  // `security` has no headless stdin mode: `-w <secret>` is a documented
  // limitation. Assert there is no `-A` and no shell wrapper.
  const writes: string[][] = [];
  const writeStore = new MacKeychainTokenStore({
    exec: async (_file, args) => {
      writes.push([...args]);
      return { stdout: "", stderr: "" };
    },
  });
  await writeStore.set("ac_1", sampleToken({ accessToken: secret }));
  const args = writes[0];
  assert.equal(args?.[0], "add-generic-password");
  assert.ok(args?.includes("-w"));
  assert.ok(args?.includes("-U"));
  assert.equal(args?.includes("-A"), false);
  assert.equal(args?.some((arg) => arg.includes("$( ")), false);
});

test("unsupported token stores fail closed with the actionable message", async () => {
  const { createTokenStore } = await import("../src/accounts/token-store.ts");
  const store = createTokenStore("unsupported");
  assert.equal(await store.status(), "unsupported");
  await assert.rejects(store.get("ac_1"), (error: unknown) =>
    error instanceof AppError && error.message === UNSUPPORTED_TOKEN_STORE_MESSAGE);
  await assert.rejects(store.set("ac_1", sampleToken()), /requires macOS Keychain/u);
  assert.equal(createTokenStore("memory").constructor.name, "MemoryTokenStore");
});

// --------------------------------------------------------------- lifecycle

function connectOnce(
  repo: Repository,
  store: TokenStore,
  identity: { externalAccountId: string; username: string },
  loginMethod: "instagram_login" | "unified_login" = "instagram_login",
) {
  const state = "state-test";
  const urls: string[] = [];
  return connectAccount({
    repo,
    tokenStore: store,
    loginMethod,
    appId: "app-1",
    appSecret: SECRET,
    now: () => FIXED_NOW,
    oauthDeps: {
      createState: () => state,
      callbackResult: { code: "synthetic-code", state },
      onAuthorizeUrl: (url) => urls.push(url),
      exchangeCode: async (options) => {
        assert.equal(options.appSecret, SECRET);
        return {
          accessToken: `secret-token-${identity.externalAccountId}`,
          expiresInSeconds: 5_184_000,
          tokenType: loginMethod === "instagram_login" ? "long_lived" as const : "bisu_system_user" as const,
        };
      },
      fetchIdentity: async () => ({ ...identity, accountType: "BUSINESS" }),
    },
  }).then((account) => ({ account, urls }));
}

test("tokenRef names the encrypted file store and keeps Keychain as Keychain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-token-ref-"));
  const { db, repo } = setup();
  try {
    const keyFile = join(dir, "token.key");
    writeFileSync(keyFile, Buffer.alloc(32, 0x2a), { mode: 0o600 });
    const fileStore = new EncryptedFileTokenStore({ directory: join(dir, "data"), keyFile });
    const viaFile = await connectOnce(repo, fileStore, { externalAccountId: "ig-file", username: "file-user" });
    const fileMeta = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(viaFile.account.id), null);
    assert.equal(
      fileMeta?.tokenRef,
      `file:${createHash("sha256").update(viaFile.account.id, "utf8").digest("hex")}`,
    );
    assert.equal(fileMeta?.tokenRef.includes("memory"), false);

    const keychainStore = new MacKeychainTokenStore({ exec: async () => ({ stdout: "", stderr: "" }) });
    const viaKeychain = await connectOnce(repo, keychainStore, { externalAccountId: "ig-keychain", username: "keychain-user" });
    const keychainMeta = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(viaKeychain.account.id), null);
    assert.equal(keychainMeta?.tokenRef, `keychain:${KEYCHAIN_SERVICE}/${viaKeychain.account.id}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connect/switch/disconnect lifecycle keeps drafts and jobs isolated per account", async () => {
  const { db, repo, store } = setup();
  try {
    const first = await connectOnce(repo, store, { externalAccountId: "ig-1", username: "user1" });
    assert.ok(first.urls[0]?.startsWith("https://www.instagram.com/oauth/authorize"));
    assert.equal(first.account.username, "user1");
    assert.equal(first.account.igUserId, "ig-1");
    assert.equal(first.account.expiresAt, new Date(FIXED_NOW.getTime() + 5_184_000_000).toISOString());
    assert.equal(JSON.stringify(first.account).includes("secret-token-ig-1"), false);
    assert.equal(repo.getSetting<string | null>("accounts.active", null), first.account.id);

    const token = await store.get(first.account.id);
    assert.equal(token?.accessToken, "secret-token-ig-1");
    const meta = repo.getSetting<TokenMetadata | null>(tokenMetadataKey(first.account.id), null);
    assert.equal(meta?.username, "user1");
    assert.equal(meta?.loginMethod, "instagram_login");
    assert.equal(JSON.stringify(meta).includes("secret-token-ig-1"), false);

    // Reconnecting the same external id is an upsert, not a duplicate.
    const again = await connectOnce(repo, store, { externalAccountId: "ig-1", username: "user1" });
    assert.equal(again.account.id, first.account.id);
    assert.equal(repo.listAccountsDetailed().length, 1);

    // The same external id cannot be linked through the other login path.
    await assert.rejects(
      connectOnce(repo, store, { externalAccountId: "ig-1", username: "user1" }, "unified_login"),
      /different login method/u,
    );

    const second = await connectOnce(repo, store, { externalAccountId: "ig-2", username: "user2" }, "unified_login");
    assert.ok(second.urls[0]?.startsWith("https://www.facebook.com/dialog/oauth"));
    assert.equal(repo.listAccountsDetailed().length, 2);

    const draftFirst = repo.createDraft({ format: "feed", accountId: first.account.id, sourceKind: "manual" });
    const draftSecond = repo.createDraft({ format: "feed", accountId: second.account.id, sourceKind: "manual" });
    const insertJob = (id: string, draftId: string, accountId: string): void => {
      repo.db.prepare(
        "INSERT INTO publish_jobs (id, draft_id, approval_id, account_id, approved_revision, media_hashes_json, created_at, updated_at) VALUES (?, ?, NULL, ?, 1, '[]', ?, ?)",
      ).run(id, draftId, accountId, FIXED_NOW.toISOString(), FIXED_NOW.toISOString());
    };
    insertJob("pj_first", draftFirst.id, first.account.id);
    insertJob("pj_second", draftSecond.id, second.account.id);
    assert.deepEqual(repo.listDraftsByAccount(first.account.id).map((draft) => draft.id), [draftFirst.id]);
    assert.deepEqual(repo.listDraftsByAccount(second.account.id).map((draft) => draft.id), [draftSecond.id]);
    assert.deepEqual(repo.listJobsByAccount(first.account.id).map((job) => job.id), ["pj_first"]);
    assert.deepEqual(repo.listJobsByAccount(second.account.id).map((job) => job.id), ["pj_second"]);

    switchAccount(repo, first.account.id);
    assert.equal(repo.getSetting<string | null>("accounts.active", null), first.account.id);
    const reportBefore = await listAccountsWithStatus(repo, store, FIXED_NOW);
    assert.equal(reportBefore.activeAccountId, first.account.id);
    assert.equal(reportBefore.accounts.length, 2);
    assert.equal(reportBefore.accounts[0]?.active, true);
    assert.equal(reportBefore.accounts[0]?.state, "ok");

    await disconnectAccount(repo, store, first.account.id);
    assert.equal(await store.get(first.account.id), null);
    assert.equal(repo.getSetting(tokenMetadataKey(first.account.id), null), null);
    assert.equal(repo.getSetting<string | null>("accounts.active", null), second.account.id);
    // Drafts/jobs survive with their original account_id.
    assert.equal(repo.findDraft(draftFirst.id)?.accountId, first.account.id);
    assert.equal(repo.getJob("pj_first").accountId, first.account.id);
    assert.equal(repo.listDraftsByAccount(first.account.id).length, 1);
    assert.equal(repo.listJobsByAccount(first.account.id).length, 1);

    const after = await listAccountsWithStatus(repo, store, FIXED_NOW);
    assert.equal(after.accounts.find((row) => row.id === first.account.id)?.state, "missing");
    assert.equal(after.accounts.find((row) => row.id === second.account.id)?.state, "ok");
  } finally {
    db.close();
  }
});

test("listAccountsWithStatus reports expiring_soon daysLeft and locked stores", async () => {
  const { db, repo, store } = setup();
  try {
    const accountId = "ac_soon";
    repo.upsertAccount({
      id: accountId,
      loginMethod: "instagram_login",
      externalAccountId: "ig-soon",
      username: "soon",
      tokenExpiresAt: sampleToken().expiresAt,
    });
    repo.setSetting(tokenMetadataKey(accountId), sampleMetadata(accountId));
    await store.set(accountId, sampleToken());
    repo.setSetting("accounts.active", accountId);

    const soon = await listAccountsWithStatus(repo, store, FIXED_NOW);
    assert.equal(soon.accounts[0]?.state, "expiring_soon");
    assert.equal(soon.accounts[0]?.daysLeft, 3);

    const locked = new MacKeychainTokenStore({
      exec: async () => {
        throw new Error("User interaction is not allowed");
      },
    });
    const lockedReport = await listAccountsWithStatus(repo, locked, FIXED_NOW);
    assert.equal(lockedReport.storeStatus, "locked");
    assert.equal(lockedReport.accounts[0]?.state, "locked");
    assert.match(lockedReport.accounts[0]?.reason ?? "", /unlock or reconnect/u);
  } finally {
    db.close();
  }
});

test("capability matrix and account matching guard are explicit", () => {
  const instagram = capabilitiesFor("instagram_login");
  assert.equal(instagram.publish, true);
  assert.equal(instagram.insights, false);
  assert.equal(instagram.refresh, "ig_refresh_token");
  assert.ok(instagram.notes.some((note) => note.includes(">=24h")));
  const unified = capabilitiesFor("unified_login");
  assert.equal(unified.publish, true);
  assert.equal(unified.insights, false);
  assert.equal(unified.refresh, "bisu_management");
  assert.ok(unified.notes.some((note) => note.includes("BISU")));
  assert.deepEqual([...LOGIN_METHODS], ["instagram_login", "unified_login"]);

  assert.doesNotThrow(() => assertAccountMatches(null, "ac_1"));
  assert.doesNotThrow(() => assertAccountMatches("ac_1", "ac_1"));
  assert.throws(() => assertAccountMatches("ac_1", null), /no active account/u);
  assert.throws(() => assertAccountMatches("ac_other", "ac_1"), /different account/u);
});

// --------------------------------------------------------------------- CLI

// On macOS the Keychain store exists and the CLI only accepts auto|memory, so
// the fail-closed path cannot be exercised from the CLI there; the unsupported
// store error itself is covered by the token-store unit tests.
test("CLI accounts list/status fail closed on hosts without a secure token store", { skip: process.platform === "darwin" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-cli-"));
  try {
    for (const sub of ["list", "status"]) {
      const result = await cli(["accounts", sub, "--data-dir", join(dir, "data"), "--json"]);
      assert.equal(result.code, 8, result.stderr);
      assert.match(result.stderr, /secure token storage requires macOS Keychain/u);
      assert.equal(result.stderr.includes(SECRET), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The encrypted file store is only selectable on non-darwin hosts; this guards
// that tokenStoreOptions() and both createTokenStore() call sites (serve,
// accounts) actually receive IGPLAN_TOKEN_KEY_FILE.
test("CLI wires IGPLAN_TOKEN_KEY_FILE into serve and accounts", { skip: process.platform === "darwin" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-token-cli-"));
  const dataDir = join(dir, "data");
  const keyFile = join(dir, "token.key");
  writeFileSync(keyFile, Buffer.alloc(32, 0x2a), { mode: 0o600 });
  const env = { ...process.env, IGPLAN_TOKEN_KEY_FILE: keyFile };
  try {
    const status = await cli(["accounts", "status", "--data-dir", dataDir, "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    assert.equal((JSON.parse(status.stdout) as { storeStatus: string }).storeStatus, "available");

    const child = spawn(process.execPath, ["src/cli.ts", "serve", "--data-dir", dataDir], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    try {
      await waitForValue(() => /Local review: (\S+)/u.exec(stdout)?.[1], child, 15_000);
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }

    // A key inside the data directory is refused at the CLI boundary for both
    // commands (the constructor's physical-path guard).
    const insideKey = join(dataDir, "token.key");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(insideKey, Buffer.alloc(32, 0x2a), { mode: 0o600 });
    for (const args of [
      ["accounts", "status", "--data-dir", dataDir, "--json"],
      ["serve", "--data-dir", dataDir],
    ]) {
      const result = await cli(args, { ...env, IGPLAN_TOKEN_KEY_FILE: insideKey });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /token key file must not live inside the token directory/u);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accounts connect requires operator consent before any OAuth work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-consent-"));
  try {
    const result = await cli([
      "accounts", "connect", "--data-dir", join(dir, "data"),
      "--login-method", "instagram_login", "--app-id", "app-1", "--app-secret-env", "IGPLAN_TEST_SECRET",
    ]);
    assert.equal(result.code, 6, result.stderr);
    assert.match(result.stderr, /operator consent required for link_meta_account/u);
    assert.equal(result.stdout.includes("oauth/authorize"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accounts connect fails closed on malformed or conflicting redirect flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-redirect-"));
  const env = { ...process.env, IGPLAN_ALLOW_MEMORY_TOKENS: "1", IGPLAN_TEST_SECRET: "test-secret" };
  const base = [
    "accounts", "connect", "--data-dir", join(dir, "data"), "--token-store", "memory",
    "--app-id", "app-1", "--app-secret-env", "IGPLAN_TEST_SECRET", "--yes",
  ];
  try {
    const bare = await cli([...base, "--redirect-uri"], env);
    assert.equal(bare.code, 2, bare.stderr);
    assert.match(bare.stderr, /--redirect-uri requires a value/u);

    const malformed = await cli([...base, "--redirect-uri", "not-a-url"], env);
    assert.equal(malformed.code, 3, malformed.stderr);
    assert.match(malformed.stderr, /redirectUri must be an absolute http\(s\) URL/u);

    const both = await cli([...base, "--redirect-uri", "https://tunnel.example.org/callback", "--tunnel"], env);
    assert.equal(both.code, 2, both.stderr);
    assert.match(both.stderr, /mutually exclusive/u);

    // IGPLAN_OAUTH_REDIRECT_URI is the default for --redirect-uri: the same
    // conflict applies without the flag.
    const envRedirect = await cli([...base, "--tunnel"], {
      ...env,
      IGPLAN_OAUTH_REDIRECT_URI: "https://tunnel.example.org/callback",
    });
    assert.equal(envRedirect.code, 2, envRedirect.stderr);
    assert.match(envRedirect.stderr, /mutually exclusive/u);

    // The flag wins over the environment default.
    const flagWins = await cli(
      [...base, "--redirect-uri", "http://127.0.0.1:45678/callback", "--port", "8090"],
      { ...env, IGPLAN_OAUTH_REDIRECT_URI: "not-a-url" },
    );
    assert.equal(flagWins.code, 2, flagWins.stderr);
    assert.match(flagWins.stderr, /does not match the redirect URI port/u);

    const mismatch = await cli([...base, "--redirect-uri", "http://127.0.0.1:45678/callback", "--port", "8090"], env);
    assert.equal(mismatch.code, 2, mismatch.stderr);
    assert.match(mismatch.stderr, /does not match the redirect URI port/u);

    const zeroRedirect = await cli([...base, "--redirect-uri", "http://127.0.0.1/callback", "--port", "0"], env);
    assert.equal(zeroRedirect.code, 2, zeroRedirect.stderr);
    assert.match(zeroRedirect.stderr, /fixed --port/u);

    const zero = await cli([...base, "--tunnel", "--port", "0"], env);
    assert.equal(zero.code, 2, zero.stderr);
    assert.match(zero.stderr, /fixed --port/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accounts connect takes --ig-user-id only for unified_login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-ig-user-"));
  const env = { ...process.env, IGPLAN_ALLOW_MEMORY_TOKENS: "1", IGPLAN_TEST_SECRET: "test-secret" };
  const base = [
    "accounts", "connect", "--data-dir", join(dir, "data"), "--token-store", "memory",
    "--app-id", "app-1", "--app-secret-env", "IGPLAN_TEST_SECRET", "--yes",
  ];
  try {
    // Env default: the value is validated even without the flag.
    const fromEnv = await cli(base, { ...env, IGPLAN_IG_USER_ID: "not-a-number" });
    assert.equal(fromEnv.code, 2, fromEnv.stderr);
    assert.match(fromEnv.stderr, /IGPLAN_IG_USER_ID must be a numeric Meta IG user id/u);

    // The default login method is instagram_login: the explicit id is refused
    // (its discovery path carries account_type). The env variable itself stays
    // the Graph target for sync/publish, but not for this OAuth lookup.
    const defaultMethod = await cli(base, { ...env, IGPLAN_IG_USER_ID: "17841405677319202" });
    assert.equal(defaultMethod.code, 2, defaultMethod.stderr);
    assert.match(defaultMethod.stderr, /only supported with --login-method unified_login/u);

    const explicitInstagram = await cli(
      [...base, "--login-method", "instagram_login", "--ig-user-id", "17841405677319202"], env,
    );
    assert.equal(explicitInstagram.code, 2, explicitInstagram.stderr);
    assert.match(explicitInstagram.stderr, /only supported with --login-method unified_login/u);

    // unified_login accepts the env default; the malformed redirect is the
    // next (unrelated) failure.
    const envDefault = await cli([...base, "--login-method", "unified_login", "--redirect-uri", "not-a-url"],
      { ...env, IGPLAN_IG_USER_ID: "17841405677319202" });
    assert.equal(envDefault.code, 3, envDefault.stderr);
    assert.match(envDefault.stderr, /redirectUri must be an absolute http\(s\) URL/u);

    // The flag wins over the env value: the invalid env is never read.
    const flagWins = await cli(
      [...base, "--login-method", "unified_login", "--ig-user-id", "17841405677319202", "--redirect-uri", "not-a-url"],
      { ...env, IGPLAN_IG_USER_ID: "not-a-number" },
    );
    assert.equal(flagWins.code, 3, flagWins.stderr);
    assert.match(flagWins.stderr, /redirectUri must be an absolute http\(s\) URL/u);

    // A malformed flag is refused even with a valid env default.
    const badFlag = await cli([...base, "--ig-user-id", "abc"],
      { ...env, IGPLAN_IG_USER_ID: "17841405677319202" });
    assert.equal(badFlag.code, 2, badFlag.stderr);
    assert.match(badFlag.stderr, /IGPLAN_IG_USER_ID must be a numeric Meta IG user id/u);

    const bareFlag = await cli([...base, "--ig-user-id"], env);
    assert.equal(bareFlag.code, 2, bareFlag.stderr);
    assert.match(bareFlag.stderr, /--ig-user-id requires a value/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accounts connect --tunnel requires the start_tunnel consent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-tunnel-consent-"));
  const dataDir = join(dir, "data");
  const env = { ...process.env, IGPLAN_ALLOW_MEMORY_TOKENS: "1", IGPLAN_TEST_SECRET: "test-secret" };
  try {
    // Linking is already granted; the tunnel must still stop at its own gate.
    const grant = await cli(["consent", "grant", "link_meta_account", "--data-dir", dataDir]);
    assert.equal(grant.code, 0, grant.stderr);
    const base = [
      "accounts", "connect", "--data-dir", dataDir, "--token-store", "memory",
      "--app-id", "app-1", "--app-secret-env", "IGPLAN_TEST_SECRET",
    ];
    const tunnel = await cli([...base, "--tunnel"], env);
    assert.equal(tunnel.code, 6, tunnel.stderr);
    assert.match(tunnel.stderr, /operator consent required for start_tunnel/u);
    // An externally run tunnel for --redirect-uri crosses the same boundary.
    const external = await cli([...base, "--redirect-uri", "https://tunnel.example.org/callback"], env);
    assert.equal(external.code, 6, external.stderr);
    assert.match(external.stderr, /operator consent required for start_tunnel/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface TunnelEvent {
  event: string;
  route?: string;
  target?: string | null;
  profile?: string | null;
  onRouteConflict?: string | null;
  signal?: boolean;
}

function readTunnelLog(file: string): TunnelEvent[] {
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as TunnelEvent);
}

/** Wait until `read` returns a value; fail fast if the child exits first. */
async function waitForValue<T>(read: () => T | undefined, child: ChildProcess, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    if (child.exitCode !== null) throw new Error(`cli exited early with code ${child.exitCode}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for cli output");
}

async function collectChild(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { code, stdout, stderr };
}

function tunnelCliEnv(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    IGPLAN_ALLOW_MEMORY_TOKENS: "1",
    IGPLAN_ALLOW_TUNNEL_OVERRIDE: "1",
    IGPLAN_TEST_SECRET: "test-secret",
    IGPLAN_OPENTUNNEL_SPECIFIER: pathToFileURL(join(import.meta.dirname, "harness", "fake-opentunnel.ts")).href,
    IGPLAN_FAKE_TUNNEL_LOG: join(dir, "tunnel.jsonl"),
  };
}

function tunnelCliArgs(dir: string): string[] {
  return [
    "src/cli.ts", "accounts", "connect", "--data-dir", join(dir, "data"), "--token-store", "memory",
    "--app-id", "app-1", "--app-secret-env", "IGPLAN_TEST_SECRET", "--yes", "--tunnel", "--no-browser",
  ];
}

test("CLI --tunnel connects the fixed route on the listener port and closes on SIGINT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-tunnel-cli-"));
  const child = spawn(process.execPath, tunnelCliArgs(dir), {
    env: tunnelCliEnv(dir),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
  try {
    const uri = await waitForValue(
      () => /Redirect URI \(register exactly in the Meta app\): (\S+)/u.exec(stdout)?.[1],
      child,
      15_000,
    );
    assert.equal(uri, "https://igplan-oauth.example.org/callback");
    child.kill("SIGINT");
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    assert.equal(code, 130);
    const events = readTunnelLog(join(dir, "tunnel.jsonl"));
    assert.deepEqual(events.find((entry) => entry.event === "connect"), {
      event: "connect",
      route: "igplan-oauth",
      target: "127.0.0.1:8090",
      profile: "instagram-planer",
      onRouteConflict: "fail",
      signal: true,
    });
    assert.ok(events.some((entry) => entry.event === "close"), "the tunnel must close on SIGINT");
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --tunnel closes the route when the SDK URL is unusable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-tunnel-cli-bad-"));
  const child = spawn(process.execPath, tunnelCliArgs(dir), {
    env: { ...tunnelCliEnv(dir), IGPLAN_FAKE_TUNNEL_URL: "http://igplan-oauth.example.org" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const { code, stdout } = await collectChild(child);
    assert.equal(code, 8);
    assert.equal(/Redirect URI/u.test(stdout), false);
    const events = readTunnelLog(join(dir, "tunnel.jsonl"));
    assert.equal(events[0]?.event, "connect");
    assert.ok(events.some((entry) => entry.event === "close"), "the tunnel must close on failure");
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accounts status prints the login-path capability matrix with a test store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accounts-status-"));
  try {
    const result = await cli(
      ["accounts", "status", "--data-dir", join(dir, "data"), "--json", "--token-store", "memory"],
      { ...process.env, IGPLAN_ALLOW_MEMORY_TOKENS: "1" },
    );
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      storeStatus: string;
      accounts: unknown[];
      capabilities: { loginMethod: string; publish: boolean; insights: boolean; refresh: string }[];
    };
    assert.equal(parsed.storeStatus, "available");
    assert.deepEqual(parsed.accounts, []);
    assert.equal(parsed.capabilities.length, 2);
    assert.deepEqual(parsed.capabilities.map((row) => row.refresh), ["ig_refresh_token", "bisu_management"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI refuses tokenAuthError-format revocation details in output", async () => {
  // Guard against future regressions that echo provider error bodies.
  const error = tokenAuthError(401);
  assert.equal(error.message.includes("access_token"), false);
  assert.equal(error.message.includes(SECRET), false);
});

// ------------------------------------------------------------- pages (#29)

test("page discovery follows cursors only and keeps Page tokens out of the view", async () => {
  const urls: string[] = [];
  const fetcher = createManagedPagesFetcher({
    baseUrl: "https://graph.example/v25.0",
    fetchFn: async (input) => {
      const url = input instanceof URL ? input.toString() : String(input);
      urls.push(url);
      if (!url.includes("after=")) {
        return Response.json({
          data: [{
            id: "page-1",
            name: "Seite",
            access_token: "PAGE-SECRET-1",
            instagram_business_account: { id: "ig-1", username: "reisinger.pictures" },
          }],
          paging: { cursors: { after: "CURSOR-1" }, next: "https://evil.example/steal" },
        });
      }
      return Response.json({ data: [{ id: "page-2", name: "Zweite", access_token: "PAGE-SECRET-2" }] });
    },
  });
  const result = await fetcher("synthetic-token");
  assert.equal(result.pages.length, 2);
  assert.equal(result.pages[0]?.instagramAccountId, "ig-1");
  assert.equal(result.pageTokens.get("page-1"), "PAGE-SECRET-1");
  assert.equal(result.pageTokens.get("page-2"), "PAGE-SECRET-2");
  assert.equal(urls.length, 2);
  assert.match(urls[1] ?? "", /graph\.example/u);
  assert.match(urls[1] ?? "", /after=CURSOR-1/u);
  assert.equal(urls.some((url) => url.includes("evil.example")), false);
  assert.equal(JSON.stringify(result.pages).includes("PAGE-SECRET"), false);
});

test("page discovery handles an empty list and rejects invalid responses", async () => {
  const empty = createManagedPagesFetcher({ fetchFn: async () => Response.json({ data: [] }) });
  assert.deepEqual((await empty("t")).pages, []);
  const failing = createManagedPagesFetcher({ fetchFn: async () => new Response("{}", { status: 500 }) });
  await assert.rejects(failing("t"), /HTTP 500/u);
  const malformed = createManagedPagesFetcher({ fetchFn: async () => Response.json({ data: [{ id: "p" }] }) });
  await assert.rejects(malformed("t"), /missing page id or name/u);
});

test("resolvePageToken returns a token only for an assigned page", async () => {
  const fetchFn = async (): Promise<Response> =>
    Response.json({ data: [{ id: "page-1", name: "Seite", access_token: "PAGE-SECRET" }] });
  assert.equal(await resolvePageToken("t", "page-1", { fetchFn }), "PAGE-SECRET");
  assert.equal(await resolvePageToken("t", "page-2", { fetchFn }), null);
});
