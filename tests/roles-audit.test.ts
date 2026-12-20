import { strict as assert } from "node:assert";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { resolveRequestAccess } from "../src/app/access.ts";
import { parseRoleMap, roleForGroups } from "../src/app/roles.ts";
import { startAppServer } from "../src/app/server.ts";
import { renderIndex } from "../src/app/ui.ts";
import { resolveConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

function fakeRequest(headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

test("role map: validated at startup, highest group wins, unmapped is viewer", () => {
  const mapping = parseRoleMap("admins=operator, editors=editor ,fotografie=viewer");
  assert.equal(mapping.get("admins"), "operator");
  assert.equal(roleForGroups([], mapping), "viewer");
  assert.equal(roleForGroups(["unknown"], mapping), "viewer", "unknown groups never grant a role");
  assert.equal(roleForGroups(["fotografie"], mapping), "viewer");
  assert.equal(roleForGroups(["editors"], mapping), "editor");
  assert.equal(roleForGroups(["editors", "admins"], mapping), "operator", "highest mapped role wins");
  assert.equal(roleForGroups(["admins", "editors"], mapping), "operator", "header order is irrelevant");

  for (const bad of ["admins=superuser", "admins", "=operator", "admins=", "admins=operator,admins=editor"]) {
    assert.throws(() => parseRoleMap(bad), AppError, bad);
  }
  assert.equal(parseRoleMap(undefined).size, 0);
});

test("access: role comes from this request's groups; local mode is operator", () => {
  const options = { publicHosts: ["planer.example"], trustProxy: true, roleMap: parseRoleMap("admins=operator,editors=editor") };
  const headers = {
    host: "127.0.0.1:8080",
    "x-forwarded-host": "planer.example",
    "x-authentik-username": "alice",
  };
  assert.equal(resolveRequestAccess(fakeRequest(headers), options).role, "viewer", "no groups = viewer");
  assert.equal(
    resolveRequestAccess(fakeRequest({ ...headers, "x-authentik-groups": "editors" }), options).role,
    "editor",
  );
  assert.equal(
    resolveRequestAccess(fakeRequest({ ...headers, "x-authentik-groups": "editors|admins" }), options).role,
    "operator",
  );
  assert.equal(
    resolveRequestAccess(fakeRequest({ host: "127.0.0.1:8080" }), options).role,
    "operator",
    "the local single-operator mode stays operator",
  );
  assert.equal(
    resolveRequestAccess(fakeRequest({ ...headers, "x-authentik-username": "" }), options).role,
    null,
    "a proxied request without an identity has no role",
  );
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

function csrfOf(body: string): string {
  const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(body)?.[1];
  assert.ok(csrf, "page carries a CSRF token");
  return csrf;
}

test("the page escapes a hostile proxy identity and role", () => {
  const hostile = "\"><script>alert(1)</script>";
  const html = renderIndex({ csrfToken: hostile, role: hostile, identity: hostile });
  assert.equal(html.includes(hostile), false, "raw identity/role/CSRF never reach the page");
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.match(html, /data-identity="&quot;&gt;&lt;script&gt;/u);
  assert.match(html, /name="csrf-token" content="&quot;&gt;&lt;script&gt;/u);
});

test("roles are enforced per request from the proxy groups, not the session", async () => {
  const config = resolveConfig({ dataDir: `/tmp/igplan-roles-${process.pid}-${Math.random().toString(16).slice(2)}`, create: true });
  const repo = new Repository(openDatabase(":memory:"));
  repo.registerAsset({ id: "as_role", classification: "green", contentHash: "hr" });
  const running = await startAppServer({
    config,
    repo,
    access: {
      publicHosts: ["planer.example"],
      trustProxy: true,
      roleMap: parseRoleMap("admins=operator,editors=editor"),
    },
  });
  try {
    const base = { host: "planer.example", "x-forwarded-host": "planer.example", "x-forwarded-proto": "https" };
    const as = (identity: string, groups = "") =>
      ({ ...base, "x-authentik-username": identity, ...(groups === "" ? {} : { "x-authentik-groups": groups }) });

    const editorPage = await raw(running.url, { headers: as("alice", "editors") });
    assert.equal(editorPage.status, 200);
    assert.match(editorPage.body, /data-role="editor"/u);
    assert.match(editorPage.body, /alice · Redakteur/u, "the acting identity and role are visible");
    const editorCookie = cookieOf(editorPage.headers);
    const editorCsrf = csrfOf(editorPage.body);

    const created = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...as("alice", "editors"), cookie: editorCookie, "x-csrf-token": editorCsrf },
      body: JSON.stringify({ format: "feed", assetIds: ["as_role"], caption: "Rollen-Test" }),
    });
    assert.equal(created.status, 201, created.body);

    const viewerPage = await raw(running.url, { headers: as("bob") });
    assert.equal(viewerPage.status, 200);
    assert.match(viewerPage.body, /data-role="viewer"/u);
    const viewerCookie = cookieOf(viewerPage.headers);
    const viewerCsrf = csrfOf(viewerPage.body);

    const viewerRead = await raw(running.url, { path: "/api/v1/drafts", headers: { ...as("bob"), cookie: viewerCookie } });
    assert.equal(viewerRead.status, 200, "viewers may read");
    const viewerWrite = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...as("bob"), cookie: viewerCookie, "x-csrf-token": viewerCsrf },
      body: JSON.stringify({ format: "feed", assetIds: ["as_role"] }),
    });
    assert.equal(viewerWrite.status, 403, "viewers may not create drafts");
    assert.match(viewerWrite.body, /needs editor/u);

    const editorOperatorOnly = await raw(running.url, {
      method: "POST",
      path: "/api/v1/accounts/oauth/start",
      headers: { ...as("alice", "editors"), cookie: editorCookie, "x-csrf-token": editorCsrf },
    });
    assert.equal(editorOperatorOnly.status, 403, "account OAuth is operator-only");
    assert.match(editorOperatorOnly.body, /needs operator/u);

    // Demotion: the same session, but the proxy now asserts viewer groups.
    const demoted = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...as("alice"), cookie: editorCookie, "x-csrf-token": editorCsrf },
      body: JSON.stringify({ format: "feed", assetIds: ["as_role"] }),
    });
    assert.equal(demoted.status, 403, "the role is resolved per request, not stored in the session");
  } finally {
    await running.close();
    repo.db.close();
  }
});

test("mutations are audited with actor, role and outcome; the trail is read-only", async () => {
  const config = resolveConfig({ dataDir: `/tmp/igplan-audit-${process.pid}-${Math.random().toString(16).slice(2)}`, create: true });
  const repo = new Repository(openDatabase(":memory:"));
  repo.registerAsset({ id: "as_audit", classification: "green", contentHash: "ha" });
  const agentTokens = new Map([["secret-agent-token", { capabilities: ["draft:read"] }]]);
  const running = await startAppServer({
    config,
    repo,
    agentTokens,
    access: {
      publicHosts: ["planer.example"],
      trustProxy: true,
      roleMap: parseRoleMap("editors=editor"),
    },
  });
  try {
    const base = { host: "planer.example", "x-forwarded-host": "planer.example", "x-forwarded-proto": "https" };
    const page = await raw(running.url, { headers: { ...base, "x-authentik-username": "alice", "x-authentik-groups": "editors" } });
    const cookie = cookieOf(page.headers);
    const csrf = csrfOf(page.body);
    const headers = { ...base, "x-authentik-username": "alice", "x-authentik-groups": "editors", cookie, "x-csrf-token": csrf };

    const created = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers,
      body: JSON.stringify({ format: "feed", assetIds: ["as_audit"] }),
    });
    assert.equal(created.status, 201);
    assert.ok(created.headers["x-request-id"], "responses carry a request id");

    // An agent without the capability is denied and audited as an agent.
    const agentDenied = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...base, authorization: "Bearer secret-agent-token" },
    });
    assert.equal(agentDenied.status, 403);

    // An unknown bearer token is denied and still attributed as an agent.
    const unknownAgent = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: { ...base, authorization: "Bearer not-a-real-token" },
    });
    assert.equal(unknownAgent.status, 401);

    // A proxied request without any identity is denied and not called "local".
    const anonymous = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: base,
      body: JSON.stringify({ format: "feed", assetIds: ["as_audit"] }),
    });
    assert.equal(anonymous.status, 401);

    // A viewer mutation is denied and audited too.
    const viewerPage = await raw(running.url, { headers: { ...base, "x-authentik-username": "bob" } });
    const viewerHeaders = {
      ...base, "x-authentik-username": "bob", cookie: cookieOf(viewerPage.headers),
      "x-csrf-token": csrfOf(viewerPage.body),
    };
    const viewerDenied = await raw(running.url, {
      method: "POST",
      path: "/api/v1/drafts",
      headers: viewerHeaders,
      body: JSON.stringify({ format: "feed", assetIds: ["as_audit"] }),
    });
    assert.equal(viewerDenied.status, 403);

    const trail = await raw(running.url, { path: "/api/v1/audit", headers: viewerHeaders });
    assert.equal(trail.status, 200);
    const events = (JSON.parse(trail.body) as { events: Array<Record<string, unknown>> }).events;
    const allowed = events.filter((event) => event["outcome"] === "allowed");
    assert.ok(allowed.some((event) => event["actorSubject"] === "alice" && event["actorRole"] === "editor"));
    assert.ok(events.some((event) => event["outcome"] === "denied" && String(event["actorSubject"]).startsWith("agent:")));
    assert.ok(events.some((event) => event["outcome"] === "denied" && event["actorSubject"] === "agent:unknown" && event["actorKind"] === "agent"));
    assert.ok(events.some((event) => event["outcome"] === "denied" && event["actorSubject"] === "anonymous"), "no identity is not the local operator");
    assert.ok(events.some((event) => event["outcome"] === "denied" && event["actorSubject"] === "bob"));
    assert.ok(events.some((event) => event["targetKind"] === "drafts"), "the audit names the target kind");
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes("secret-agent-token"), false, "tokens never reach the trail");
    assert.equal(serialized.includes(csrf), false, "CSRF secrets never reach the trail");
    assert.equal(serialized.includes(cookie), false, "session cookies never reach the trail");

    const noDelete = await raw(running.url, {
      method: "DELETE", path: "/api/v1/audit", headers: viewerHeaders,
    });
    assert.equal(noDelete.status, 404, "the trail has no delete route");
    const badLimit = await raw(running.url, { path: "/api/v1/audit?limit=501", headers: viewerHeaders });
    assert.equal(badLimit.status, 400);
  } finally {
    await running.close();
    repo.db.close();
  }
});
