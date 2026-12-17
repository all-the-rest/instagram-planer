/**
 * Ratchet counter: first-party code files over 600 lines (ceiling).
 *
 * Walks first-party code only — `src/**`, `tests/**` and `scripts/**` with
 * extensions `.ts` and `.mjs` — and counts files whose line count is greater
 * than 600. Declaration files (`.d.ts`), `node_modules` and generated or
 * untracked directories (`.git`, `.data`, `dist`, `coverage`,
 * `playwright-report`, `test-results`) are skipped. Skipped directory names
 * match as a path segment at any depth.
 *
 * Line counting follows `wc -l`: a trailing newline does not add a line.
 *
 * Default mode prints only the integer. `--list` prints one
 * `<lines>\t<path>` line per over-limit file for humans. `--root <dir>` points
 * the walk at another tree; tests use it with a temporary fixture.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SKIP = new Set([
  "node_modules",
  ".git",
  ".data",
  "dist",
  "coverage",
  "playwright-report",
  "test-results",
]);
const SCOPES = ["src", "tests", "scripts"];
const CODE_FILE = /\.(?:ts|mjs)$/;
const DECLARATION_FILE = /\.d\.ts$/;

export const LIMIT = 600;

export function lineCount(text) {
  if (text.length === 0) return 0;
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function skipped(rel) {
  return rel.split("/").some((segment) => SKIP.has(segment));
}

function walk(dir, relDir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (skipped(rel)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path, rel, out);
      continue;
    }
    if (!CODE_FILE.test(entry.name) || DECLARATION_FILE.test(entry.name)) continue;
    out.push(path);
  }
}

/** First-party code files under `root`, as absolute paths, sorted. */
export function codeFiles(root) {
  const files = [];
  for (const top of SCOPES) {
    const start = join(root, top);
    if (existsSync(start)) walk(start, top, files);
  }
  return files.sort();
}

/** Files over the 600-line ceiling, sorted by path. */
export function longFiles(root) {
  return codeFiles(root)
    .map((path) => ({
      file: relative(root, path).split("\\").join("/"),
      lines: lineCount(readFileSync(path, "utf8")),
    }))
    .filter((entry) => entry.lines > LIMIT);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function options(argv) {
  let root = ROOT;
  let list = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--list") list = true;
    else if (argument === "--root") {
      const value = argv[index + 1];
      if (!value) fail("--root needs a directory");
      root = resolve(value);
      index += 1;
    } else if (argument.startsWith("--root=")) {
      root = resolve(argument.slice("--root=".length));
    } else fail(`unknown argument: ${argument}`);
  }
  return { root, list };
}

function main() {
  const { root, list } = options(process.argv.slice(2));
  const over = longFiles(root);
  if (list) {
    for (const { file, lines } of over) console.log(`${lines}\t${file}`);
    return;
  }
  console.log(over.length);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
