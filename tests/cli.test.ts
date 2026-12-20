import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { jpegFixture } from "./helpers/jpeg.ts";

const run = promisify(execFile);

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env: { ...process.env, ...env } });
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

test("tunnel requires the remove-profile subcommand without touching the profile", async () => {
  const result = await cli(["tunnel"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /tunnel requires the remove-profile subcommand/);
});

test("check --offline returns structured json", async () => {
  const result = await cli(["check", "--offline", "--json"]);
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout) as { ok: boolean; checked: number; problems: string[] };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checked, 0);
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
    const dataDir = join(dir, "data");

    const ingest = await cli([
      "ingest", "--path", source, "--volume-root", source, "--volume-label", "Intern",
      "--data-dir", dataDir, "--json",
    ]);
    assert.equal(ingest.code, 0);
    const summary = JSON.parse(ingest.stdout) as { counts: Record<string, number> };
    assert.equal(summary.counts["accepted:yellow:metadata_anonymous"], 1);
    assert.equal(summary.counts["blocked:red:filename_forbidden"], 1);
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

test("classification show/set/hold-unlabeled/reset round-trips through the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-classification-"));
  try {
    const dataDir = join(dir, "data");
    const shown = await cli(["classification", "show", "--data-dir", dataDir, "--json"]);
    assert.equal(shown.code, 0);
    const defaults = JSON.parse(shown.stdout) as {
      forbidden: { filename: string[] };
      holdUnlabeled: boolean;
      version: string;
    };
    assert.deepEqual(defaults.forbidden.filename, ["Rot", "Red"]);
    assert.equal(defaults.holdUnlabeled, true);

    const file = join(dir, "classification.json");
    writeFileSync(file, JSON.stringify({
      forbidden: { filename: ["-Rot"], lightroomLabel: ["Red"] },
      anonymous: { filename: ["-Gelb"], lightroomLabel: ["Yellow"] },
    }));
    const set = await cli(["classification", "set", "--file", file, "--data-dir", dataDir, "--json"]);
    assert.equal(set.code, 0, set.stderr);
    assert.equal((await cli(["classification", "hold-unlabeled", "off", "--data-dir", dataDir])).code, 0);

    const changed = JSON.parse((await cli(["classification", "show", "--data-dir", dataDir, "--json"])).stdout) as {
      anonymous: { filename: string[] };
      holdUnlabeled: boolean;
      version: string;
    };
    assert.deepEqual(changed.anonymous.filename, ["-Gelb"]);
    assert.equal(changed.holdUnlabeled, false);
    assert.notEqual(changed.version, defaults.version);

    assert.equal((await cli(["classification", "reset", "--data-dir", dataDir])).code, 0);
    const after = JSON.parse((await cli(["classification", "show", "--data-dir", dataDir, "--json"])).stdout) as {
      holdUnlabeled: boolean;
      version: string;
    };
    assert.equal(after.holdUnlabeled, true);
    assert.equal(after.version, defaults.version);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classification set rejects an invalid file without echoing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-classification-bad-"));
  try {
    const file = join(dir, "bad.json");
    writeFileSync(file, JSON.stringify({ forbidden: { filename: ["Rot"] } }));
    const result = await cli(["classification", "set", "--file", file, "--data-dir", join(dir, "data")]);
    assert.equal(result.code, 3);
    assert.match(result.stderr, /classification config must be/);
    assert.equal(result.stderr.includes("Rot"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve activates the operator agent token from the environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-env-"));
  const child = spawn(process.execPath, ["src/cli.ts", "serve", "--data-dir", join(dir, "data")], {
    env: { ...process.env, IGPLAN_AGENT_TOKEN: "cli-agent-token" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("serve did not print its URL")), 10_000);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = /Local review: (http:\/\/\S+)/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolve(match[1] as string);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early (${code})`));
      });
    });
    const authorized = await fetch(`${url}/api/v1/drafts`, {
      headers: { authorization: "Bearer cli-agent-token" },
    });
    assert.equal(authorized.status, 200);
    const anonymous = await fetch(`${url}/api/v1/drafts`);
    assert.equal(anonymous.status, 401);
    const humanOnly = await fetch(`${url}/api/v1/drafts/dr_missing`, {
      method: "PATCH",
      headers: { authorization: "Bearer cli-agent-token", "content-type": "application/json", "if-match": '"1"' },
      body: JSON.stringify({ caption: "hijack" }),
    });
    assert.equal(humanOnly.status, 403);
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve rejects malformed IGPLAN_AGENT_TOKENS at startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-bad-env-"));
  try {
    let code = 0;
    let stderr = "";
    try {
      await run(process.execPath, ["src/cli.ts", "serve", "--data-dir", join(dir, "data")], {
        env: { ...process.env, IGPLAN_AGENT_TOKENS: "{" },
      });
    } catch (error) {
      const e = error as { code?: number; stderr?: string };
      code = e.code ?? 1;
      stderr = e.stderr ?? "";
    }
    assert.equal(code, 2);
    assert.match(stderr, /IGPLAN_AGENT_TOKENS/);
    assert.equal(stderr.includes("{"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
