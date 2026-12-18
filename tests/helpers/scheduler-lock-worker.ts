/**
 * Child-process helper for the real-concurrency lock test.
 * Usage: node tests/helpers/scheduler-lock-worker.ts <dataDir> <logPath>
 * The owner logs a start/end pair around a hold (IGPLAN_LOCK_HOLD_MS, default
 * 250 ms); a losing contender exits 5 (the CLI's conflict code) without
 * writing to the log.
 */

import { appendFileSync } from "node:fs";
import { acquireSchedulerLock } from "../../src/scheduler/run-due.ts";

const [dataDir, logPath] = process.argv.slice(2);
if (dataDir === undefined || logPath === undefined) {
  process.stderr.write("usage: scheduler-lock-worker <dataDir> <logPath>\n");
  process.exit(2);
}

const holdMs = Number(process.env["IGPLAN_LOCK_HOLD_MS"] ?? "250");

try {
  const { release } = acquireSchedulerLock(dataDir);
  appendFileSync(logPath, `start ${process.pid}\n`);
  await new Promise<void>((resolveHold) => setTimeout(resolveHold, Number.isFinite(holdMs) ? holdMs : 250));
  appendFileSync(logPath, `end ${process.pid}\n`);
  release();
} catch (error) {
  const conflict = error instanceof Error && "code" in error && error.code === "conflict";
  process.exit(conflict ? 5 : 1);
}
