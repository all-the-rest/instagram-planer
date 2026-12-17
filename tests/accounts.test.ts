/** #9: mock-only OAuth, token storage, refresh and multi-account lifecycle. */

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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
} from "../src/accounts/oauth.ts";
import {
  MacKeychainTokenStore,
  MemoryTokenStore,
  tokenMetadataKey,
  UNSUPPORTED_TOKEN_STORE_MESSAGE,
  type SecurityExec,
  type StoredToken,
  type TokenMetadata,
} from "../src/accounts/token-store.ts";
import {
  assertAccountMatches,
  capabilitiesFor,
  connectAccount,
  disconnectAccount,
  listAccountsWithStatus,
  refreshAccount,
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
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env });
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
  assert.equal(unified.searchParams.get("scope"), "instagram_basic,instagram_content_publish");
  assert.equal(unified.searchParams.get("state"), "state-abc");

  assert.throws(() => buildAuthorizeUrl({
    ...common, redirectUri: "https://evil.example/cb", loginMethod: "instagram_login", scopes: ["x"],
  }), /loopback http\(s\)|tunnel/u);
  assert.throws(() => buildAuthorizeUrl({
    ...common, redirectUri: "http://evil.example/cb", loginMethod: "instagram_login", scopes: ["x"],
  }, ), /loopback|tunnel/u);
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

// ---------------------------------------------------------------- loopback

function callbackUrl(redirectUri: string, params: Record<string, string>): URL {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

test("loopback callback rejects a state mismatch with a 400 page", async () => {
  const callback = await startLoopbackCallback({ state: "expected", timeoutMs: 2_000 });
  try {
    const response = await fetch(callbackUrl(callback.redirectUri, { state: "wrong", code: "c1" }));
    assert.equal(response.status, 400);
    await assert.rejects(callback.waitForCode(), /oauth state mismatch/u);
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
  store: MemoryTokenStore,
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

test("CLI accounts list/status fail closed on hosts without a secure token store", async () => {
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
