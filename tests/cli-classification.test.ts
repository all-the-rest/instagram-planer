import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import { resolveConfig } from "../src/core/config.ts";
import { ingestFile } from "../src/ingest/ingest.ts";
import {
  DEFAULT_CLASSIFICATION,
  loadClassification,
  loadHoldUnlabeled,
  saveClassification,
} from "../src/policy/classification.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { grantRights } from "./harness/fixtures.ts";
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

async function startServe(args: string[]): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  try {
    const url = await new Promise<string>((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not print its URL: ${stderr}`)), 30_000);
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
    return {
      url,
      stop: async () => {
        child.kill("SIGTERM");
        await new Promise<void>((resolveExit) => {
          if (child.exitCode !== null) return resolveExit();
          const timer = setTimeout(resolveExit, 15_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      },
    };
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

async function postUpload(url: string, name: string): Promise<Response> {
  const page = await fetch(`${url}/`);
  const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(await page.text())?.[1];
  assert.ok(csrf);
  return fetch(`${url}/api/v1/assets/upload?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { cookie, origin: new URL(url).origin, "content-type": "image/jpeg", "x-csrf-token": csrf },
    body: jpegFixture(),
  });
}

test("classification show --json round-trips through set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-cli-doc-"));
  try {
    const dataDir = join(dir, "data");
    assert.equal((await cli(["classification", "hold-unlabeled", "off", "--data-dir", dataDir])).code, 0);
    const shown = await cli(["classification", "show", "--json", "--data-dir", dataDir]);
    assert.equal(shown.code, 0, shown.stderr);
    const document = JSON.parse(shown.stdout) as { holdUnlabeled: boolean; version: string; policyVersion: string };
    assert.equal(document.holdUnlabeled, false);
    assert.match(document.policyVersion, /^\d+:[0-9a-f]{16}@open$/u);
    assert.ok(document.policyVersion.includes(document.version));

    // Turning the hold on, then restoring the previously shown document: the
    // display fields are accepted and the hold comes back with the config.
    assert.equal((await cli(["classification", "hold-unlabeled", "on", "--data-dir", dataDir])).code, 0);
    const file = join(dir, "shown.json");
    writeFileSync(file, shown.stdout);
    const set = await cli(["classification", "set", "--file", file, "--data-dir", dataDir, "--json"]);
    assert.equal(set.code, 0, set.stderr);
    const after = JSON.parse((await cli(["classification", "show", "--json", "--data-dir", dataDir])).stdout) as typeof document;
    assert.equal(after.holdUnlabeled, false);
    assert.equal(after.version, document.version);
    assert.equal(after.policyVersion, document.policyVersion);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classification set refuses an edited document with a stale version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-cli-doc-bad-"));
  try {
    const dataDir = join(dir, "data");
    const shown = JSON.parse((await cli(["classification", "show", "--json", "--data-dir", dataDir])).stdout) as Record<string, unknown>;
    const file = join(dir, "edited.json");
    writeFileSync(file, JSON.stringify({ ...shown, version: "0".repeat(16) }));
    const result = await cli(["classification", "set", "--file", file, "--data-dir", dataDir]);
    assert.equal(result.code, 3);
    assert.match(result.stderr, /version does not match/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classification rejects an invalid hold value and an invalid JSON file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-cli-bad-"));
  try {
    const dataDir = join(dir, "data");
    const hold = await cli(["classification", "hold-unlabeled", "maybe", "--data-dir", dataDir]);
    assert.equal(hold.code, 2);
    assert.match(hold.stderr, /requires on or off/u);

    const file = join(dir, "broken.json");
    writeFileSync(file, "{not json");
    const set = await cli(["classification", "set", "--file", file, "--data-dir", dataDir]);
    assert.equal(set.code, 3);
    assert.match(set.stderr, /must be valid JSON/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI ingest holds an unmarked image by default and accepts it with the hold off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-cli-hold-"));
  try {
    const source = join(dir, "source");
    mkdirSync(source);
    writeFileSync(join(source, "neutral.jpg"), jpegFixture());
    const dataDir = join(dir, "data");
    const args = ["ingest", "--path", source, "--volume-root", source, "--volume-label", "Intern", "--data-dir", dataDir, "--json"];

    const held = JSON.parse((await cli(args)).stdout) as { counts: Record<string, number> };
    assert.equal(held.counts["held:unknown:unlabeled_held"], 1);

    assert.equal((await cli(["classification", "hold-unlabeled", "off", "--data-dir", dataDir])).code, 0);
    const accepted = JSON.parse((await cli(args)).stdout) as { counts: Record<string, number> };
    assert.equal(accepted.counts["accepted:green:no_labels"], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve applies classification changes without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-reload-"));
  const served = await startServe(["--data-dir", join(dir, "data")]);
  try {
    // The hold was loaded at serve start (on); turning it off applies to the
    // next upload only because the plugin re-reads the settings.
    assert.equal((await cli(["classification", "hold-unlabeled", "off", "--data-dir", join(dir, "data")])).code, 0);
    const neutral = await postUpload(served.url, "neutral.jpg");
    assert.equal(neutral.status, 201, await neutral.text());

    const file = join(dir, "forbid.json");
    writeFileSync(file, JSON.stringify({
      ...DEFAULT_CLASSIFICATION,
      forbidden: { ...DEFAULT_CLASSIFICATION.forbidden, filename: ["Sperre"] },
    }));
    const set = await cli(["classification", "set", "--file", file, "--data-dir", join(dir, "data")]);
    assert.equal(set.code, 0, set.stderr);
    const blocked = await postUpload(served.url, "motiv-Sperre.jpg");
    assert.equal(blocked.status, 403, await blocked.text());
  } finally {
    await served.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the removed export-profile spellings are usage errors", async () => {
  const flag = await cli(["classification", "show", "--profile", "export-profile.json"]);
  assert.equal(flag.code, 2);
  assert.match(flag.stderr, /--profile was removed/u);
  assert.match(flag.stderr, /classification show\|set/u);

  const long = await cli(["classification", "show", "--export-profile", "export-profile.json"]);
  assert.equal(long.code, 2);
  assert.match(long.stderr, /--export-profile was removed/u);
  assert.match(long.stderr, /classification show\|set/u);

  const env = await cli(["classification", "show"], { IGPLAN_EXPORT_PROFILE: "export-profile.json" });
  assert.equal(env.code, 2);
  assert.match(env.stderr, /IGPLAN_EXPORT_PROFILE was removed/u);

  // help still works with a stale environment value (nothing is executed).
  const help = await cli(["help"], { IGPLAN_EXPORT_PROFILE: "export-profile.json" });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: igplan/u);
});

test("run-due re-evaluates a stale asset against the stored SQLite classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-run-due-policy-"));
  try {
    const source = join(dir, "source");
    mkdirSync(source);
    const sourceFile = join(source, "motiv-Sperre.jpg");
    writeFileSync(sourceFile, jpegFixture({ label: "Yellow" }));
    const dataDir = join(dir, "data");
    const config = resolveConfig({ dataDir, create: true });
    let jobId = "";
    let assetId = "";
    const db = openDatabase(config.databasePath);
    try {
      const repo = new Repository(db);
      repo.db
        .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
        .run();
      const ingested = ingestFile(
        { repo, plugin: new ReferenceProtectPlugin(loadClassification(repo), loadHoldUnlabeled(repo)), mediaDir: config.mediaDir },
        { sourcePath: sourceFile, volumeRoot: source, volumeLabel: "Intern" },
      );
      assert.equal(ingested.status, "accepted");
      assert.equal(ingested.classification, "yellow");
      assetId = ingested.assetId as string;
      const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Ein Abend.", accountId: "acc" });
      repo.addDraftImage(draft.id, assetId, { altText: "Alt" });
      grantRights(repo, [assetId]);
      const created = createApproval(repo, config, draft.id, { accountId: "acc", yellowNoNamesConfirmed: true });
      jobId = created.jobId;

      // The policy tightens after approval: the source name is now forbidden.
      saveClassification(repo, {
        ...DEFAULT_CLASSIFICATION,
        forbidden: { ...DEFAULT_CLASSIFICATION.forbidden, filename: ["Sperre"] },
      });
    } finally {
      db.close();
    }

    const runDue = await cli(
      ["run-due", "--data-dir", dataDir, "--volume-root", source, "--yes", "--json"],
      { IGPLAN_META_ACCESS_TOKEN: "not-a-real-token", IGPLAN_IG_USER_ID: "123" },
    );
    assert.equal(runDue.code, 0, runDue.stderr);
    const result = JSON.parse(runDue.stdout) as { skipped: { jobId: string; reason: string }[] };
    assert.ok(
      result.skipped.some((entry) => entry.jobId === jobId && entry.reason === "source revalidation blocked"),
      runDue.stdout,
    );

    // No graph call happened: the revalidation turned the asset red first,
    // so the job has no post id and no success evidence.
    const after = openDatabase(config.databasePath);
    try {
      const repo = new Repository(after);
      const job = repo.getJob(jobId);
      assert.equal(job.state, "failed");
      assert.match(job.error ?? "", /source revalidation blocked/u);
      assert.equal(job.mediaId, null);
      assert.equal(repo.getAsset(assetId).classification, "red");
    } finally {
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
