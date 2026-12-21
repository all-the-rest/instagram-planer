import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveRequestAccess } from "../src/app/access.ts";
import { startAppServer } from "../src/app/server.ts";
import { secureUnixSocket } from "../src/app/unix-socket.ts";
import { resolveConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { longSocketDir } from "./helpers/socket-dir.ts";

function socketRequest(
  socketPath: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = request({
      socketPath,
      path,
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolveRequest({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", rejectRequest);
    req.end(body);
  });
}

/** Resolves true when nothing accepts a TCP connection on the port. */
function tcpRefused(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const probe = connect(port, "127.0.0.1");
    probe.once("connect", () => {
      probe.destroy();
      resolveProbe(false);
    });
    probe.once("error", () => resolveProbe(true));
  });
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

function fakeRequest(
  headers: Record<string, string>,
  socket: { remoteAddress?: string | undefined; remoteFamily?: string | undefined },
): IncomingMessage {
  return { headers, socket } as unknown as IncomingMessage;
}

test("serve listens on a Unix socket (0660), answers requests and removes its socket on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-"));
  const socketPath = join(dir, "igplan.sock");
  const umaskBefore = process.umask();
  try {
    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(dir, "data"), create: true }),
      unixSocket: socketPath,
    });
    try {
      assert.equal(running.url, `unix:${socketPath}`);
      const socket = statSync(socketPath);
      assert.ok(socket.isSocket());
      assert.equal(socket.mode & 0o777, 0o660, "only owner and group may connect");
      assert.equal(process.umask(), umaskBefore, "the temporary umask is restored");

      const health = await socketRequest(socketPath, "/api/health", { host: "127.0.0.1" });
      assert.equal(health.status, 200);
      assert.deepEqual(JSON.parse(health.body), { ok: true });

      // A socket peer is host-local: the local operator session works without
      // a proxy identity, exactly like a loopback TCP request.
      const page = await socketRequest(socketPath, "/", { host: "127.0.0.1" });
      assert.equal(page.status, 200);
      assert.match(page.body, /Instagram-Planer/u);
    } finally {
      await running.close();
    }
    assert.equal(existsSync(socketPath), false, "the own socket is removed on close");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP tools/call over the Unix socket reaches the Agent API on the same socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-mcp-"));
  const socketPath = join(dir, "igplan.sock");
  const token = "unix-mcp-read-token";
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  try {
    repo.registerAsset({ id: "as_socket", classification: "green", contentHash: "hs" });
    repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Socket" });
    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(dir, "data"), create: true }),
      repo,
      unixSocket: socketPath,
      agentTokens: new Map([[token, { capabilities: ["draft:read"] }]]),
    });
    try {
      const headers = { host: "127.0.0.1", authorization: `Bearer ${token}` };
      const init = await socketRequest(socketPath, "/mcp", headers, JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "socket-test", version: "1" } },
      }));
      assert.equal(init.status, 200);
      assert.equal((JSON.parse(init.body) as { result: { protocolVersion: string } }).result.protocolVersion, "2025-06-18");

      // The inner Agent API request must go back through the same socket; with
      // a TCP-only forward it would fail ("local Agent API is unreachable").
      const call = await socketRequest(socketPath, "/mcp", headers, JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "draft_list", arguments: {} },
      }));
      const result = (JSON.parse(call.body) as {
        result: { isError: boolean; content: { text: string }[] };
      }).result;
      assert.equal(result.isError, false, result.content[0]?.text);
      assert.equal((JSON.parse(result.content[0]?.text ?? "{}") as { drafts: unknown[] }).drafts.length, 1);
    } finally {
      await running.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Unix socket peer is host-local: headers are trusted only with trustProxy", () => {
  const unixPeer = { remoteAddress: undefined, remoteFamily: undefined };
  const headers = {
    host: "127.0.0.1:8091",
    "x-forwarded-host": "planer.example",
    "x-forwarded-proto": "https",
    "x-authentik-username": "alice",
    "x-authentik-groups": "admins",
  };

  const untrusted = resolveRequestAccess(fakeRequest(headers, unixPeer));
  assert.equal(untrusted.allowed, true, "a socket peer is allowed like loopback");
  assert.equal(untrusted.identity, null, "no identity header without trustProxy");
  assert.equal(untrusted.trustedProxy, false);
  assert.equal(untrusted.secure, false);

  const trusted = resolveRequestAccess(fakeRequest(headers, unixPeer), {
    publicHosts: ["planer.example"],
    trustProxy: true,
  });
  assert.equal(trusted.allowed, true);
  assert.equal(trusted.host, "planer.example");
  assert.equal(trusted.identity, "alice");
  assert.deepEqual(trusted.groups, ["admins"]);
  assert.equal(trusted.trustedProxy, true);

  const unlisted = resolveRequestAccess(fakeRequest({ ...headers, "x-forwarded-host": "evil.example" }, unixPeer), {
    publicHosts: ["planer.example"],
    trustProxy: true,
  });
  assert.equal(unlisted.allowed, false, "the Host allowlist still applies");

  const remoteTcp = resolveRequestAccess(fakeRequest(headers, { remoteAddress: "203.0.113.9" }), {
    publicHosts: ["planer.example"],
    trustProxy: true,
  });
  assert.equal(remoteTcp.allowed, false, "a non-local TCP peer stays rejected");
  assert.equal(remoteTcp.identity, null);
});

test("an occupied socket is never deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-busy-"));
  const socketPath = join(dir, "igplan.sock");
  const foreign = createNetServer();
  try {
    await new Promise<void>((resolveListen) => foreign.listen(socketPath, resolveListen));
    await assert.rejects(
      () => startAppServer({ config: resolveConfig({ dataDir: join(dir, "data"), create: true }), unixSocket: socketPath }),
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

test("a non-socket file at the socket path is never deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-file-"));
  const socketPath = join(dir, "igplan.sock");
  try {
    writeFileSync(socketPath, "operator data");
    await assert.rejects(
      () => startAppServer({ config: resolveConfig({ dataDir: join(dir, "data"), create: true }), unixSocket: socketPath }),
      /not a socket/u,
    );
    assert.equal(readFileSync(socketPath, "utf8"), "operator data");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve close keeps a foreign file that replaced its socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-replaced-"));
  const socketPath = join(dir, "igplan.sock");
  try {
    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(dir, "data"), create: true }),
      unixSocket: socketPath,
    });
    // libuv unlinks the bound path on close; the foreign file must survive.
    unlinkSync(socketPath);
    writeFileSync(socketPath, "operator data");
    await running.close();
    assert.equal(readFileSync(socketPath, "utf8"), "operator data");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve close preserves a foreign file even when the aside name exceeds the socket limit", async () => {
  const { base, dir } = longSocketDir("igplan-unix-long");
  const socketPath = join(dir, "igplan.sock");
  try {
    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(base, "data"), create: true }),
      unixSocket: socketPath,
    });
    // The socket path itself must fit sockaddr_un, but the aside name only
    // needs PATH_MAX: the close path never connects to it.
    unlinkSync(socketPath);
    writeFileSync(socketPath, "operator data");
    await running.close();
    assert.equal(readFileSync(socketPath, "utf8"), "operator data", "the foreign file survives");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("serve close still closes the listener when the socket path cannot be preserved", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can rename inside a read-only directory");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-nowrite-"));
  const socketPath = join(dir, "igplan.sock");
  try {
    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(dir, "data"), create: true }),
      unixSocket: socketPath,
    });
    unlinkSync(socketPath);
    writeFileSync(socketPath, "operator data");
    // A read-only directory makes the aside rename fail; close must still win.
    chmodSync(dir, 0o555);
    const warnings: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      warnings.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      // Must resolve: closing the listener may never depend on preserving the path.
      await running.close();
    } finally {
      process.stderr.write = originalWrite;
      chmodSync(dir, 0o755);
    }
    assert.match(warnings.join(""), /cannot preserve Unix socket path/u);
    assert.equal(running.server.listening, false, "the listener is closed despite the failed preservation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secureUnixSocket refuses a replaced socket and never chmods it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-secure-"));
  const socketPath = join(dir, "igplan.sock");
  const bound = createNetServer();
  const foreign = createNetServer();
  try {
    await new Promise<void>((resolveListen) => bound.listen(socketPath, resolveListen));
    const stats = lstatSync(socketPath);
    const identity = { dev: stats.dev, ino: stats.ino };
    // Replace the bound socket with a different one (same-uid attacker in a
    // writable directory): the identity is checked before any chmod.
    unlinkSync(socketPath);
    await new Promise<void>((resolveListen) => foreign.listen(socketPath, resolveListen));
    const foreignMode = lstatSync(socketPath).mode & 0o777;
    // AppError: the UI shows its message instead of the generic failure text.
    assert.throws(
      () => secureUnixSocket(socketPath, identity),
      (error: unknown) => error instanceof AppError && /changed before setting its mode/u.test(error.message),
    );
    assert.equal(lstatSync(socketPath).mode & 0o777, foreignMode, "a foreign socket is never chmodded");
  } finally {
    await new Promise<void>((resolveClose) => bound.close(() => resolveClose()));
    await new Promise<void>((resolveClose) => foreign.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secureUnixSocket never chmods a symlink target", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-symlink-"));
  const socketPath = join(dir, "igplan.sock");
  const target = join(dir, "target.txt");
  try {
    writeFileSync(target, "operator data");
    chmodSync(target, 0o644);
    symlinkSync(target, socketPath);
    assert.throws(() => secureUnixSocket(socketPath, { dev: 0, ino: 0 }), /no longer a socket/u);
    assert.equal(statSync(target).mode & 0o777, 0o644, "the symlink target keeps its mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale socket from a crashed process is replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-stale-"));
  const socketPath = join(dir, "igplan.sock");
  // A graceful close unlinks the socket, so a stale file comes from a
  // crashed (killed) process; reproduce that with a child and SIGKILL.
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

    const running = await startAppServer({
      config: resolveConfig({ dataDir: join(dir, "data"), create: true }),
      unixSocket: socketPath,
    });
    try {
      const health = await socketRequest(socketPath, "/api/health", { host: "127.0.0.1" });
      assert.equal(health.status, 200);
    } finally {
      await running.close();
    }
    assert.equal(existsSync(socketPath), false);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startServeSocket(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const stdout = await new Promise<string>((resolveOut, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start: ${stderr}`)), 10_000);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      // Wait for the socket notice too: it carries the ignored-port hint.
      if (out.includes("Local review:") && out.includes("Unix socket:")) {
        clearTimeout(timer);
        resolveOut(out);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early (${code}): ${stderr}`));
    });
  });
  const stop = async (): Promise<void> => {
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      const timer = setTimeout(resolveExit, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  };
  return { stdout, stop };
}

test("serve: a Unix socket wins over --port without binding TCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-unix-cli-"));
  const socketPath = join(dir, "igplan.sock");
  const port = await freePort();
  try {
    const served = await startServeSocket(
      ["--data-dir", join(dir, "data"), "--unix-socket", socketPath, "--port", String(port)],
      { IGPLAN_PORT: String(port) },
    );
    try {
      assert.match(served.stdout, new RegExp(`Local review: unix:${socketPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
      assert.match(served.stdout, /--port\/IGPLAN_PORT ignored/u);
      assert.equal(await tcpRefused(port), true, "no TCP listener beside the socket");
      const health = await socketRequest(socketPath, "/api/health", { host: "127.0.0.1" });
      assert.equal(health.status, 200);
    } finally {
      await served.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
