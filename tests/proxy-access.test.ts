import { strict as assert } from "node:assert";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { resolveRequestAccess } from "../src/app/access.ts";
import { parseRoleMap } from "../src/app/roles.ts";
import { SessionStore } from "../src/app/sessions.ts";
import { startAppServer } from "../src/app/server.ts";
import { resolveConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

function fakeRequest(headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

test("access defaults to loopback and never trusts forwarded headers without opt-in", () => {
  const local = resolveRequestAccess(fakeRequest({ host: "127.0.0.1:8080" }));
  assert.equal(local.allowed, true);
  assert.equal(local.identity, null);

  const forwarded = resolveRequestAccess(fakeRequest({
    host: "127.0.0.1:8080",
    "x-forwarded-host": "planer.example",
    "x-forwarded-proto": "https",
    "x-authentik-username": "alice",
  }));
  assert.equal(forwarded.host, "127.0.0.1:8080", "forwarded headers are ignored without trustProxy");
  assert.equal(forwarded.identity, null);
  assert.equal(forwarded.secure, false);

  const publicHost = resolveRequestAccess(fakeRequest({ host: "planer.example" }));
  assert.equal(publicHost.hostAllowed, false, "a public Host needs the explicit allowlist");
});

test("trusted proxy reads forwarded host, scheme and identity only from a loopback peer", () => {
  const headers = {
    host: "127.0.0.1:8080",
    "x-forwarded-host": "planer.example",
    "x-forwarded-proto": "https",
    "x-authentik-username": "alice",
    "x-authentik-groups": "igplan-editors|fotografie",
  };
  const trusted = resolveRequestAccess(fakeRequest(headers), {
    publicHosts: ["planer.example"], trustProxy: true,
  });
  assert.equal(trusted.allowed, true);
  assert.equal(trusted.host, "planer.example");
  assert.equal(trusted.secure, true);
  assert.equal(trusted.origin, "https://planer.example");
  assert.equal(trusted.identity, "alice");
  assert.deepEqual(trusted.groups, ["igplan-editors", "fotografie"]);

  const remote = resolveRequestAccess(fakeRequest(headers, "203.0.113.9"), {
    publicHosts: ["planer.example"], trustProxy: true,
  });
  assert.equal(remote.allowed, false, "a non-loopback peer is never the proxy");
  assert.equal(remote.identity, null);
  assert.equal(remote.host, "127.0.0.1:8080", "its forwarded host is ignored");

  const unlisted = resolveRequestAccess(fakeRequest({ ...headers, "x-forwarded-host": "evil.example" }), {
    publicHosts: ["planer.example"], trustProxy: true,
  });
  assert.equal(unlisted.allowed, false);
});

test("sessions are per identity, expire, and never live forever", () => {
  let clock = 1_000;
  const store = new SessionStore({ now: () => clock, idleMs: 100, absoluteMs: 1_000 });
  const alice = store.create("alice");
  const bob = store.create("bob");
  assert.notEqual(alice.token, bob.token);
  assert.notEqual(alice.csrf, bob.csrf);
  assert.equal(store.get(alice.token)?.identity, "alice");
  clock += 101;
  assert.equal(store.get(alice.token), null, "idle expiry");
  const carol = store.create("carol");
  clock += 1_000;
  assert.equal(store.get(carol.token), null, "absolute expiry");
});

test("session store is bounded in total and per identity", () => {
  let clock = 1_000;
  const store = new SessionStore({ now: () => clock, maxSessions: 3, maxPerIdentity: 2 });
  const alice1 = store.create("alice");
  clock += 1;
  const alice2 = store.create("alice");
  clock += 1;
  const alice3 = store.create("alice");
  assert.equal(store.get(alice1.token), null, "the oldest session of an identity is evicted");
  assert.ok(store.get(alice2.token));
  assert.ok(store.get(alice3.token));

  clock += 1;
  const bob = store.create("bob");
  clock += 1;
  const carol = store.create("carol");
  assert.equal(store.size(), 3, "the total cap holds");
  assert.ok(store.get(bob.token));
  assert.ok(store.get(carol.token));
});

test("host values are validated as bare authorities, never normalized into one", () => {
  for (const host of ["evil.example@127.0.0.1", "127.0.0.1/x", "127.0.0.1#x", "[::1", "127.0.0.1:99999", ""]) {
    const access = resolveRequestAccess(fakeRequest({ host }));
    assert.equal(access.hostAllowed, false, `Host ${JSON.stringify(host)} must not be allowed`);
    assert.equal(access.allowed, false);
  }
  // Default mode: the old prefix strip would have accepted this as loopback.
  assert.equal(resolveRequestAccess(fakeRequest({ host: "127.0.0.1:8080" })).allowed, true);
});

async function raw(
  url: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const target = new URL(url);
  return new Promise((resolveRaw, rejectRaw) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: options.path ?? "/",
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolveRaw({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    req.on("error", rejectRaw);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function cookieOf(headers: Record<string, string | string[] | undefined>): string {
  const rawCookie = headers["set-cookie"];
  const value = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie;
  return String(value ?? "").split(";")[0] ?? "";
}

test("proxy mode: secure cookie, identity-bound session, CSRF enforced, default Host still checked", async () => {
  const config = resolveConfig({ dataDir: `/tmp/igplan-proxy-${process.pid}-${Math.random().toString(16).slice(2)}`, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  repo.registerAsset({ id: "as_proxy", classification: "green", contentHash: "hp" });
  const running = await startAppServer({
    config,
    repo,
    access: {
      publicHosts: ["planer.example"],
      trustProxy: true,
      roleMap: parseRoleMap("igplan-editors=editor"),
    },
  });
  try {
    const base = {
      host: "planer.example",
      "x-forwarded-host": "planer.example",
      "x-forwarded-proto": "https",
      "x-authentik-groups": "igplan-editors",
    };
    const page = await raw(running.url, { headers: { ...base, "x-authentik-username": "alice" } });
    assert.equal(page.status, 200);
    const setCookie = String(page.headers["set-cookie"] ?? "");
    assert.match(setCookie, /HttpOnly/u);
    assert.match(setCookie, /SameSite=Strict/u);
    assert.match(setCookie, /Secure/u, "HTTPS through the proxy sets Secure");
    const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(page.body)?.[1];
    assert.ok(csrf);
    assert.equal(page.body.includes("session-token"), false, "no session credential in the page");
    const cookie = cookieOf(page.headers);

    const anonymous = await raw(running.url, { headers: base });
    assert.equal(anonymous.status, 401, "a public host needs a proxy identity");

    const cookieWithoutIdentity = await raw(running.url, { headers: { ...base, cookie } });
    assert.equal(cookieWithoutIdentity.status, 401, "a cookie alone never proves an identity");
    const apiWithoutIdentity = await raw(running.url, {
      path: "/api/v1/drafts",
      headers: { ...base, cookie },
    });
    assert.equal(apiWithoutIdentity.status, 401, "a stolen cookie without identity is rejected on the API too");

    const spoofed = await raw(running.url, { headers: { host: "evil.example", "x-authentik-username": "alice" } });
    assert.equal(spoofed.status, 421, "an unlisted Host is rejected");

    const userinfoHost = await raw(running.url, { headers: { host: "evil.example@127.0.0.1" } });
    assert.equal(userinfoHost.status, 421, "userinfo is not a host");
    const malformedHost = await raw(running.url, { headers: { host: "[::1" } });
    assert.equal(malformedHost.status, 421, "a malformed Host is rejected, not crashed on");
    const forwardedEmpty = await raw(running.url, {
      headers: { host: "127.0.0.1", "x-forwarded-host": ", planer.example" },
    });
    assert.equal(forwardedEmpty.status, 421, "an empty first forwarded host never falls back to Host");
    const forwardedUserinfo = await raw(running.url, {
      headers: { host: "127.0.0.1", "x-forwarded-host": "planer.example@127.0.0.1" },
    });
    assert.equal(forwardedUserinfo.status, 421, "forwarded userinfo is not a host");

    const forwardedLoopback = await raw(running.url, {
      headers: { host: "127.0.0.1", "x-forwarded-host": "127.0.0.1" },
    });
    assert.equal(forwardedLoopback.status, 401, "a forwarded loopback host never yields the local session");
    const forwardedForOnly = await raw(running.url, {
      headers: { host: "127.0.0.1", "x-forwarded-for": "203.0.113.9" },
    });
    assert.equal(forwardedForOnly.status, 401, "x-forwarded-for alone marks the request as proxied");

    const multiIdentity = await raw(running.url, {
      path: "/api/v1/drafts",
      headers: { ...base, cookie, "x-authentik-username": "bob, alice" },
    });
    assert.equal(multiIdentity.status, 401, "a multi-valued identity header is no identity");

    const mismatched = await raw(running.url, {
      path: "/api/v1/drafts",
      headers: { ...base, cookie, "x-authentik-username": "bob" },
    });
    assert.equal(mismatched.status, 401, "a session never follows another identity");
    const stillAlive = await raw(running.url, {
      path: "/api/v1/drafts",
      headers: { ...base, cookie, "x-authentik-username": "alice" },
    });
    assert.equal(stillAlive.status, 200, "a wrong-identity probe does not end the victim's session");

    const body = JSON.stringify({ format: "feed", assetIds: ["as_proxy"], caption: "Proxy" });
    const noCsrf = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...base, cookie, "x-authentik-username": "alice", "content-type": "application/json" },
      body,
    });
    assert.equal(noCsrf.status, 403);
    const withCsrf = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: {
        ...base, cookie, "x-authentik-username": "alice",
        "content-type": "application/json", "x-csrf-token": csrf,
      },
      body,
    });
    assert.equal(withCsrf.status, 201, withCsrf.body);
  } finally {
    await running.close();
    db.close();
  }
});
