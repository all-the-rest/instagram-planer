import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";

const run = promisify(execFile);

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("help prints usage and exits 0", async () => {
  const result = await cli(["help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage: igplan/);
});

test("unknown command exits with usage code 2", async () => {
  const result = await cli(["nope"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /usage:/);
});

test("check --offline returns structured json", async () => {
  const result = await cli(["check", "--offline", "--json"]);
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout) as { ok: boolean; problems: string[] };
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.problems, []);
});

test("check without --offline is a usage error", async () => {
  const result = await cli(["check"]);
  assert.equal(result.code, 2);
});
