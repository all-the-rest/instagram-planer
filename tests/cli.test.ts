import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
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

test("run-due refuses a non-numeric IGPLAN_IG_USER_ID before building Graph paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-run-due-env-"));
  try {
    const result = await cli(["run-due", "--data-dir", join(dir, "data")], {
      IGPLAN_IG_USER_ID: "../../me",
    });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /IGPLAN_IG_USER_ID must be a numeric Meta IG user id/u);
    // The raw value never appears in the message (and no token is involved).
    assert.equal(result.stderr.includes("../../me"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("an empty --data-dir is a usage error instead of the current directory", async () => {
  const equals = await cli(["classification", "show", "--data-dir="]);
  assert.equal(equals.code, 2);
  assert.match(equals.stderr, /--data-dir requires a value/u);

  const blank = await cli(["classification", "show", "--data-dir", ""]);
  assert.equal(blank.code, 2);
  assert.match(blank.stderr, /--data-dir requires a value/u);

  const valueless = await cli(["classification", "show", "--data-dir"]);
  assert.equal(valueless.code, 2);
  assert.match(valueless.stderr, /--data-dir requires a value/u);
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

async function startServe(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ url: string; stop: () => Promise<void> }> {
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

async function postUpload(url: string): Promise<Response> {
  const page = await fetch(`${url}/`);
  const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(await page.text())?.[1];
  assert.ok(csrf);
  return fetch(`${url}/api/v1/assets/upload?name=bild.jpg`, {
    method: "POST",
    headers: { cookie, origin: new URL(url).origin, "content-type": "image/jpeg", "x-csrf-token": csrf },
    body: jpegFixture(),
  });
}

test("serve enforces a configured upload size limit and rejects invalid values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-upload-cap-"));
  try {
    // The `--flag=value` form is parsed, and an empty env value counts as
    // unset instead of becoming a usage error.
    const fromFlag = await startServe(["--data-dir", join(dir, "data-a"), "--upload-max-bytes=64"], { IGPLAN_UPLOAD_MAX_BYTES: "" });
    try {
      const response = await postUpload(fromFlag.url);
      assert.equal(response.status, 400);
      assert.match(JSON.stringify(await response.json()), /size limit/u);
    } finally {
      await fromFlag.stop();
    }

    // A valid env value alone applies the same cap.
    const fromEnv = await startServe(["--data-dir", join(dir, "data-b")], { IGPLAN_UPLOAD_MAX_BYTES: "64" });
    try {
      const response = await postUpload(fromEnv.url);
      assert.equal(response.status, 400);
      assert.match(JSON.stringify(await response.json()), /size limit/u);
    } finally {
      await fromEnv.stop();
    }

    const flag = await cli(["serve", "--data-dir", join(dir, "data"), "--upload-max-bytes=8MiB"]);
    assert.equal(flag.code, 2);
    assert.match(flag.stderr, /upload-max-bytes/u);
    const missingValue = await cli(["serve", "--data-dir", join(dir, "data"), "--upload-max-bytes"]);
    assert.equal(missingValue.code, 2);
    assert.match(missingValue.stderr, /requires a value/u);
    const env = await cli(["serve", "--data-dir", join(dir, "data")], { IGPLAN_UPLOAD_MAX_BYTES: "0" });
    assert.equal(env.code, 2);
    assert.match(env.stderr, /IGPLAN_UPLOAD_MAX_BYTES/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve validates --port/IGPLAN_PORT before listening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-port-"));
  try {
    const dataDir = join(dir, "data");
    const malformedFlag = await cli(["serve", "--data-dir", dataDir, "--port", "8MiB"]);
    assert.equal(malformedFlag.code, 2);
    assert.match(malformedFlag.stderr, /TCP port/u);

    const outOfRange = await cli(["serve", "--data-dir", dataDir], { IGPLAN_PORT: "70000" });
    assert.equal(outOfRange.code, 2);
    assert.match(outOfRange.stderr, /IGPLAN_PORT/u);

    const missingValue = await cli(["serve", "--data-dir", dataDir, "--port"]);
    assert.equal(missingValue.code, 2);
    assert.match(missingValue.stderr, /requires a value/u);

    // 0 would mean an OS-assigned port the healthcheck cannot discover.
    const zeroFlag = await cli(["serve", "--data-dir", dataDir, "--port", "0"]);
    assert.equal(zeroFlag.code, 2);
    assert.match(zeroFlag.stderr, /TCP port/u);
    const zeroEnv = await cli(["serve", "--data-dir", dataDir], { IGPLAN_PORT: "0" });
    assert.equal(zeroEnv.code, 2);
    assert.match(zeroEnv.stderr, /IGPLAN_PORT/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A free loopback port from the OS (small race between close and bind is fine here). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

test("serve binds the configured port; --port wins over IGPLAN_PORT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-serve-port-bind-"));
  try {
    const envPort = await freePort();
    let flagPort = await freePort();
    while (flagPort === envPort) flagPort = await freePort();

    const fromEnv = await startServe(["--data-dir", join(dir, "data-a")], { IGPLAN_PORT: String(envPort) });
    try {
      assert.equal(new URL(fromEnv.url).port, String(envPort));
    } finally {
      await fromEnv.stop();
    }

    const fromFlag = await startServe(
      ["--data-dir", join(dir, "data-b"), "--port", String(flagPort)],
      { IGPLAN_PORT: String(envPort) },
    );
    try {
      assert.equal(new URL(fromFlag.url).port, String(flagPort));
    } finally {
      await fromFlag.stop();
    }

    // An empty environment value counts as unset: the OS assigns the port.
    const unset = await startServe(["--data-dir", join(dir, "data-c")], { IGPLAN_PORT: "" });
    try {
      assert.ok(Number(new URL(unset.url).port) > 0);
    } finally {
      await unset.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ingest repair-uploads fixes legacy upload hashes from the archived derivative", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-repair-uploads-"));
  try {
    const dataDir = join(dir, "data");
    const config = resolveConfig({ dataDir, create: true });
    const db = openDatabase(config.databasePath);
    const assetId = "as_legacy";
    const derivative = jpegFixture();
    const derivativeHash = createHash("sha256").update(derivative).digest("hex");
    const legacyHash = createHash("sha256").update(jpegFixture({ width: 111 })).digest("hex");
    try {
      const repo = new Repository(db);
      const volumeId = repo.ensureVolume({ label: "Upload", identity: `upload:${dataDir}`, kind: "other" });
      mkdirSync(join(config.mediaDir, assetId), { recursive: true });
      writeFileSync(join(config.mediaDir, assetId, "archived.jpg"), derivative);
      repo.registerAsset({
        id: assetId,
        sourceVolumeId: volumeId,
        relativePath: null,
        originalName: "alt.jpg",
        contentHash: legacyHash,
        classification: "green",
        classificationReason: "no_labels",
        classificationVersion: "v1",
      });
    } finally {
      db.close();
    }

    // Before the repair the legacy hash looks like a changed derivative.
    const before = await cli(["ingest", "revalidate", "--asset", assetId, "--volume-root", dataDir, "--data-dir", dataDir, "--json"]);
    assert.equal(before.code, 0);
    assert.equal((JSON.parse(before.stdout) as { status: string }).status, "held");
    assert.equal((JSON.parse(before.stdout) as { reasonCode: string }).reasonCode, "derivative_changed");

    const dry = await cli(["ingest", "repair-uploads", "--data-dir", dataDir, "--dry-run", "--json"]);
    assert.equal(dry.code, 0);
    assert.deepEqual(JSON.parse(dry.stdout), { dryRun: true, checked: 1, repaired: 1, unchanged: 0, skipped: 0 });
    const afterDry = openDatabase(config.databasePath);
    try {
      assert.equal(new Repository(afterDry).getAsset(assetId).contentHash, legacyHash, "dry-run writes nothing");
    } finally {
      afterDry.close();
    }

    const real = await cli(["ingest", "repair-uploads", "--data-dir", dataDir, "--json"]);
    assert.equal(real.code, 0);
    assert.deepEqual(JSON.parse(real.stdout), { dryRun: false, checked: 1, repaired: 1, unchanged: 0, skipped: 0 });
    assert.equal(/\.jpg|as_legacy/u.test(real.stdout), false, "output carries no names or ids");

    // The pre-repair revalidation held the asset, so the repaired hash is now
    // re-evaluated by the plugin: with the unlabeled hold off that is green.
    const holdOff = await cli(["classification", "hold-unlabeled", "off", "--data-dir", dataDir]);
    assert.equal(holdOff.code, 0);
    const after = await cli(["ingest", "revalidate", "--asset", assetId, "--volume-root", dataDir, "--data-dir", dataDir, "--json"]);
    assert.equal(after.code, 0);
    const outcome = JSON.parse(after.stdout) as { status: string; classification: string; reasonCode: string };
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "green");
    const finalDb = openDatabase(config.databasePath);
    try {
      assert.equal(new Repository(finalDb).getAsset(assetId).contentHash, derivativeHash);
    } finally {
      finalDb.close();
    }
  } finally {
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

test("agent token CLI: create prints once, list hides secrets, rotate and revoke take effect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-agent-cli-"));
  try {
    const dataDir = join(dir, "data");
    const created = await cli([
      "agent", "token", "create", "--name", "opencode",
      "--capability", "draft:read", "--capability", "comment:write",
      "--expires-in-days", "30", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(created.code, 0, created.stderr);
    const issued = JSON.parse(created.stdout) as {
      id: string; name: string; capabilities: string[]; expiresAt: string | null; token: string;
    };
    assert.match(issued.token, /^agtok_[A-Za-z0-9_-]{43}$/u);
    assert.match(issued.id, /^agt_[0-9a-f]{16}$/u);
    assert.equal(issued.name, "opencode");
    assert.deepEqual(issued.capabilities, ["draft:read", "comment:write"]);
    assert.ok(issued.expiresAt);

    const listed = JSON.parse((await cli(["agent", "token", "list", "--data-dir", dataDir, "--json"])).stdout) as {
      tokens: Record<string, unknown>[];
    };
    const row = listed.tokens.find((entry) => entry["id"] === issued.id);
    assert.ok(row);
    assert.equal("token" in row, false);
    assert.equal("token_hash" in row, false);
    assert.equal(JSON.stringify(listed).includes(issued.token), false);

    // Repeated --capability flags are all kept; a comma list works too.
    const comma = await cli([
      "agent", "token", "create", "--name", "comma", "--capability", "draft:read,suggest:write",
      "--data-dir", dataDir, "--json",
    ]);
    assert.deepEqual((JSON.parse(comma.stdout) as { capabilities: string[] }).capabilities, ["draft:read", "suggest:write"]);

    const rotated = JSON.parse((await cli(["agent", "token", "rotate", issued.id, "--data-dir", dataDir, "--json"])).stdout) as {
      id: string; token: string;
    };
    assert.equal(rotated.id, issued.id);
    assert.notEqual(rotated.token, issued.token);
    assert.match(rotated.token, /^agtok_/u);

    const revoked = await cli(["agent", "token", "revoke", issued.id, "--data-dir", dataDir, "--json"]);
    assert.equal(revoked.code, 0, revoked.stderr);
    const after = JSON.parse((await cli(["agent", "token", "list", "--data-dir", dataDir, "--json"])).stdout) as {
      tokens: { id: string; revokedAt: string | null }[];
    };
    assert.notEqual(after.tokens.find((entry) => entry.id === issued.id)?.revokedAt, null);
    assert.equal((await cli(["agent", "token", "rotate", issued.id, "--data-dir", dataDir])).code, 5);

    // `serve` resolves the stored token on both the Agent API and MCP.
    const served = await startServe(["--data-dir", dataDir]);
    try {
      const api = await fetch(`${served.url}/api/v1/drafts`, {
        headers: { authorization: `Bearer ${rotated.token}` },
      });
      // The token was revoked, so both surfaces answer 401.
      assert.equal(api.status, 401);
      const fresh = JSON.parse((await cli([
        "agent", "token", "create", "--name", "serve", "--capability", "draft:read",
        "--data-dir", dataDir, "--json",
      ])).stdout) as { token: string };
      const allowed = await fetch(`${served.url}/api/v1/drafts`, {
        headers: { authorization: `Bearer ${fresh.token}` },
      });
      assert.equal(allowed.status, 200);
      const mcp = await fetch(`${served.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fresh.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcp.status, 200);
      const mcpResult = JSON.parse(await mcp.text()) as { result: { tools: { name: string }[] } };
      assert.deepEqual(mcpResult.result.tools.map((tool) => tool.name).sort(), [
        "draft_changes", "draft_comments", "draft_get", "draft_list", "suggestion_list",
      ]);
    } finally {
      await served.stop();
    }

    const badCapability = await cli([
      "agent", "token", "create", "--name", "x", "--capability", "root:all", "--data-dir", dataDir,
    ]);
    assert.equal(badCapability.code, 2);
    const badExpiry = await cli([
      "agent", "token", "create", "--name", "x", "--capability", "draft:read", "--expires-in-days", "0",
      "--data-dir", dataDir,
    ]);
    assert.equal(badExpiry.code, 2);
    assert.equal((await cli(["agent", "token", "rotate", "agt_missing", "--data-dir", dataDir])).code, 4);
    assert.equal((await cli(["agent"])).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
