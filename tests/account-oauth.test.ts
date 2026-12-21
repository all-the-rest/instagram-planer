/**
 * #36: OAuth connect/cancel/status and disconnect from the web UI.
 *
 * Everything is synthetic: the loopback OAuth mock stands in for Meta's token
 * endpoints, the callback is called locally and the token store is in memory.
 * No test contacts a real host.
 */

import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import type { AccountOAuthSettings } from "../src/app/oauth-flow.ts";
import { startLoopbackCallback, type LoopbackCallbackOptions } from "../src/accounts/oauth.ts";
import { MemoryTokenStore, type StoredToken } from "../src/accounts/token-store.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { startOAuthMock } from "./harness/oauth-mock.ts";

const TOKEN = "test-session-token";
const SECRET = "app-secret-DO-NOT-LOG";

type Call = (path: string, options?: RequestInit & { token?: string | null }) => Promise<Response>;

function client(url: string): Call {
  return (path, options = {}) => {
    const { token = TOKEN, headers, ...rest } = options;
    return fetch(`${url}${path}`, {
      ...rest,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { "x-session-token": token }),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };
}

async function withServer(
  run: (ctx: { url: string; repo: Repository; store: MemoryTokenStore }) => Promise<void>,
  options: { oauth?: AccountOAuthSettings; agentTokens?: Map<string, AgentToken> } = {},
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-oauth-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const store = new MemoryTokenStore();
  const running = await startAppServer({
    config,
    repo,
    sessionToken: TOKEN,
    tokenStore: store,
    ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
  });
  try {
    await run({ url: running.url, repo, store });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Route every injected HTTP call to the loopback OAuth mock's /token. */
function routedFetch(url: string): typeof fetch {
  return (input, init) => {
    const target = new URL(input instanceof URL ? input.toString() : String(input));
    const body = init?.method === "POST" ? init.body : target.searchParams.toString();
    return fetch(`${url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      ...(typeof body === "string" ? { body } : {}),
      redirect: "error",
    });
  };
}

/** OAuth settings wired to the mock; overrides replace whole keys. */
function settings(mockUrl: string, overrides: Partial<AccountOAuthSettings> = {}): AccountOAuthSettings {
  return {
    appId: "app-1",
    appSecret: SECRET,
    loginMethod: "instagram_login",
    callbackPort: 0,
    deps: {
      fetchFn: routedFetch(mockUrl),
      fetchIdentity: async () => ({ externalAccountId: "ig-ui", username: "ui-user", accountType: "BUSINESS" }),
    },
    ...overrides,
  };
}

/** Play the browser: call the authorize URL's redirect URI with code+state. */
async function completeCallback(authorizeUrl: string): Promise<void> {
  const url = new URL(authorizeUrl);
  const redirect = url.searchParams.get("redirect_uri");
  const state = url.searchParams.get("state");
  assert.ok(redirect !== null && state !== null, "authorize URL carries redirect_uri and state");
  const response = await fetch(`${redirect}?code=igp-code-synthetic&state=${encodeURIComponent(state)}`);
  assert.equal(response.status, 200);
}

async function waitForStatus(call: Call, expected: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = (await (await call("/api/v1/accounts/oauth/status")).json()) as Record<string, unknown>;
    if (body["state"] === expected) return body;
    if (body["state"] === "error" && expected !== "error") {
      throw new Error(`oauth flow failed: ${String(body["message"])}`);
    }
    await delay(25);
  }
  throw new Error(`timed out waiting for oauth state ${expected}`);
}

test("oauth routes stay disabled without app credentials", async () => {
  await withServer(async ({ url }) => {
    const call = client(url);
    const status = await call("/api/v1/accounts/oauth/status");
    assert.equal(status.status, 200);
    const body = (await status.json()) as Record<string, unknown>;
    assert.equal(body["state"], "idle");
    assert.equal(body["configured"], false);
    assert.match(String(body["message"]), /IGPLAN_APP_ID/u);

    const start = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
    assert.equal(start.status, 503);
    const error = (await start.json()) as { error: { message: string } };
    assert.match(error.error.message, /IGPLAN_APP_ID/u);

    const cancel = await call("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" });
    assert.equal(cancel.status, 200);
  });
});

test("a synchronously failing identity setup leaves no pending OAuth flow", async () => {
  await withServer(async ({ url }) => {
    const call = client(url);
    // igUserId with instagram_login throws inside start() before a flow runs.
    // A second start must not wait forever on the first flow's authorize URL.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await call("/api/v1/accounts/oauth/start", {
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(response.status, 400, `start attempt ${attempt}`);
      const body = (await response.json()) as { error: { message: string } };
      assert.match(body.error.message, /only supported with unified_login/u);
    }
    const status = (await (await call("/api/v1/accounts/oauth/status")).json()) as Record<string, unknown>;
    assert.equal(status["state"], "idle");
  }, {
    oauth: {
      appId: "app-1",
      appSecret: SECRET,
      loginMethod: "instagram_login",
      igUserId: "17841405677319202",
    },
  });
});

test("oauth start is human-only and a repeated call returns the same authorize URL", async () => {
  const oauth = await startOAuthMock();
  const agentTokens = new Map([["agent-token", { capabilities: ["draft:read"] }]]);
  try {
    await withServer(async ({ url }) => {
      const call = client(url);
      const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      assert.equal(started.status, 200);
      const body = (await started.json()) as { authorizeUrl: string; loginMethod: string };
      assert.match(body.authorizeUrl, /^https:\/\/www\.instagram\.com\/oauth\/authorize/u);
      assert.equal(body.loginMethod, "instagram_login");
      assert.equal(body.authorizeUrl.includes(SECRET), false);

      const again = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      assert.equal(((await again.json()) as { authorizeUrl: string }).authorizeUrl, body.authorizeUrl);

      const anonymous = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}", token: null });
      assert.equal(anonymous.status, 401);
      const evilOrigin = await call("/api/v1/accounts/oauth/start", {
        method: "POST", body: "{}", headers: { origin: "https://evil.example" },
      });
      assert.equal(evilOrigin.status, 403);
      const agent = await fetch(`${url}/api/v1/accounts/oauth/start`, {
        method: "POST",
        headers: { authorization: "Bearer agent-token", "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(agent.status, 403);

      // Leave no waiting listener behind.
      await call("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" });
    }, { oauth: settings(oauth.url), agentTokens });
  } finally {
    await oauth.close();
  }
});

test("every account oauth route refuses an agent token and a foreign origin", async () => {
  const oauth = await startOAuthMock();
  const agentTokens = new Map([["agent-token", { capabilities: ["draft:read", "archive:read"] }]]);
  try {
    await withServer(async ({ url }) => {
      const call = client(url);
      const agentCall = (path: string, options: RequestInit = {}) => fetch(`${url}${path}`, {
        ...options,
        headers: { authorization: "Bearer agent-token", "content-type": "application/json" },
      });
      const routes: [string, RequestInit][] = [
        ["/api/v1/accounts/oauth/status", { method: "GET" }],
        ["/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" }],
        ["/api/v1/accounts/acc/disconnect", { method: "POST", body: JSON.stringify({ confirm: "x" }) }],
      ];
      for (const [path, options] of routes) {
        assert.equal((await agentCall(path, options)).status, 403, `agent must not call ${path}`);
      }
      for (const [path, options] of routes.filter(([, options]) => options.method === "POST")) {
        const response = await call(path, { ...options, headers: { origin: "https://evil.example" } });
        assert.equal(response.status, 403, `foreign origin must not call ${path}`);
      }
    }, { oauth: settings(oauth.url), agentTokens });
  } finally {
    await oauth.close();
  }
});

test("oauth status goes pending -> done through the loopback callback", async () => {
  const oauth = await startOAuthMock();
  try {
    await withServer(async ({ url, repo, store }) => {
      const call = client(url);
      const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };

      const pending = (await (await call("/api/v1/accounts/oauth/status")).json()) as Record<string, unknown>;
      assert.equal(pending["state"], "pending");

      await completeCallback(authorizeUrl);
      const done = await waitForStatus(call, "done");
      const account = done["account"] as Record<string, unknown>;
      assert.equal(account["username"], "ui-user");
      assert.equal(account["loginMethod"], "instagram_login");
      const raw = JSON.stringify(done);
      assert.equal(raw.includes("long-token-synthetic"), false);
      assert.equal(raw.includes("short-token-synthetic"), false);
      assert.equal(raw.includes(SECRET), false);

      const rows = repo.listAccountsDetailed();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.username, "ui-user");
      const stored = await store.get(rows[0]?.id as string);
      assert.ok(stored !== null && stored.accessToken !== "");
    }, { oauth: settings(oauth.url) });
  } finally {
    await oauth.close();
  }
});

test("oauth failure keeps secrets and tokens out of the status", async () => {
  const oauth = await startOAuthMock();
  const leaked = new Error("invalid_grant access_token=LEAK-ME secret=LEAK-SECRET");
  leaked.name = "invalid_grant";
  oauth.setError("exchange", leaked);
  try {
    await withServer(async ({ url }) => {
      const call = client(url);
      const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };
      await completeCallback(authorizeUrl);
      const failed = await waitForStatus(call, "error");
      assert.match(String(failed["message"]), /invalid_grant/u);
      const raw = JSON.stringify(failed);
      for (const secret of ["LEAK-ME", "LEAK-SECRET", SECRET, "long-token-synthetic"]) {
        assert.equal(raw.includes(secret), false, `status must not leak ${secret}`);
      }
    }, { oauth: settings(oauth.url) });
  } finally {
    await oauth.close();
  }
});

test("cancel stops the flow and closes the callback listener", async () => {
  const oauth = await startOAuthMock();
  try {
    await withServer(async ({ url }) => {
      const call = client(url);
      const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };
      const redirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
      assert.ok(redirect !== null);

      const cancelled = (await (await call("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" })).json()) as Record<string, unknown>;
      assert.equal(cancelled["state"], "idle");
      assert.match(String(cancelled["message"]), /abgebrochen/iu);
      // A closed listener refuses the late browser callback.
      await assert.rejects(fetch(`${redirect}?code=late&state=late`));
    }, { oauth: settings(oauth.url) });
  } finally {
    await oauth.close();
  }
});

test("a configured tunnel redirect is used for the authorize URL", async () => {
  const tunnelUri = "https://oauth.example.test/callback";
  let seen: LoopbackCallbackOptions | null = null;
  let closed = false;
  await withServer(async ({ url }) => {
    const call = client(url);
    const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
    assert.equal(started.status, 200);
    const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };
    const built = new URL(authorizeUrl);
    assert.equal(built.searchParams.get("redirect_uri"), tunnelUri);
    assert.equal(seen?.port, 8090);
    assert.deepEqual(seen?.allowedHosts, ["oauth.example.test"]);

    const cancelled = await call("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" });
    assert.equal(cancelled.status, 200);
    assert.equal(closed, true);
  }, {
    oauth: {
      appId: "app-1",
      appSecret: SECRET,
      loginMethod: "instagram_login",
      redirectUri: tunnelUri,
      deps: {
        fetchIdentity: async () => ({ externalAccountId: "ig-tunnel", username: "tunnel", accountType: null }),
        startLoopbackCallback: async (options) => {
          seen = options;
          return {
            redirectUri: "http://127.0.0.1:8090/callback",
            waitForCode: () => new Promise(() => undefined),
            close: () => { closed = true; },
          };
        },
      },
    },
  });
});

test("the UI flow binds the OAuth callback socket from the server settings", async () => {
  const socketPath = join(tmpdir(), `igplan-oauth-flow-${process.pid}.sock`);
  let seen: LoopbackCallbackOptions | null = null;
  await withServer(async ({ url }) => {
    const call = client(url);
    const started = await call("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
    assert.equal(started.status, 200);
    // The socket replaces the TCP port; the redirect stays the public HTTPS URI.
    assert.equal(seen?.socketPath, socketPath);
    assert.equal(seen?.port, undefined);
    assert.equal(seen?.allowedHosts?.[0], "planner.reisinger.pictures");
    await call("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" });
  }, {
    oauth: {
      appId: "app-1",
      appSecret: SECRET,
      loginMethod: "instagram_login",
      redirectUri: "https://planner.reisinger.pictures/callback",
      callbackSocket: socketPath,
      deps: {
        fetchIdentity: async () => ({ externalAccountId: "ig-sock", username: "sock", accountType: null }),
        startLoopbackCallback: async (options) => {
          seen = options;
          return {
            redirectUri: `unix:${socketPath}`,
            waitForCode: () => new Promise(() => undefined),
            close: () => undefined,
          };
        },
      },
    },
  });
});

test("disconnect requires the typed username and removes the stored token", async () => {
  const stored: StoredToken = {
    accessToken: "secret-token-DO-NOT-LOG",
    expiresAt: null,
    issuedAt: new Date().toISOString(),
    scopes: [],
    tokenType: "long_lived",
    refreshedAt: null,
  };
  await withServer(async ({ url, repo, store }) => {
    repo.upsertAccount({ id: "ac_ui", loginMethod: "instagram_login", externalAccountId: "ig-ui", username: "ui-user" });
    await store.set("ac_ui", stored);
    const call = client(url);

    const wrong = await call("/api/v1/accounts/ac_ui/disconnect", {
      method: "POST", body: JSON.stringify({ confirm: "someone-else" }),
    });
    assert.equal(wrong.status, 400);
    assert.ok(await store.get("ac_ui") !== null);

    const missing = await call("/api/v1/accounts/nope/disconnect", {
      method: "POST", body: JSON.stringify({ confirm: "nope" }),
    });
    assert.equal(missing.status, 404);

    const noConfirm = await call("/api/v1/accounts/ac_ui/disconnect", { method: "POST", body: "{}" });
    assert.equal(noConfirm.status, 400);

    const ok = await call("/api/v1/accounts/ac_ui/disconnect", {
      method: "POST", body: JSON.stringify({ confirm: "@ui-user" }),
    });
    assert.equal(ok.status, 200);
    const result = (await ok.json()) as Record<string, unknown>;
    assert.equal(result["disconnected"], true);
    assert.equal(JSON.stringify(result).includes("secret-token"), false);
    assert.equal(await store.get("ac_ui"), null);
    assert.equal(repo.getAccount("ac_ui").status, "disconnected");
  });
});

test("aborting the callback signal closes the listener and rejects the wait", async () => {
  const controller = new AbortController();
  const callback = await startLoopbackCallback({ port: 0, state: "s", signal: controller.signal });
  controller.abort();
  await assert.rejects(callback.waitForCode(), /cancelled/u);
});
