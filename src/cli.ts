#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AppError, EXIT_CODES, ERROR_CODES } from "./core/errors.ts";
import { resolveConfig } from "./core/config.ts";
import { startAppServer } from "./app/server.ts";
import { openDatabase } from "./store/db.ts";
import { Repository } from "./store/repository.ts";
import { ReferenceProtectPlugin } from "./policy/reference-plugin.ts";
import type { ExportProfile } from "./policy/contract.ts";
import { ingestFile, type IngestOutcome } from "./ingest/ingest.ts";
import { diagnoseAssets, listPrivateAssets } from "./ingest/private-view.ts";

const USAGE = `Usage: igplan <command> [options]

Commands
  serve                          Start the local preview/API server (loopback only)
  ingest --path <p> --volume-root <r> --volume-label <l> --profile <json>
                                 Check, sanitize and register assets (host only)
  private list                   Show original names (private host terminal only)
  private diagnose               Show blocked/allowed counts by reason
  check --offline                Validate a draft offline (placeholder in the scaffold)
  version                        Print the version
  help                           Show this help

Options
  --data-dir <path>    Override the local data directory
  --json               Machine-readable output
`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { command, positionals, flags };
}

function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const json = args.flags.get("json") === true;

  switch (args.command) {
    case "serve": {
      const dataDir = stringFlag(args, "data-dir");
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const running = await startAppServer({ config });
      process.stdout.write(`Local review: ${running.url}\n`);
      const shutdown = (): void => {
        void running.close().then(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      await new Promise<void>(() => {
        /* runs until a signal */
      });
      return 0;
    }
    case "ingest": {
      const dataDir = stringFlag(args, "data-dir");
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const path = stringFlag(args, "path");
      const volumeRoot = stringFlag(args, "volume-root");
      const volumeLabel = stringFlag(args, "volume-label");
      const profilePath = stringFlag(args, "profile");
      if (!path || !volumeRoot || !volumeLabel || !profilePath) {
        throw new AppError(ERROR_CODES.usage, "ingest requires --path, --volume-root, --volume-label and --profile");
      }
      const profile = JSON.parse(readFileSync(profilePath, "utf8")) as ExportProfile;
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const plugin = new ReferenceProtectPlugin(profile);
        const files = collectFiles(path);
        const outcomes: IngestOutcome[] = files.map((file) =>
          ingestFile(
            { repo, plugin, mediaDir: config.mediaDir },
            { sourcePath: file, volumeRoot, volumeLabel },
          ),
        );
        const counts: Record<string, number> = {};
        for (const outcome of outcomes) {
          const key = `${outcome.status}:${outcome.classification}:${outcome.reasonCode}`;
          counts[key] = (counts[key] ?? 0) + 1;
        }
        if (json) process.stdout.write(`${JSON.stringify({ counts, results: outcomes.map(({ status, classification, reasonCode }) => ({ status, classification, reasonCode })) })}\n`);
        else for (const [key, count] of Object.entries(counts)) process.stdout.write(`${key}  ${count}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "private": {
      const dataDir = stringFlag(args, "data-dir");
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const sub = args.positionals[0] ?? "list";
        if (sub === "diagnose") {
          const rows = diagnoseAssets(repo);
          if (json) process.stdout.write(`${JSON.stringify(rows)}\n`);
          else for (const row of rows) process.stdout.write(`${row.classification}  ${row.reason}  ${row.count}\n`);
        } else {
          const rows = listPrivateAssets(repo);
          for (const row of rows) {
            process.stdout.write(`${row.assetId}  ${row.classification}  ${row.originalName ?? "-"}  ${row.sourcePath ?? "-"}\n`);
          }
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "check": {
      if (args.flags.get("offline") !== true) {
        throw new AppError(ERROR_CODES.usage, "check currently requires --offline");
      }
      const result = { ok: true, checked: 0, problems: [] as string[], simulated: true };
      process.stdout.write(json ? `${JSON.stringify(result)}\n` : "offline check ok (scaffold)\n");
      return 0;
    }
    case "version":
      process.stdout.write("0.0.0\n");
      return 0;
    case "help":
      process.stdout.write(USAGE);
      return 0;
    default:
      throw new AppError(ERROR_CODES.usage, `unknown command: ${args.command}`);
  }
}

function collectFiles(path: string): string[] {
  const stat = statSync(path);
  if (stat.isFile()) return [path];
  if (!stat.isDirectory()) throw new AppError(ERROR_CODES.usage, "path is neither file nor directory");
  return readdirSync(path, { recursive: true })
    .map((entry) => join(path, String(entry)))
    .filter((entry) => statSync(entry).isFile())
    .sort();
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof AppError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      process.exitCode = EXIT_CODES[error.code];
    } else {
      process.stderr.write(`internal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = EXIT_CODES.internal;
    }
  });
