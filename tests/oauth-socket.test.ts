/**
 * #88: the OAuth callback listener over a Unix socket.
 *
 * The browser keeps calling the registered public HTTPS redirect; Caddy in a
 * bridge network forwards /callback to this socket. The tests are synthetic:
 * no request leaves 127.0.0.1, and the token exchange is injected.
 */

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectAccount } from "../src/accounts/service.ts";
import { startLoopbackCallback, type LoopbackCallback } from "../src/accounts/oauth.ts";
import { MemoryTokenStore } from "../src/accounts/token-store.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { longSocketDir } from "./helpers/socket-dir.ts";

function socketRequest(
  socketPath: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = request({ socketPath, path, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolveRequest({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", rejectRequest);
    req.end();
  });
}

/** One connect attempt; the probe is always destroyed. Result: errno code, "connected" or "timeout". */
function tryConnect(socketPath: string): Promise<string> {
  return new Promise((resolveProbe) => {
    const probe = connect(socketPath);
    let settled = false;
    const finish = (result: string): void => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolveProbe(result);
    };
    probe.once("connect", () => finish("connected"));
    probe.once("error", (error: NodeJS.ErrnoException) => finish(error.code ?? "error"));
    probe.setTimeout(1_000, () => finish("timeout"));
  });
}

/**
 * A closed listener refuses new connections. The listening handle may close a
 * tick after abort, so retry briefly; each attempt has its own timeout and the
 * wait has a deadline - this never hangs and always destroys its probes.
 */
async function waitForRefusal(socketPath: string): Promise<string> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const result = await tryConnect(socketPath);
    if (result !== "connected" || Date.now() >= deadline) return result;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function connectSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolveConnect, rejectConnect) => {
    const socket = connect(socketPath);
    socket.once("connect", () => resolveConnect(socket));
    socket.once("error", rejectConnect);
  });
}

test("the OAuth callback answers over a Unix socket (0660) and removes it on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-sock-"));
  const socketPath = join(dir, "oauth.sock");
  const umaskBefore = process.umask();
  try {
    const callback = await startLoopbackCallback({ socketPath, state: "expected-state", timeoutMs: 2_000 });
    try {
      assert.equal(callback.redirectUri, `unix:${socketPath}`);
      const stats = statSync(socketPath);
      assert.ok(stats.isSocket());
      assert.equal(stats.mode & 0o777, 0o660, "only owner and group may connect");
      assert.equal(process.umask(), umaskBefore, "the temporary umask is restored");

      const response = await socketRequest(
        socketPath,
        "/callback?state=expected-state&code=socket-code",
        { host: "127.0.0.1" },
      );
      assert.equal(response.status, 200);
      assert.match(response.body, /close this window/u);
      assert.deepEqual(await callback.waitForCode(), { code: "socket-code", state: "expected-state" });
    } finally {
      callback.close();
    }
    assert.equal(existsSync(socketPath), false, "the own socket is removed on close");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a live callback socket is never deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-busy-"));
  const socketPath = join(dir, "oauth.sock");
  const foreign = createNetServer();
  try {
    await new Promise<void>((resolveListen) => foreign.listen(socketPath, resolveListen));
    await assert.rejects(
      () => startLoopbackCallback({ socketPath, state: "s", timeoutMs: 1_000 }),
      /already in use/u,
    );
    assert.ok(statSync(socketPath).isSocket(), "the foreign socket file stays");
    // And it still accepts connections: the foreign listener was not disturbed.
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const probe = connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolveConnect();
      });
      probe.once("error", rejectConnect);
    });
  } finally {
    await new Promise<void>((resolveClose) => foreign.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-socket file at the callback socket path is refused and kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-file-"));
  const socketPath = join(dir, "oauth.sock");
  try {
    writeFileSync(socketPath, "operator data");
    await assert.rejects(
      () => startLoopbackCallback({ socketPath, state: "s", timeoutMs: 1_000 }),
      /not a socket/u,
    );
    assert.equal(readFileSync(socketPath, "utf8"), "operator data");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale callback socket from a crashed process is replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-stale-"));
  const socketPath = join(dir, "oauth.sock");
  const child = spawn(process.execPath, [
    "-e",
    `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write('ready'))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolveReady, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolveReady();
      });
      child.once("exit", (code) => reject(new Error(`helper exited early (${code})`)));
    });
    child.kill("SIGKILL");
    await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    assert.ok(statSync(socketPath).isSocket(), "the killed process leaves the socket file behind");

    const callback = await startLoopbackCallback({ socketPath, state: "stale-state", timeoutMs: 2_000 });
    try {
      const response = await socketRequest(
        socketPath,
        "/callback?state=stale-state&code=stale-code",
        { host: "127.0.0.1" },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await callback.waitForCode(), { code: "stale-code", state: "stale-state" });
    } finally {
      callback.close();
    }
    assert.equal(existsSync(socketPath), false);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("close removes only the socket it bound, never a replacement file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-replaced-"));
  const socketPath = join(dir, "oauth.sock");
  try {
    const callback = await startLoopbackCallback({ socketPath, state: "s", timeoutMs: 2_000 });
    // Replace the path while the listener still runs on the unlinked inode.
    unlinkSync(socketPath);
    writeFileSync(socketPath, "operator data");
    callback.close();
    assert.equal(readFileSync(socketPath, "utf8"), "operator data", "a foreign file is kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("abort closes the OAuth listener: a new connection is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-close-"));
  const socketPath = join(dir, "oauth.sock");
  const controller = new AbortController();
  let held: Socket | undefined;
  try {
    await startLoopbackCallback({ socketPath, state: "signal-state", timeoutMs: 2_000, signal: controller.signal });
    // An idle client like a browser's keep-alive connection. It is not the
    // proof: server.close() ends it only on some platforms (Linux differs),
    // so the test must not wait for it - but it must not leak either.
    held = await connectSocket(socketPath);
    controller.abort();
    const refusal = await waitForRefusal(socketPath);
    assert.ok(
      refusal === "ECONNREFUSED" || refusal === "ENOENT",
      `the closed listener must refuse a new connection, got ${refusal}`,
    );
  } finally {
    held?.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("close restores a foreign file at a long path", async () => {
  const { base, dir } = longSocketDir("igplan-oauth-long");
  const socketPath = join(dir, "oauth.sock");
  const controller = new AbortController();
  try {
    await startLoopbackCallback({ socketPath, state: "signal-state", timeoutMs: 2_000, signal: controller.signal });
    // The aside name only needs PATH_MAX on the close path - it is never
    // passed to connect() - so the rename works next to the long directory.
    unlinkSync(socketPath);
    writeFileSync(socketPath, "operator data");
    controller.abort();
    assert.equal(readFileSync(socketPath, "utf8"), "operator data", "the foreign file is restored");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("connect over the callback socket accepts the public redirect host, rejects a foreign host and a wrong state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-public-"));
  const socketPath = join(dir, "oauth.sock");
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const store = new MemoryTokenStore();
  const state = "state-public";
  const redirect = "https://planner.reisinger.pictures/callback";
  let bound: LoopbackCallback | undefined;
  try {
    const account = await connectAccount({
      repo,
      tokenStore: store,
      loginMethod: "instagram_login",
      appId: "app-1",
      appSecret: "app-secret",
      oauthDeps: {
        createState: () => state,
        redirectUri: redirect,
        socketPath,
        startLoopbackCallback: async (options) => {
          bound = await startLoopbackCallback(options);
          return bound;
        },
        onAuthorizeUrl: (url) => {
          assert.equal(new URL(url).searchParams.get("redirect_uri"), redirect);
        },
        onCallbackStarted: async () => {
          // The allowlist is the exact redirect host, not "any public host".
          assert.equal(
            (await socketRequest(socketPath, `/callback?state=${state}&code=x`, { host: "evil.example" })).status,
            421,
          );
          // A wrong state is rejected without aborting the pending flow.
          assert.equal(
            (await socketRequest(socketPath, "/callback?state=wrong&code=x", { host: "planner.reisinger.pictures" })).status,
            400,
          );
          // Ports are normalized away; the public host itself is accepted.
          assert.equal(
            (await socketRequest(socketPath, `/callback?state=${state}&code=socket-code`, {
              host: "planner.reisinger.pictures:443",
            })).status,
            200,
          );
          return undefined;
        },
        exchangeCode: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3_600, tokenType: "long_lived" }),
        fetchIdentity: async () => ({ externalAccountId: "ig-socket", username: "socket-user", accountType: "BUSINESS" }),
      },
    });
    assert.equal(account.username, "socket-user");
    assert.equal(account.loginMethod, "instagram_login");
    assert.ok(bound !== undefined);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a callback socket without an explicit redirect URI is refused before binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-oauth-noredirect-"));
  const socketPath = join(dir, "oauth.sock");
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  try {
    await assert.rejects(
      connectAccount({
        repo,
        tokenStore: new MemoryTokenStore(),
        loginMethod: "instagram_login",
        appId: "app-1",
        appSecret: "app-secret",
        oauthDeps: {
          socketPath,
          fetchIdentity: async () => ({ externalAccountId: "ig-1", username: "u", accountType: null }),
        },
      }),
      /callback socket requires an explicit redirect URI/u,
    );
    assert.equal(existsSync(socketPath), false, "nothing was bound");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
