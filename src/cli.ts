#!/usr/bin/env node
import { AppError, EXIT_CODES, ERROR_CODES } from "./core/errors.ts";
import { resolveConfig } from "./core/config.ts";
import { startAppServer } from "./app/server.ts";

const USAGE = `Usage: igplan <command> [options]

Commands
  serve                 Start the local preview/API server (loopback only)
  check --offline      Validate a draft offline (placeholder in the scaffold)
  version              Print the version
  help                 Show this help

Options
  --data-dir <path>    Override the local data directory
  --json               Machine-readable output
`;

interface ParsedArgs {
  command: string;
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg || !arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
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
