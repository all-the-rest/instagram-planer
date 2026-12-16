import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { jpegFixture, testProfile } from "./helpers/jpeg.ts";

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

test("ingest summary is anonymous; private list shows the original name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-cli-"));
  try {
    const source = join(dir, "source");
    mkdirSync(source);
    writeFileSync(join(source, "neutral.jpg"), jpegFixture({ label: "Gelb" }));
    writeFileSync(join(source, "motiv-Rot.jpg"), jpegFixture());
    const profilePath = join(dir, "profile.json");
    writeFileSync(profilePath, JSON.stringify(testProfile));
    const dataDir = join(dir, "data");

    const ingest = await cli([
      "ingest", "--path", source, "--volume-root", source, "--volume-label", "Intern",
      "--profile", profilePath, "--data-dir", dataDir, "--json",
    ]);
    assert.equal(ingest.code, 0);
    const summary = JSON.parse(ingest.stdout) as { counts: Record<string, number> };
    assert.equal(summary.counts["accepted:yellow:metadata_yellow"], 1);
    assert.equal(summary.counts["blocked:red:filename_red"], 1);
    assert.equal(ingest.stdout.includes("neutral.jpg"), false);
    assert.equal(ingest.stdout.includes("motiv-Rot.jpg"), false);

    const privateList = await cli(["private", "list", "--data-dir", dataDir]);
    assert.equal(privateList.code, 0);
    assert.match(privateList.stdout, /neutral\.jpg/);
    assert.equal(privateList.stdout.includes("motiv-Rot.jpg"), false);

    const diagnosis = await cli(["private", "diagnose", "--data-dir", dataDir, "--json"]);
    const rows = JSON.parse(diagnosis.stdout) as { classification: string; count: number }[];
    assert.equal(rows[0]?.classification, "yellow");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
