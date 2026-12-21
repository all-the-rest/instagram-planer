/** #82: the scheduler env file is read and checked by the app, not sourced by a shell. */

import { strict as assert } from "node:assert";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  ENV_FILE_FORMAT_MESSAGE,
  ENV_FILE_PERMISSIONS_MESSAGE,
  ENV_FILE_UNAVAILABLE_MESSAGE,
  loadEnvFile,
  parseEnvFile,
} from "../src/core/env-file.ts";
import { AppError } from "../src/core/errors.ts";

const run = promisify(execFile);

interface Fixture {
  root: string;
  file: string;
}

function fixture(content: string, mode = 0o600): Fixture {
  const root = mkdtempSync(join(tmpdir(), "igplan-env-file-"));
  const file = join(root, "scheduler.env");
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return { root, file };
}

function cleanup(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

function isFailure(message: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof AppError && error.message === message;
}

test("values are literal: no $ expansion, backticks, quotes or inline comments", () => {
  const parsed = parseEnvFile([
    "# a comment",
    "",
    "IGPLAN_ACCOUNT_ID=main",
    "IGPLAN_META_ACCESS_TOKEN=$HOME`id`\"quoted\"#not-a-comment",
    "IGPLAN_TOKEN_KEY_FILE=/srv/keys/token.key",
    "IGPLAN_ACCOUNT_ID=last-wins",
    "",
  ].join("\n"));
  assert.deepEqual(parsed, [
    ["IGPLAN_ACCOUNT_ID", "main"],
    ["IGPLAN_META_ACCESS_TOKEN", "$HOME`id`\"quoted\"#not-a-comment"],
    ["IGPLAN_TOKEN_KEY_FILE", "/srv/keys/token.key"],
    ["IGPLAN_ACCOUNT_ID", "last-wins"],
  ]);
  const target: NodeJS.ProcessEnv = {};
  const f = fixture("IGPLAN_ACCOUNT_ID=from-file\r\nIGPLAN_IG_USER_ID=123\r\n");
  try {
    loadEnvFile(f.file, target);
    assert.deepEqual(target, { IGPLAN_ACCOUNT_ID: "from-file", IGPLAN_IG_USER_ID: "123" });
  } finally {
    cleanup(f);
  }
});

test("an owner-only key mode (0400) is accepted, a group/world mode is refused", () => {
  const target: NodeJS.ProcessEnv = {};
  const strict = fixture("IGPLAN_ACCOUNT_ID=main\n", 0o400);
  try {
    loadEnvFile(strict.file, target);
    assert.equal(target["IGPLAN_ACCOUNT_ID"], "main");
    chmodSync(strict.file, 0o644);
    assert.throws(() => loadEnvFile(strict.file, {}), isFailure(ENV_FILE_PERMISSIONS_MESSAGE));
    chmodSync(strict.file, 0o640);
    assert.throws(() => loadEnvFile(strict.file, {}), isFailure(ENV_FILE_PERMISSIONS_MESSAGE));
  } finally {
    cleanup(strict);
  }
});

test("a foreign owner, a directory or a missing file is refused with constant errors", () => {
  const f = fixture("IGPLAN_ACCOUNT_ID=main\n");
  const original = process.getuid;
  try {
    if (process.platform !== "win32" && original !== undefined) {
      process.getuid = () => original() + 4242;
      assert.throws(() => loadEnvFile(f.file, {}), isFailure(ENV_FILE_PERMISSIONS_MESSAGE));
      process.getuid = original;
    }
    assert.throws(() => loadEnvFile(f.root, {}), isFailure(ENV_FILE_UNAVAILABLE_MESSAGE));
    assert.throws(
      () => loadEnvFile(join(f.root, "does-not-exist.env"), {}),
      isFailure(ENV_FILE_UNAVAILABLE_MESSAGE),
    );
  } finally {
    if (original === undefined) delete process.getuid;
    else process.getuid = original;
    cleanup(f);
  }
});

test("malformed lines fail with a line number and never echo the value", () => {
  for (const content of ["IGPLAN_ACCOUNT_ID\n", "=value\n", "not a key=secret-value\n", "  IGPLAN_A=b\n"]) {
    assert.throws(
      () => parseEnvFile(content),
      (error: unknown) =>
        error instanceof AppError &&
        error.message.startsWith(ENV_FILE_FORMAT_MESSAGE) &&
        !error.message.includes("secret-value"),
      content,
    );
  }
});

test("shell-style quoted values are refused with a line number and never loaded", () => {
  const target: NodeJS.ProcessEnv = {};
  for (const content of ['IGPLAN_A="secret-token"\n', "IGPLAN_A='secret-token'\n", 'IGPLAN_A=prefix"\n']) {
    assert.throws(
      () => parseEnvFile(content),
      (error: unknown) =>
        error instanceof AppError &&
        error.message.includes("line 1") &&
        error.message.includes("remove the quotes") &&
        !error.message.includes("secret-token"),
      content,
    );
  }
  // The parser throws before the assignment loop: nothing half-loaded.
  const f = fixture('IGPLAN_A="secret-token"\n');
  try {
    assert.throws(() => loadEnvFile(f.file, target), AppError);
    assert.deepEqual(target, {});
  } finally {
    cleanup(f);
  }
});

test("a FIFO env file fails immediately instead of blocking the open", { skip: process.platform === "win32" }, () => {
  const f = fixture("IGPLAN_ACCOUNT_ID=main\n");
  try {
    rmSync(f.file);
    execFileSync("mkfifo", [f.file]);
    const cli = join(import.meta.dirname, "..", "src", "cli.ts");
    // The child carries the timeout: a blocking open would freeze the runner.
    const result = spawnSync(process.execPath, [cli, "version", "--scheduler-env-file", f.file], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.error, undefined, "the FIFO open must not block");
    assert.equal(result.status, 8, result.stderr);
    assert.match(result.stderr, /scheduler env file is missing, unreadable or not a regular file/u);
  } finally {
    cleanup(f);
  }
});

test("both Node env-file options are refused in every spelling and position", async () => {
  const f = fixture("IGPLAN_ACCOUNT_ID=main\n");
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const runCli = async (args: string[]): Promise<{ code: number; stderr: string }> => {
    try {
      await run(process.execPath, args);
      return { code: 0, stderr: "" };
    } catch (error) {
      const e = error as { code?: number; stderr?: string };
      return { code: e.code ?? 1, stderr: e.stderr ?? "" };
    }
  };
  // Both options Node knows (`node --help`), space and `=`, before and after
  // the script name. Node applies the file before the script in every case.
  const forms = [
    [cli, "version", "--env-file", f.file],
    [cli, "version", `--env-file=${f.file}`],
    [cli, "version", "--env-file-if-exists", f.file],
    [cli, "version", `--env-file-if-exists=${f.file}`],
    ["--env-file", f.file, cli, "version"],
    [`--env-file=${f.file}`, cli, "version"],
    ["--env-file-if-exists", f.file, cli, "version"],
    [`--env-file-if-exists=${f.file}`, cli, "version"],
  ];
  try {
    for (const args of forms) {
      const result = await runCli(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, /--scheduler-env-file/u);
    }
  } finally {
    cleanup(f);
  }
});

test("the CLI applies --scheduler-env-file before the command and enforces the mode", async () => {
  const valid = fixture("IGPLAN_IG_USER_ID=not-a-number\n");
  try {
    // Proves the value reached the command: run-due validates IGPLAN_IG_USER_ID.
    const applied = await run(process.execPath, [
      "src/cli.ts", "run-due", "--once",
      "--scheduler-env-file", valid.file,
      "--data-dir", join(valid.root, "data"),
    ], { env: { ...process.env, IGPLAN_IG_USER_ID: "" } }).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code?: number; stderr?: string }) => ({ code: error.code ?? 1, stderr: error.stderr ?? "" }),
    );
    assert.equal(applied.code, 2);
    assert.match(applied.stderr, /IGPLAN_IG_USER_ID must be a numeric Meta IG user id/u);
    assert.equal(applied.stderr.includes("not-a-number"), false);

    chmodSync(valid.file, 0o644);
    const refused = await run(process.execPath, [
      "src/cli.ts", "run-due", "--once",
      "--scheduler-env-file", valid.file,
      "--data-dir", join(valid.root, "data"),
    ], { env: { ...process.env, IGPLAN_IG_USER_ID: "" } }).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code?: number; stderr?: string }) => ({ code: error.code ?? 1, stderr: error.stderr ?? "" }),
    );
    assert.equal(refused.code, 8);
    assert.match(refused.stderr, /scheduler env file must be owned by the current user/u);
  } finally {
    cleanup(valid);
  }
});
