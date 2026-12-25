/** #124: human UI sessions survive a server restart/deploy without re-login. */

import { strict as assert } from "node:assert";
import { request } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionStore, cookieValue } from "../src/app/sessions.ts";
import { startAppServer } from "../src/app/server.ts";
import { resolveConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

async function raw(
  url: string,
  options: { method?: string; path?: string; headers?: Record<string, string> },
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
    req.end();
  });
}

test("SQLite sessions survive a new store, hash-only token, same CSRF, expiry and caps", () => {
  const db = openDatabase(":memory:");
  let clock = 1_000_000;
  const now = () => clock;
  try {
    const first = new SessionStore({ database: db, now, idleMs: 1_000, absoluteMs: 10_000 });
    const created = first.create("opencode");
    assert.equal(created.identity, "opencode");
    assert.equal(created.csrf.length > 20, true);

    const stored = db.prepare("SELECT * FROM ui_sessions").all() as Record<string, unknown>[];
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.["token_hash"], createHash("sha256").update(created.token).digest("hex"));
    assert.equal(stored[0]?.["csrf"], created.csrf, "the open UI keeps its CSRF secret across restarts");
    assert.equal(JSON.stringify(stored).includes(created.token), false, "no plaintext session token in SQLite");

    // A brand-new store instance (server restart) reads the same rows.
    const restarted = new SessionStore({ database: db, now, idleMs: 1_000, absoluteMs: 10_000 });
    assert.equal(restarted.size(), 1);
    const loaded = restarted.get(created.token, { touch: false });
    assert.ok(loaded);
    assert.equal(loaded.identity, "opencode");
    assert.equal(loaded.csrf, created.csrf);

    // Touch persists, idle expiry deletes the row.
    clock += 900;
    restarted.touch(created.token);
    clock += 900;
    assert.ok(restarted.get(created.token, { touch: false }), "touch extends the idle window across restarts");
    clock += 1_100;
    assert.equal(restarted.get(created.token), null);
    assert.equal(restarted.size(), 0);

    // Absolute lifetime and per-identity eviction are enforced in SQLite too.
    const capped = new SessionStore({
      database: db,
      now,
      idleMs: 100_000,
      absoluteMs: 100_000,
      maxSessions: 3,
      maxPerIdentity: 2,
    });
    clock += 10_000;
    const alice1 = capped.create("alice");
    clock += 10;
    const alice2 = capped.create("alice");
    clock += 10;
    const alice3 = capped.create("alice");
    clock += 10;
    const bob = capped.create("bob");
    assert.equal(capped.size(), 3);
    assert.equal(capped.get(alice1.token), null, "oldest session of an identity is evicted first");
    assert.ok(capped.get(alice2.token));
    assert.ok(capped.get(bob.token));
    clock += 200_000;
    assert.equal(capped.get(alice2.token), null, "absolute lifetime applies after restart");
    assert.equal(capped.get(alice3.token), null);
    assert.equal(capped.get(bob.token), null);
    const carol = capped.create("carol");
    assert.equal(capped.size(), 1, "expired rows are swept on the next create");
    assert.ok(capped.get(carol.token));
  } finally {
    db.close();
  }
});

test("an open proxy UI keeps its session and CSRF across an app-server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-session-restart-"));
  const db = openDatabase(":memory:");
  const config = resolveConfig({ dataDir: dir, create: true });
  const repo = new Repository(db);
  const access = {
    publicHosts: ["planer.example"],
    trustProxy: true,
    roleMap: new Map<string, "operator" | "viewer" | "editor">([["planner-admins", "operator"]]),
  };
  const base = {
    host: "planer.example",
    "x-forwarded-host": "planer.example",
    "x-forwarded-proto": "https",
    "x-authentik-username": "opencode",
    "x-authentik-groups": "planner-admins",
  };
  try {
    const first = await startAppServer({
      config,
      repo,
      access,
      sessions: new SessionStore({ database: db }),
    });
    let cookie: string;
    let csrf: string;
    try {
      const page = await raw(first.url, { headers: base });
      assert.equal(page.status, 200);
      const token = cookieValue(String(page.headers["set-cookie"] ?? ""), "igplan_session");
      assert.ok(token.length > 20);
      cookie = `igplan_session=${token}`;
      csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(page.body)?.[1] ?? "";
      assert.ok(csrf.length > 20);
      const api = await raw(first.url, {
        path: "/api/v1/drafts",
        headers: { ...base, cookie },
      });
      assert.equal(api.status, 200);
    } finally {
      await first.close();
    }

    // Simulate the deploy: same database, fresh in-memory state.
    const second = await startAppServer({
      config,
      repo,
      access,
      sessions: new SessionStore({ database: db }),
    });
    try {
      const api = await raw(second.url, {
        path: "/api/v1/drafts",
        headers: { ...base, cookie },
      });
      assert.equal(api.status, 200, "the open UI's session survives the restart");

      const mutation = await raw(second.url, {
        method: "POST",
        path: "/api/v1/draft-proposals",
        headers: { ...base, cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      });
      assert.notEqual(mutation.status, 401, "the CSRF token from the open page is still valid");
      assert.notEqual(mutation.status, 403, "the CSRF token passes the CSRF guard");

      const wrongIdentity = await raw(second.url, {
        path: "/api/v1/drafts",
        headers: { ...base, "x-authentik-username": "someone-else", cookie },
      });
      assert.equal(wrongIdentity.status, 401, "identity binding survives the restart");

      const withoutIdentity = await raw(second.url, {
        path: "/api/v1/drafts",
        headers: {
          host: "planer.example",
          "x-forwarded-host": "planer.example",
          "x-forwarded-proto": "https",
          cookie,
        },
      });
      assert.equal(withoutIdentity.status, 401, "a cookie without proxy identity is still refused");
    } finally {
      await second.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
