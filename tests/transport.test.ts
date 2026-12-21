import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppError } from "../src/core/errors.ts";
import {
  newOpaqueImageId,
  startImageServer,
} from "../src/transport/image-server.ts";
import {
  spawnImageChild,
  startImageJobSession,
} from "../src/transport/image-session.ts";
import {
  childSandboxProfile,
  wrapChildCommand,
} from "../src/transport/sandbox.ts";
import {
  isValidRouteName,
  newRouteName,
  OAUTH_ROUTE,
  openOAuthTunnel,
  OpenTunnelProvider,
  removeProfile,
  SimulatedTunnelProvider,
  type TunnelProvider,
} from "../src/transport/tunnel.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const imageA = jpegFixture({ label: "fixture-alpha" });
const imageB = jpegFixture({ label: "fixture-beta" });

function rawGet(url: string, path: string, host: string): Promise<{ status: number; body: Buffer }> {
  const target = new URL(url);
  return new Promise((resolveResult, rejectResult) => {
    const req = request(
      { host: target.hostname, port: target.port, path, headers: { host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolveResult({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", rejectResult);
    req.end();
  });
}

async function statusOrRefused(url: string): Promise<number | null> {
  try {
    return (await fetch(url)).status;
  } catch {
    return null;
  }
}

test("image server serves exact bytes with minimal headers; HEAD has no body", async () => {
  const id = newOpaqueImageId();
  const running = await startImageServer(new Map([[id, imageA]]));
  try {
    const response = await fetch(`${running.url}/m/${id}.jpg`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.equal(response.headers.get("content-length"), String(imageA.length));
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("location"), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageA);

    const head = await fetch(`${running.url}/m/${id}.jpg`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "image/jpeg");
    assert.equal(head.headers.get("content-length"), String(imageA.length));
    assert.equal(head.headers.get("location"), null);
    assert.equal(await head.text(), "");
  } finally {
    await running.close();
  }
});

test("every other path and method gets the same neutral 404", async () => {
  const id = newOpaqueImageId();
  const running = await startImageServer(new Map([[id, imageA]]));
  try {
    const paths = [
      "/",
      "/api/v1/drafts",
      `/m/${"a".repeat(64)}.jpg`,
      `/m/${id}.png`,
      `/m/../etc`,
      `/m/${id}.jpg/extra`,
      `/m/${id}`,
    ];
    let neutral: string | undefined;
    for (const path of paths) {
      const response = await fetch(`${running.url}${path}`);
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get("location"), null, path);
      const body = await response.text();
      assert.ok(!body.includes("private comment"), path);
      assert.ok(!body.includes("\xff\xd8"), path);
      neutral ??= body;
      assert.equal(body, neutral, path);
    }
    // fetch normalises dot segments before sending, so raw requests cover the
    // encoded traversal variants that actually reach the server.
    const rawPaths = [
      "/m/%2e%2e/etc",
      "/m/..%2fetc",
      `/m/%2e%2e%2f${id}.jpg`,
      `/m/${id}%00.jpg`,
      `/m/${id}.jpg%00`,
      // A backslash parses as "/" for http urls, so this is the valid form
      // with an unknown id: normalised, then rejected like any unknown id.
      `/m\\${"b".repeat(64)}.jpg`,
    ];
    for (const path of rawPaths) {
      const { status, body } = await rawGet(running.url, path, "127.0.0.1");
      assert.equal(status, 404, path);
      assert.equal(body.toString(), neutral, path);
    }
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await fetch(`${running.url}/m/${id}.jpg`, { method });
      assert.equal(response.status, 404, method);
      assert.equal(response.headers.get("location"), null, method);
      assert.equal(await response.text(), neutral, method);
    }
    const withBody = await fetch(`${running.url}/m/${id}.jpg`, { method: "POST", body: "x" });
    assert.equal(withBody.status, 404);
    assert.equal(withBody.headers.get("location"), null);

    assert.deepEqual(running.stats(), {
      requestsServed: 0,
      bytesServed: 0,
      rejected: paths.length + rawPaths.length + 5,
    });
  } finally {
    await running.close();
  }
});

test("public Host reaches a valid id; Host is not an authentication boundary", async () => {
  const id = newOpaqueImageId();
  const running = await startImageServer(new Map([[id, imageA]]));
  const publicHost = "igp-abc123.tunnel.example";
  try {
    const known = await rawGet(running.url, `/m/${id}.jpg`, publicHost);
    assert.equal(known.status, 200);
    assert.deepEqual(known.body, imageA);

    const unknown = await rawGet(running.url, `/m/${"b".repeat(64)}.jpg`, publicHost);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.toString(), "Not Found");
    assert.equal((await rawGet(running.url, "/", publicHost)).status, 404);
    assert.equal((await rawGet(running.url, "/api/v1/drafts", publicHost)).status, 404);
  } finally {
    await running.close();
  }
});

test("invalidate, deadline and caps stop serving and count rejections", async () => {
  const id = newOpaqueImageId();
  const capped = await startImageServer(new Map([[id, imageA]]), { maxRequests: 2 });
  try {
    assert.equal((await fetch(`${capped.url}/m/${id}.jpg`)).status, 200);
    assert.equal((await fetch(`${capped.url}/m/${id}.jpg`, { method: "HEAD" })).status, 200);
    const third = await fetch(`${capped.url}/m/${id}.jpg`);
    assert.equal(third.status, 404);
    assert.deepEqual(capped.stats(), { requestsServed: 2, bytesServed: imageA.length, rejected: 1 });
  } finally {
    await capped.close();
  }

  const byteCapped = await startImageServer(new Map([[id, imageA]]), { maxBytes: imageA.length + 1 });
  try {
    assert.equal((await fetch(`${byteCapped.url}/m/${id}.jpg`)).status, 200);
    assert.equal((await fetch(`${byteCapped.url}/m/${id}.jpg`)).status, 404);
    assert.deepEqual(byteCapped.stats(), { requestsServed: 1, bytesServed: imageA.length, rejected: 1 });
  } finally {
    await byteCapped.close();
  }

  const invalidated = await startImageServer(new Map([[id, imageA]]));
  try {
    assert.equal((await fetch(`${invalidated.url}/m/${id}.jpg`)).status, 200);
    invalidated.invalidate();
    assert.equal((await fetch(`${invalidated.url}/m/${id}.jpg`)).status, 404);
  } finally {
    await invalidated.close();
  }

  const expired = await startImageServer(new Map([[id, imageA]]), {
    deadlineAt: new Date(Date.now() - 1_000),
  });
  try {
    assert.equal((await fetch(`${expired.url}/m/${id}.jpg`)).status, 404);
    assert.equal(expired.stats().rejected, 1);
  } finally {
    await expired.close();
  }
});

test("closing the listener frees the loopback port", async () => {
  const running = await startImageServer(new Map([[newOpaqueImageId(), imageA]]));
  const { port } = running;
  await running.close();
  const probe = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    probe.once("error", rejectListen);
    probe.listen(port, "127.0.0.1", () => {
      probe.off("error", rejectListen);
      resolveListen();
    });
  });
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
});

test("in-process session: public urls, preflight, stop is idempotent and frees the port", async () => {
  const session = await startImageJobSession({
    images: [imageA],
    provider: new SimulatedTunnelProvider(),
    inProcess: true,
    now: () => new Date("2099-01-01T10:00:00.000Z"),
  });
  try {
    assert.match(session.routeName, /^igp-[0-9a-f]{16}$/);
    assert.equal(session.publicUrls.length, 1);
    assert.equal(session.deadlineAt.toISOString(), "2099-01-01T10:10:00.000Z");
    const response = await fetch(session.publicUrls[0] as string);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageA);
    await session.preflight();
    assert.equal(session.stats().requestsServed, 2);
    const base = new URL(session.publicUrls[0] as string).origin;
    assert.equal(await statusOrRefused(`${base}/m/${session.preflightId}.jpg`), 404);

    await session.stop();
    await session.stop();
    assert.equal(await statusOrRefused(session.publicUrls[0] as string), null);
    const probe = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      probe.once("error", rejectListen);
      probe.listen(session.port, "127.0.0.1", () => {
        probe.off("error", rejectListen);
        resolveListen();
      });
    });
    await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  } finally {
    await session.stop();
  }
});

test("inProcess is refused outside the node test runner", async () => {
  const previous = process.env["NODE_TEST_CONTEXT"];
  delete process.env["NODE_TEST_CONTEXT"];
  try {
    await assert.rejects(
      () => startImageJobSession({
        images: [imageA],
        provider: new SimulatedTunnelProvider(),
        inProcess: true,
      }),
      (error: unknown) => error instanceof AppError && error.code === "validation" &&
        /inProcess is test-only/.test(error.message),
    );
  } finally {
    if (previous === undefined) delete process.env["NODE_TEST_CONTEXT"];
    else process.env["NODE_TEST_CONTEXT"] = previous;
  }
});

test("preflight uses a harmless resource and rejects a tampered public url", async () => {
  const decoy = await startImageServer(new Map([[newOpaqueImageId(), imageA]]));
  const tampered: TunnelProvider = {
    async connect(args) {
      return { urls: { [args.routeName]: decoy.url }, close: async () => {} };
    },
  };
  const session = await startImageJobSession({
    images: [imageA],
    provider: tampered,
    inProcess: true,
  });
  try {
    await assert.rejects(
      session.preflight(),
      (error: unknown) => error instanceof AppError && error.code === "unavailable" &&
        /preflight failed/.test(error.message),
    );
    // The temporary id is gone even after the failed preflight.
    assert.equal(
      await statusOrRefused(`http://127.0.0.1:${session.port}/m/${session.preflightId}.jpg`),
      404,
    );
  } finally {
    await session.stop();
    await decoy.close();
  }
});

test("negative paths through the session public url stay neutral", async () => {
  const session = await startImageJobSession({
    images: [imageA],
    provider: new SimulatedTunnelProvider(),
    inProcess: true,
  });
  try {
    const first = new URL(session.publicUrls[0] as string);
    const cases: Array<[string, string]> = [
      ["GET", "/"],
      ["GET", "/api/v1/drafts"],
      ["GET", `/m/${newOpaqueImageId()}.jpg`],
      ["POST", first.pathname],
    ];
    for (const [method, path] of cases) {
      const response = await fetch(`${first.origin}${path}`, { method });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(response.headers.get("location"), null);
      const body = await response.text();
      assert.equal(body, "Not Found");
      assert.ok(!body.includes("private comment"));
    }
  } finally {
    await session.stop();
  }
});

test("stop survives a throwing provider close, kills the child and frees the port", async () => {
  let closes = 0;
  const flaky: TunnelProvider = {
    async connect(args) {
      return {
        urls: { [args.routeName]: `http://127.0.0.1:${args.localPort}` },
        close: async () => {
          closes += 1;
          throw new Error("close failed");
        },
      };
    },
  };
  const session = await startImageJobSession({ images: [imageA], provider: flaky });
  const url = session.publicUrls[0] as string;
  try {
    assert.equal((await fetch(url)).status, 200);
    await session.stop();
    await session.stop();
    assert.equal(closes, 1);
    assert.equal(await statusOrRefused(url), null);
    const probe = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      probe.once("error", rejectListen);
      probe.listen(session.port, "127.0.0.1", () => {
        probe.off("error", rejectListen);
        resolveListen();
      });
    });
    await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  } finally {
    await session.stop();
  }
});

test("deadline is armed before a slow connect finishes", async () => {
  let aborted = false;
  const slow: TunnelProvider = {
    async connect(args) {
      args.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      return {
        urls: { [args.routeName]: `http://127.0.0.1:${args.localPort}` },
        close: async () => {},
      };
    },
  };
  const session = await startImageJobSession({
    images: [imageA],
    provider: slow,
    inProcess: true,
    ttlMs: 10,
  });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  assert.equal(aborted, true);
  assert.ok(session.deadlineAt.getTime() <= Date.now());
  assert.equal(await statusOrRefused(session.publicUrls[0] as string), null);
  await session.stop();
});

test("session deadline ends the job without the tunnel reconnecting", async () => {
  const session = await startImageJobSession({
    images: [imageA],
    provider: new SimulatedTunnelProvider(),
    inProcess: true,
    ttlMs: 20,
  });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
  const status = await statusOrRefused(session.publicUrls[0] as string);
  assert.ok(status === null || status === 404, `unexpected status ${status}`);
  await session.stop();
});

test("real child process session serves only the approved bytes through the tunnel url", async () => {
  const session = await startImageJobSession({
    images: [imageA, imageB],
    provider: new SimulatedTunnelProvider(),
  });
  try {
    assert.equal(session.publicUrls.length, 2);
    for (const [index, url] of session.publicUrls.entries()) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), index === 0 ? imageA : imageB);
    }
    await session.preflight();
    const base = new URL(session.publicUrls[0] as string).origin;
    assert.equal(await statusOrRefused(`${base}/m/${session.preflightId}.jpg`), 404);
  } finally {
    await session.stop();
  }
  assert.equal(await statusOrRefused(session.publicUrls[0] as string), null);
});

test("image child ready line has only ready and port; env is scrubbed; stdin close exits", async () => {
  const canary = "igplan-canary-secret-value";
  process.env["IGPLAN_TEST_CANARY"] = canary;
  let child: Awaited<ReturnType<typeof spawnImageChild>> | undefined;
  try {
    const id = newOpaqueImageId();
    child = await spawnImageChild({
      files: [{ id, dataBase64: imageA.toString("base64") }],
    });
    assert.ok(child.pid > 0);
    assert.ok(Number.isInteger(child.port) && child.port > 0);
    const response = await fetch(`http://127.0.0.1:${child.port}/m/${id}.jpg`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageA);

    if (process.platform === "linux") {
      // With bwrap, child.pid is the supervisor, not the sandboxed child: the
      // child lives in its own PID namespace and is invisible from the host.
      // The supervisor inherits the scrubbed spawn environment; the child's
      // environment is bwrap's --clearenv (covered in tests/sandbox.test.ts).
      // Without bwrap, pid is the child itself.
      const environ = readFileSync(`/proc/${child.pid}/environ`);
      assert.ok(!environ.includes(Buffer.from(canary)));
      assert.ok(environ.includes(Buffer.from("PATH=")));
      const cmdline = readFileSync(`/proc/${child.pid}/cmdline`);
      if (cmdline.includes(Buffer.from("bwrap"))) {
        assert.ok(cmdline.includes(Buffer.from("--clearenv")));
      }
    }

    await child.invalidate();
    assert.equal((await fetch(`http://127.0.0.1:${child.port}/m/${id}.jpg`)).status, 404);
  } finally {
    delete process.env["IGPLAN_TEST_CANARY"];
    if (child) await child.kill();
  }
});

test("spawnImageChild reports a sandbox warning on stderr", async () => {
  // Force the Linux selection on any host (darwin never warns) and make the
  // sandbox unavailable through a configured but unusable IGPLAN_BWRAP.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalWrite = process.stderr.write;
  const previousBwrap = process.env["IGPLAN_BWRAP"];
  const chunks: string[] = [];
  let child: Awaited<ReturnType<typeof spawnImageChild>> | undefined;
  try {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    process.env["IGPLAN_BWRAP"] = join(tmpdir(), "igplan-missing-bwrap");
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    child = await spawnImageChild({ files: [] });
  } finally {
    process.stderr.write = originalWrite;
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    if (previousBwrap === undefined) delete process.env["IGPLAN_BWRAP"];
    else process.env["IGPLAN_BWRAP"] = previousBwrap;
    if (child) await child.kill();
  }
  const stderr = chunks.join("");
  assert.match(stderr, /^image-child sandbox: /mu);
  assert.match(stderr, /IGPLAN_BWRAP=.* is not executable/u);
  assert.match(stderr, /unsandboxed/u);
});

test("stdin end shuts the child down without an orphan", async () => {
  const id = newOpaqueImageId();
  const entry = new URL("../src/transport/image-child.ts", import.meta.url).pathname;
  const env: NodeJS.ProcessEnv = {};
  if (process.env["PATH"] !== undefined) env.PATH = process.env["PATH"];
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const exited = new Promise<number | null>((resolveExit) => child.once("exit", (code) => resolveExit(code)));
  child.stdin.write(`${JSON.stringify({ files: [{ id, dataBase64: imageA.toString("base64") }] })}\n`);
  await new Promise((resolveReady) => child.stdout.once("data", () => resolveReady(null)));
  child.stdin.end();
  const code = await Promise.race([
    exited,
    new Promise<number | null>((resolveTimeout) => setTimeout(() => resolveTimeout(-1), 2_000)),
  ]);
  assert.equal(code, 0);
});

test("route names are valid SDK labels and unique per job", async () => {
  const names = new Set(Array.from({ length: 32 }, () => newRouteName()));
  assert.equal(names.size, 32);
  const sdk = (await import("@opentunnel/client")) as { isValidRouteName(name: string): boolean };
  for (const name of names) {
    assert.match(name, /^igp-[0-9a-f]{16}$/);
    assert.equal(sdk.isValidRouteName(name), true);
  }
  // The fixed OAuth route must stay a stable, valid label; nothing else may
  // sneak past the per-job pattern.
  assert.equal(isValidRouteName(OAUTH_ROUTE), true);
  assert.equal(sdk.isValidRouteName(OAUTH_ROUTE), true);
  assert.equal(isValidRouteName("evil-route"), false);
});

test("openOAuthTunnel uses the fixed route, the bound port and a validated URL", async () => {
  const calls: Array<{ routeName: string; localPort: number }> = [];
  let closed = false;
  const provider: TunnelProvider = {
    connect: async (args) => {
      calls.push({ routeName: args.routeName, localPort: args.localPort });
      return {
        urls: { [args.routeName]: "https://igplan-oauth.example.org" },
        close: async () => {
          closed = true;
        },
      };
    },
  };
  const tunnel = await openOAuthTunnel(provider, { localPort: 8090, path: "/callback" });
  assert.deepEqual(calls, [{ routeName: OAUTH_ROUTE, localPort: 8090 }]);
  assert.equal(tunnel.redirectUri, "https://igplan-oauth.example.org/callback");
  await tunnel.close();
  assert.equal(closed, true);
});

test("openOAuthTunnel closes the route when the SDK URL is unusable", async () => {
  let closed = false;
  const provider: TunnelProvider = {
    connect: async (args) => ({
      urls: { [args.routeName]: "http://igplan-oauth.example.org" },
      close: async () => {
        closed = true;
      },
    }),
  };
  await assert.rejects(
    openOAuthTunnel(provider, { localPort: 8090, path: "/callback" }),
    (error: unknown) => error instanceof AppError && error.code === "unavailable",
  );
  assert.equal(closed, true);
});

test("tunnelCallbackUrl rejects missing, credential and host-changing URLs", async () => {
  const provider = (urls: Record<string, string>): TunnelProvider => ({
    connect: async () => ({ urls, close: async () => undefined }),
  });
  await assert.rejects(openOAuthTunnel(provider({}), { localPort: 1, path: "/callback" }),
    /did not return a url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://user:pass@host.example" }),
    { localPort: 1, path: "/callback" }), /unusable url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://igplan-oauth.example.org" }),
    { localPort: 1, path: "//evil.example/x" }), /unusable url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://127.0.0.1" }),
    { localPort: 1, path: "/callback" }), /non-public url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://localhost." }),
    { localPort: 1, path: "/callback" }), /non-public url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://[::ffff:7f00:1]" }),
    { localPort: 1, path: "/callback" }), /non-public url/u);
  await assert.rejects(openOAuthTunnel(provider({ [OAUTH_ROUTE]: "https://foo.localhost" }),
    { localPort: 1, path: "/callback" }), /non-public url/u);
});

test("OpenTunnelProvider constructs lazily and reports a missing SDK as unavailable", async () => {
  const provider = new OpenTunnelProvider();
  assert.equal(typeof provider.connect, "function");
  assert.equal(typeof provider.removeProfile, "function");

  const missing = new OpenTunnelProvider({ specifier: "@opentunnel/definitely-not-installed-igp" });
  const unavailableWithSdkHint = (error: unknown): boolean => error instanceof AppError &&
    error.code === "unavailable" &&
    /@opentunnel\/client/.test(error.message);
  await assert.rejects(
    missing.connect({ routeName: newRouteName(), localPort: 1 }),
    unavailableWithSdkHint,
  );
  await assert.rejects(missing.removeProfile(), unavailableWithSdkHint);
});

test("removeProfile fails loudly when the installed SDK has no tunnel.remove", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igp-sdk-no-remove-"));
  try {
    const modulePath = join(dir, "fake-sdk.mjs");
    writeFileSync(modulePath, [
      "export function create() {",
      "  return { tunnel: { connect: async () => ({ urls: {}, close: async () => {} }) }, dispose: async () => {} };",
      "}",
    ].join("\n"));
    await assert.rejects(
      removeProfile({ specifier: pathToFileURL(modulePath).href }),
      (error: unknown) => error instanceof AppError &&
        error.code === "unavailable" &&
        /does not expose tunnel\.remove/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("darwin sandbox profile grants module dirs, system libs and devices but no home", () => {
  const previous = process.env["IGPLAN_CHILD_SANDBOX"];
  delete process.env["IGPLAN_CHILD_SANDBOX"];
  try {
    const entry = "/projects/instagram-planer/src/transport/image-child.ts";
    const wrapped = wrapChildCommand("/usr/bin/node", [entry], "darwin", () => true);
    assert.equal(wrapped.command, "/usr/bin/sandbox-exec");
    assert.equal(wrapped.args[0], "-p");
    const profile = wrapped.args[1] as string;
    assert.ok(profile.includes("(deny default)"));
    assert.ok(profile.includes('(allow process-exec (literal "/usr/bin/node"))'));
    for (const grant of [
      '(allow file-read-data (literal "/usr/bin/node"))',
      '(subpath "/usr/lib")',
      '(subpath "/System/Library")',
      '(subpath "/projects/instagram-planer/src/transport")',
      '(subpath "/projects/instagram-planer/src/core")',
      '(literal "/dev/null")',
      '(literal "/dev/zero")',
      '(literal "/dev/urandom")',
      '(literal "/dev/random")',
    ]) {
      assert.ok(profile.includes(grant), grant);
    }
    for (const directive of [
      "network-bind", "network-inbound", "mach-lookup",
      "sysctl-read", "signal", "process-fork",
    ]) {
      assert.ok(profile.includes(directive), directive);
    }
    // Keychain/trust IPC stays explicitly denied even though mach-lookup is
    // granted broadly (#30). Each deny must follow the broad allow and no
    // later allow may re-open the service.
    const lines = profile.split("\n");
    const allowAt = lines.indexOf("(allow mach-lookup)");
    assert.ok(allowAt >= 0, "broad mach-lookup allow present");
    // A second broad allow after the denies would re-open every service
    // under last-match-wins while the per-service checks still passed.
    assert.equal(lines.lastIndexOf("(allow mach-lookup)"), allowAt);
    for (const denied of [
      "com.apple.securityd", "com.apple.securityd.xpc", "com.apple.trustd",
      "com.apple.trustd.agent", "com.apple.SecurityServer",
    ]) {
      const rule = `(deny mach-lookup (global-name "${denied}"))`;
      const at = lines.indexOf(rule);
      assert.ok(at > allowAt, `${denied} denied after the broad allow`);
      assert.equal(lines.lastIndexOf(rule), at);
      assert.ok(!profile.includes(`(allow mach-lookup (global-name "${denied}"))`), denied);
    }
    // Operations macOS rejected in issue #3 must never come back.
    for (const invalid of ["network-in ", "network-out ", "process-exit", "(local ip \"127.0.0.1\")"]) {
      assert.ok(!profile.includes(invalid), invalid);
    }
    for (const forbidden of ['(subpath "/Users', '(subpath "/home', "Documents", "Keychain"]) {
      assert.ok(!profile.includes(forbidden), forbidden);
    }
    assert.equal(wrapped.args[2], "/usr/bin/node");
    assert.equal(wrapped.args[3], entry);
    assert.ok(childSandboxProfile("/usr/bin/node", entry).includes("(deny default)"));
  } finally {
    if (previous === undefined) delete process.env["IGPLAN_CHILD_SANDBOX"];
    else process.env["IGPLAN_CHILD_SANDBOX"] = previous;
  }
});

test("sandbox opt-out and missing sandbox-exec keep the command unchanged", () => {
  const previous = process.env["IGPLAN_CHILD_SANDBOX"];
  const expected = { command: "/usr/bin/node", args: ["/app/child.ts"] };
  try {
    process.env["IGPLAN_CHILD_SANDBOX"] = "off";
    assert.deepEqual(wrapChildCommand("/usr/bin/node", ["/app/child.ts"], "darwin", () => true), expected);
    assert.deepEqual(
      wrapChildCommand("/usr/bin/node", ["/app/child.ts"], "linux", () => true, {
        PATH: "/usr/bin",
        IGPLAN_CHILD_SANDBOX: "off",
      }),
      expected,
    );
    delete process.env["IGPLAN_CHILD_SANDBOX"];
    assert.deepEqual(wrapChildCommand("/usr/bin/node", ["/app/child.ts"], "darwin", () => false), expected);
    // Linux without bwrap keeps the command but reports the missing sandbox.
    const linux = wrapChildCommand("/usr/bin/node", ["/app/child.ts"], "linux", () => false, { PATH: "/usr/bin" });
    assert.deepEqual({ command: linux.command, args: linux.args }, expected);
    assert.match(linux.warning ?? "", /bwrap/u);
  } finally {
    if (previous === undefined) delete process.env["IGPLAN_CHILD_SANDBOX"];
    else process.env["IGPLAN_CHILD_SANDBOX"] = previous;
  }
});

test("sandbox profile fails closed on relative or root-level entry paths", () => {
  // Relative entries would make the ancestor walk non-terminating; entries
  // directly under "/" (also "//x" and "/a/../x" after normalisation) would
  // collapse a source grant to (subpath "/").
  for (const entry of ["src/transport/image-child.ts", ".", "image-child.ts", "/image-child.ts", "/", "//image-child.ts", "/a/../image-child.ts"]) {
    assert.throws(
      () => childSandboxProfile("/usr/bin/node", entry),
      (error: unknown) => error instanceof AppError && error.code === "validation",
      entry,
    );
  }
  // A normal absolute entry still builds the deny-default profile.
  const profile = childSandboxProfile("/usr/bin/node", "/app/src/transport/image-child.ts");
  assert.ok(profile.includes("(deny default)"));
  assert.ok(profile.includes('(subpath "/app/src/transport")'));
});

test("darwin canary: the sandboxed image child cannot read a file in $HOME", { skip: process.platform !== "darwin" }, async () => {
  const canary = join(homedir(), `.igplan-canary-${process.pid}-${Date.now()}`);
  const marker = `canary-marker-${process.pid}-${Date.now()}`;
  writeFileSync(canary, marker, { mode: 0o600 });
  const entry = fileURLToPath(new URL("../src/transport/image-child.ts", import.meta.url));
  const probe = "try { process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8')); } catch { process.exit(42); }";
  const run = (command: string, args: string[]): Promise<{ code: number; stdout: string }> =>
    new Promise((resolveRun) => {
      const child = spawn(command, args);
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.on("error", () => {
        clearTimeout(timer);
        resolveRun({ code: 1, stdout });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code: code ?? 1, stdout });
      });
    });
  try {
    // Control: without the sandbox the same probe reads the canary.
    const control = await run(process.execPath, ["-e", probe, canary]);
    assert.equal(control.code, 0);
    assert.equal(control.stdout, marker);
    // The same profile can start node and read a granted path, so a non-zero
    // sandboxed result below means the $HOME read was denied, not a broken child.
    const profile = childSandboxProfile(process.execPath, entry);
    const granted = await run("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, "-e", probe, entry]);
    assert.equal(granted.code, 0);
    assert.equal(granted.stdout, readFileSync(entry, "utf8"));
    const sandboxed = await run("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, "-e", probe, canary]);
    assert.notEqual(sandboxed.code, 0);
    assert.ok(!sandboxed.stdout.includes(marker));
  } finally {
    rmSync(canary, { force: true });
  }
});

test("darwin canary: the Keychain IPC denies block a sandboxed keychain read", { skip: process.platform !== "darwin" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-kc-canary-"));
  const keychain = join(dir, "canary.keychain-db");
  const service = `com.igplan.canary.${process.pid}`;
  const secret = `canary-secret-${process.pid}`;
  const security = (args: string[]) => {
    const result = spawnSync("/usr/bin/security", args, { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  try {
    // Empty password: the throwaway keychain is never entered by a human.
    security(["create-keychain", "-p", "", keychain]);
    // -A: any application may read the item, so a denial below comes from the
    // sandbox and never from a Keychain ACL prompt.
    security(["add-generic-password", "-a", "canary", "-s", service, "-w", secret, "-A", keychain]);
    const entry = fileURLToPath(new URL("../src/transport/image-child.ts", import.meta.url));
    const profile = childSandboxProfile(process.execPath, entry);
    // The probe stands in for compromised child code. Full read access and
    // exec for the read-only `security` query isolate the IPC deny: the file
    // boundary is proven by the $HOME canary above.
    const grants = [
      '(allow process-exec (literal "/usr/bin/security"))',
      '(allow file-read* (subpath "/"))',
    ].join("\n");
    const deniedServices = [
      "com.apple.securityd", "com.apple.securityd.xpc", "com.apple.trustd",
      "com.apple.trustd.agent", "com.apple.SecurityServer",
    ];
    const probe = (profileText: string) => spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", profileText, "/usr/bin/security", "find-generic-password", "-s", service, "-w", keychain],
      { encoding: "utf8", cwd: dir, timeout: 30_000 },
    );
    // Control: without the Keychain/trust denies the same sandboxed command
    // reads the secret, so a later failure is the deny rules, not the probe.
    const controlProfile = profile
      .split("\n")
      .filter((line) => !deniedServices.some((name) => line.includes(`global-name "${name}"`)))
      .join("\n");
    const control = probe(`${controlProfile}\n${grants}\n`);
    assert.equal(control.status, 0);
    assert.equal(control.stdout.trim(), secret);
    const denied = probe(`${profile}\n${grants}\n`);
    assert.notEqual(denied.status, 0);
    assert.ok(!denied.stdout.includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
