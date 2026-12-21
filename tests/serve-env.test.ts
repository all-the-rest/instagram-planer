import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const run = promisify(execFile);

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stderr: string }> {
  try {
    // Hermetic: an operator-exported IGPLAN_OAUTH_REDIRECT_URI must not change
    // the default under test (a caller can still set it explicitly).
    const { stderr } = await run(process.execPath, ["src/cli.ts", ...args], {
      env: { ...process.env, IGPLAN_OAUTH_REDIRECT_URI: "", ...env },
    });
    return { code: 0, stderr };
  } catch (error) {
    const e = error as { code?: number; stderr?: string };
    return { code: e.code ?? 1, stderr: e.stderr ?? "" };
  }
}

async function stopServe(child: ReturnType<typeof spawn>): Promise<void> {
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
}

async function startServe(args: string[], env: Record<string, string>): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, IGPLAN_OAUTH_REDIRECT_URI: "", ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  let url: string;
  try {
    url = await new Promise<string>((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not print its URL: ${stderr}`)), 10_000);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = /Local review: (http:\/\/\S+)/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[1] as string);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early (${code}): ${stderr}`));
      });
    });
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  return { url, stop: () => stopServe(child) };
}

/** Start serve and collect stdout until `until` matches (for startup notices). */
async function serveUntil(
  args: string[],
  env: Record<string, string>,
  until: RegExp,
): Promise<{ stdout: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, IGPLAN_OAUTH_REDIRECT_URI: "", ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  let stdout = "";
  try {
    await new Promise<void>((resolveOut, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not print ${until}: ${stderr}`)), 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (until.test(stdout)) {
          clearTimeout(timer);
          resolveOut();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early (${code}): ${stderr}`));
      });
    });
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  return { stdout, stop: () => stopServe(child) };
}

test("serve wires the OAuth callback socket and derives the public redirect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-oauth-socket-"));
  const callbackSocket = join(dir, "oauth.sock");
  try {
    const served = await serveUntil(
      [
        "--data-dir", join(dir, "data-a"),
        "--unix-socket", join(dir, "serve-a.sock"),
        "--public-host", "planner.reisinger.pictures",
      ],
      {
        IGPLAN_APP_ID: "123456",
        IGPLAN_APP_SECRET: "test-secret",
        IGPLAN_OAUTH_CALLBACK_SOCKET: callbackSocket,
      },
      /OAuth callback socket:/u,
    );
    try {
      // One exact public host becomes the HTTPS redirect the callback accepts.
      assert.ok(served.stdout.includes(
        `OAuth callback socket: ${callbackSocket} (redirect: https://planner.reisinger.pictures/callback)`,
      ), served.stdout);
    } finally {
      await served.stop();
    }

    // Several public hosts are ambiguous: fail closed instead of picking one.
    const ambiguous = await cli(["serve", "--data-dir", join(dir, "data-b"),
      "--unix-socket", join(dir, "serve-b.sock"), "--public-host", "a.example,b.example"], {
      IGPLAN_APP_ID: "123456",
      IGPLAN_APP_SECRET: "test-secret",
      IGPLAN_OAUTH_CALLBACK_SOCKET: callbackSocket,
    });
    assert.equal(ambiguous.code, 2);
    assert.match(ambiguous.stderr, /IGPLAN_OAUTH_CALLBACK_SOCKET with several public hosts requires IGPLAN_OAUTH_REDIRECT_URI/u);

    // The flag names itself in the message, not the environment variable.
    const ambiguousFlag = await cli(["serve", "--data-dir", join(dir, "data-c"),
      "--unix-socket", join(dir, "serve-c.sock"), "--public-host", "a.example,b.example",
      "--callback-socket", callbackSocket], {
      IGPLAN_APP_ID: "123456",
      IGPLAN_APP_SECRET: "test-secret",
    });
    assert.equal(ambiguousFlag.code, 2);
    assert.match(ambiguousFlag.stderr, /--callback-socket with several public hosts requires IGPLAN_OAUTH_REDIRECT_URI/u);
    assert.equal(ambiguousFlag.stderr.includes("IGPLAN_OAUTH_CALLBACK_SOCKET"), false, ambiguousFlag.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve normalizes the public host for the derived redirect and --callback-socket wins over the env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-oauth-normalize-"));
  const flagSocket = join(dir, "oauth-flag.sock");
  try {
    const served = await serveUntil(
      [
        "--data-dir", join(dir, "data"),
        "--unix-socket", join(dir, "serve.sock"),
        // Trailing root dot and mixed case: the access layer normalizes the
        // Host to "planner.example", so the derived redirect must match.
        "--public-host", "Planner.Example.",
        "--callback-socket", flagSocket,
      ],
      {
        IGPLAN_APP_ID: "123456",
        IGPLAN_APP_SECRET: "test-secret",
        // The flag wins over the environment value.
        IGPLAN_OAUTH_CALLBACK_SOCKET: join(dir, "oauth-env.sock"),
      },
      /OAuth callback socket:/u,
    );
    try {
      assert.ok(served.stdout.includes(
        `OAuth callback socket: ${flagSocket} (redirect: https://planner.example/callback)`,
      ), served.stdout);
    } finally {
      await served.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve validates IGPLAN_IG_USER_ID and passes it to the UI login only for unified_login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-ig-user-"));
  const appEnv = { IGPLAN_APP_ID: "123456", IGPLAN_APP_SECRET: "test-secret" };
  try {
    const invalid = await cli(["serve", "--data-dir", join(dir, "data-a")], {
      ...appEnv,
      IGPLAN_IG_USER_ID: "not-a-number",
    });
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /IGPLAN_IG_USER_ID must be a numeric Meta IG user id/u);
    assert.equal(invalid.stderr.includes("not-a-number"), false);

    // The same variable is the Graph target for sync: with the default
    // instagram_login it must not change the OAuth identity lookup (which
    // keeps account_type from its discovery response).
    const instagram = await serveUntil(
      ["--data-dir", join(dir, "data-b")],
      { ...appEnv, IGPLAN_IG_USER_ID: "17841405677319202" },
      /IGPLAN_IG_USER_ID is only used for the OAuth lookup with unified_login/u,
    );
    try {
      assert.match(instagram.stdout, /OAuth login: instagram_login\n/u);
      assert.equal(/explicit IG user id/u.test(instagram.stdout), false, instagram.stdout);
    } finally {
      await instagram.stop();
    }

    // Unified Login: the env value reaches the UI login settings the OAuth
    // flow is built from (not just a healthy server).
    const unified = await serveUntil(
      ["--data-dir", join(dir, "data-c")],
      { ...appEnv, IGPLAN_OAUTH_LOGIN_METHOD: "unified_login", IGPLAN_IG_USER_ID: "17841405677319202" },
      /OAuth login: unified_login \(explicit IG user id 17841405677319202\)/u,
    );
    try {
      assert.match(
        unified.stdout,
        /OAuth login: unified_login \(explicit IG user id 17841405677319202\)/u,
      );
    } finally {
      await unified.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve treats empty IGPLAN_APP_ID/SECRET as unset, but keeps the both-or-neither rule", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-oauth-env-"));
  try {
    // Both empty (the Docker env template used to spell them out): serve
    // starts with the UI login disabled instead of failing.
    const served = await startServe(["--data-dir", join(dir, "data-a")], {
      IGPLAN_APP_ID: "",
      IGPLAN_APP_SECRET: "",
    });
    try {
      assert.equal((await fetch(`${served.url}/api/health`)).status, 200);
    } finally {
      await served.stop();
    }

    // One real value and one empty is still a half configuration.
    const halfId = await cli(["serve", "--data-dir", join(dir, "data-b")], { IGPLAN_APP_ID: "123456", IGPLAN_APP_SECRET: "" });
    assert.equal(halfId.code, 2);
    assert.match(halfId.stderr, /IGPLAN_APP_ID and IGPLAN_APP_SECRET must both be set/u);

    const halfSecret = await cli(["serve", "--data-dir", join(dir, "data-c")], { IGPLAN_APP_ID: "", IGPLAN_APP_SECRET: "secret" });
    assert.equal(halfSecret.code, 2);
    assert.match(halfSecret.stderr, /must both be set/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
