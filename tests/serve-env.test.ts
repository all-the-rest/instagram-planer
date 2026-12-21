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
    const { stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env: { ...process.env, ...env } });
    return { code: 0, stderr };
  } catch (error) {
    const e = error as { code?: number; stderr?: string };
    return { code: e.code ?? 1, stderr: e.stderr ?? "" };
  }
}

async function startServe(args: string[], env: Record<string, string>): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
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
  return { url, stop };
}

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
