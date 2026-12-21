/**
 * Operator env file for the scheduler (#82).
 *
 * The file is read by the app itself instead of being sourced by a shell, so
 * one file means the same thing under systemd, cron and launchd: one
 * `KEY=value` per line, values taken literally (no `$` expansion, no
 * backticks, no quote stripping, no inline comments), `#` only starts a whole
 * line comment. The example in `ops/systemd/scheduler.env.example` documents
 * exactly this format.
 *
 * The file is opened once (with `O_NONBLOCK`, so a FIFO cannot block before
 * the type check) and checked via `fstat` on that descriptor: it must be a
 * regular file, owned by the current user and give no access to group or
 * others (0600 or stricter, e.g. 0400). A too-open file with a Meta token is
 * refused with a constant error, never silently trusted or chmodded.
 * Symlinks are followed, but the opened target is what gets checked.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { AppError, ERROR_CODES } from "./errors.ts";

export const ENV_FILE_UNAVAILABLE_MESSAGE =
  "scheduler env file is missing, unreadable or not a regular file";
export const ENV_FILE_PERMISSIONS_MESSAGE =
  "scheduler env file must be owned by the current user and readable only by the owner (mode 0600 or stricter)";
export const ENV_FILE_FORMAT_MESSAGE =
  "scheduler env file must contain one KEY=value per line (no shell syntax)";

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function unavailable(): AppError {
  return new AppError(ERROR_CODES.unavailable, ENV_FILE_UNAVAILABLE_MESSAGE);
}

function permissions(): AppError {
  return new AppError(ERROR_CODES.unavailable, ENV_FILE_PERMISSIONS_MESSAGE);
}

/**
 * Strict parser: literal values, no shell interpretation. Line numbers are
 * reported, values never are (a malformed line may contain a secret).
 */
export function parseEnvFile(content: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  const lines = content.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    const key = equals === -1 ? "" : line.slice(0, equals);
    if (!KEY_PATTERN.test(key)) {
      throw new AppError(ERROR_CODES.usage, `${ENV_FILE_FORMAT_MESSAGE} (line ${index + 1})`);
    }
    const value = line.slice(equals + 1);
    // A shell/systemd-style quoted value would otherwise be loaded literally
    // (quotes included) and silently break a token or path. Fail fast instead;
    // the message carries the line number, never the value.
    if (/^["']|["']$/u.test(value)) {
      throw new AppError(
        ERROR_CODES.usage,
        `${ENV_FILE_FORMAT_MESSAGE} (line ${index + 1}: remove the quotes around the value)`,
      );
    }
    entries.push([key, value]);
  }
  return entries;
}

/**
 * Validate and apply the file to `target` (default: the process environment).
 * Values from the file win over inherited ones, like systemd's
 * `EnvironmentFile=`; the file is the explicit configuration of this command.
 */
export function loadEnvFile(path: string, target: NodeJS.ProcessEnv = process.env): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw unavailable();
  }
  let content: string;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw unavailable();
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && info.uid !== uid) throw permissions();
      if ((info.mode & 0o077) !== 0) throw permissions();
    }
    content = readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the constant error surface; never leak an OS detail.
      }
    }
  }
  for (const [key, value] of parseEnvFile(content)) target[key] = value;
}
