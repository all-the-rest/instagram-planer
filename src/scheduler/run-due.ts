/**
 * Local due-job runner: one process, one sequential pass over due jobs.
 *
 * There is exactly one trigger (launchd, once a minute). The runner never
 * waits: it lists jobs that are due now, verifies their signed approval before
 * touching the network, and publishes at most once per job. Containers and the
 * image session are created only by the publish pipeline for a job that is
 * actually due — nothing is open while days of waiting pass.
 *
 * Two guards prevent duplicate/uncontrolled catch-up:
 *  - an atomic create-only lock DIRECTORY `<dataDir>/scheduler.lock` with an
 *    `owner.json` token keeps two scheduler passes from overlapping;
 *  - the per-job lease inside runPublishJob (acquired only after verification)
 *    keeps two publishing processes from sending the same post.
 *
 * A job found late beyond the tolerance is parked terminally as `missed` and
 * never published silently; a fresh human decision is required. DST warnings
 * are reported for every scheduled job, not just the due ones.
 */

import { randomBytes } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { verifyApproval } from "../approval/approve.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import { DEFAULT_TIMEZONE, scheduleWarnings } from "../core/time.ts";
import { runPublishJob } from "../publish/pipeline.ts";
import type { PublishJob, Repository } from "../store/repository.ts";
import type { TunnelProvider } from "../transport/tunnel.ts";

const DEFAULT_TOLERANCE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/** Time-due jobs in these states need attention but are never retried here. */
const ATTENTION_STATES = new Set([
  "publishing", "failed", "status_unknown", "missed", "stopped", "manual_finish",
]);

export interface SchedulerDeps {
  repo: Repository;
  config: AppConfig;
  graph?: GraphClient | undefined;
  tunnelProvider?: TunnelProvider | undefined;
  igUserId?: string | undefined;
  accountId?: string | undefined;
  now?: (() => Date) | undefined;
  /** Test seam: replaces the real pipeline call. */
  runJob?: ((jobId: string) => Promise<PublishJob>) | undefined;
  toleranceMs?: number | undefined;
  leaseMs?: number | undefined;
  owner?: string | undefined;
  killSwitch?: (() => boolean) | undefined;
}

type Outcome = "published" | "published_with_warnings" | "failed" | "status_unknown" | "conflict";

export interface RunDueResult {
  ran: { jobId: string; draftId: string; outcome: Outcome }[];
  missed: {
    jobId: string;
    scheduledUtc: string;
    latenessMs: number;
    action: "needs_human" | "skipped_stopped";
  }[];
  skipped: { jobId: string; reason: string }[];
  scheduleWarnings: { jobId: string; warning: string }[];
  startedAt: string;
}

interface LockOwner {
  pid: number;
  token: string;
  startedAt: string;
}

/** Absolute path of the single-instance lock directory. */
export function schedulerLockPath(config: AppConfig): string {
  return join(config.dataDir, "scheduler.lock");
}

function lockDir(dataDir: string): string {
  return join(dataDir, "scheduler.lock");
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * A lock is stale when its recorded owner is older than `staleMs`, or when no
 * owner can be read AND the path itself is older than `staleMs`. A freshly
 * created directory without (or with a half-written) owner file is therefore
 * treated as live: the owner is only "unreadable" for a few milliseconds.
 * Legacy single-file locks (and symlinks) are only stale once their mtime
 * proves the age; a fresh one still blocks. A future timestamp is treated as
 * fresh so an injected/test clock never steals a live lock.
 */
function isStaleLock(dir: string, nowMs: number, staleMs: number): boolean {
  let started: number | null = null;
  try {
    const owner = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")) as {
      startedAt?: unknown;
    };
    if (typeof owner.startedAt === "string") {
      const parsed = Date.parse(owner.startedAt);
      if (Number.isFinite(parsed)) started = parsed;
    }
  } catch {
    // Fall through to the age of the path itself.
  }
  if (started !== null) return nowMs - started > staleMs;
  try {
    const info = lstatSync(dir);
    return nowMs - info.mtimeMs > staleMs;
  } catch {
    return true; // gone meanwhile; the next mkdir decides the owner
  }
}

/** Atomic create: mkdir either makes this the owner or fails with EEXIST. */
function tryCreateLock(dir: string, owner: LockOwner): boolean {
  try {
    mkdirSync(dir);
  } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
    throw error;
  }
  try {
    // Write-then-rename so another process never sees a half-written owner.
    const temporary = join(dir, `owner.${owner.token}.tmp`);
    writeFileSync(temporary, JSON.stringify(owner));
    renameSync(temporary, join(dir, "owner.json"));
  } catch (error) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Never mask the original write error with a cleanup error.
    }
    throw error;
  }
  return true;
}

/** Rename first so removal can never race another process acquiring the path. */
function removeStaleLock(dir: string): void {
  const renamed = `${dir}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(dir, renamed);
  } catch (error) {
    if (codeOf(error) !== "ENOENT") throw error;
    return; // someone else removed it; the next mkdir decides the owner
  }
  rmSync(renamed, { recursive: true, force: true });
}

/**
 * Cross-process single-instance guard. `mkdir` is atomic on a local volume;
 * the token in `owner.json` proves ownership so release never removes a
 * foreign lock. A stale lock is renamed away before removal, closing the
 * check/remove race. Network filesystems and clock skew are out of scope.
 */
export function acquireSchedulerLock(
  dataDir: string,
  options: { now?: (() => Date) | undefined; staleMs?: number | undefined } = {},
): () => void {
  const nowFn = options.now ?? (() => new Date());
  const staleMs = options.staleMs ?? DEFAULT_LEASE_MS * 2;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dir = lockDir(dataDir);
  const owner: LockOwner = {
    pid: process.pid,
    token: randomBytes(16).toString("hex"),
    startedAt: nowFn().toISOString(),
  };
  const release = (): void => {
    try {
      const current = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")) as {
        token?: unknown;
      };
      if (current.token !== owner.token) return; // never remove a foreign lock
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a stale lock is self-healing on the next pass.
    }
  };

  if (tryCreateLock(dir, owner)) return release;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isStaleLock(dir, nowFn().getTime(), staleMs)) {
      throw new AppError(ERROR_CODES.conflict, "scheduler already running", { lockPath: dir });
    }
    removeStaleLock(dir);
    if (tryCreateLock(dir, owner)) return release;
  }
  throw new AppError(ERROR_CODES.conflict, "scheduler already running", { lockPath: dir });
}

function outcomeOf(state: string): Outcome {
  switch (state) {
    case "published":
    case "published_with_warnings":
    case "failed":
    case "status_unknown":
      return state;
    default:
      // Terminal `missed`/`stopped` or a halfway state is not a success claim.
      return "conflict";
  }
}

/** Run at most one pass; sequential by construction (await inside the loop). */
export async function runDueJobs(deps: SchedulerDeps): Promise<RunDueResult> {
  const nowFn = deps.now ?? (() => new Date());
  const toleranceMs = deps.toleranceMs ?? DEFAULT_TOLERANCE_MS;
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const owner = deps.owner ?? newPrefixedId("sched");
  const startedAt = nowFn().toISOString();
  const result: RunDueResult = { ran: [], missed: [], skipped: [], scheduleWarnings: [], startedAt };

  const release = acquireSchedulerLock(deps.config.dataDir, {
    now: nowFn,
    staleMs: leaseMs * 2,
  });
  try {
    // Report DST issues for ALL scheduled jobs before doing any work. No graph
    // call is made here: this is local bookkeeping only.
    for (const job of deps.repo.listScheduledJobs()) {
      const draft = deps.repo.findDraft(job.draftId);
      const local = draft?.scheduleLocal;
      if (local === null || local === undefined || local === "") continue;
      const warning = scheduleWarnings(local, draft?.timezone ?? DEFAULT_TIMEZONE);
      if (warning !== null) result.scheduleWarnings.push({ jobId: job.id, warning });
    }

    const processed = new Set<string>();
    for (const listed of deps.repo.listDueJobs(startedAt)) {
      processed.add(listed.id);
      // Re-check the clock before every job: a pass may have been delayed.
      const tick = nowFn();
      if (deps.killSwitch?.() === true) {
        result.skipped.push({ jobId: listed.id, reason: "killed" });
        break;
      }

      const job = deps.repo.getJob(listed.id);
      if (job.state !== "approved" && job.state !== "scheduled") {
        // Covers crash/restart leftovers (`publishing` with an expired lease),
        // failed jobs and terminal states: never retried automatically here.
        result.skipped.push({ jobId: job.id, reason: `not in due states (${job.state})` });
        continue;
      }

      const parsed = job.scheduledUtc === null ? tick.getTime() : Date.parse(job.scheduledUtc);
      const dueMs = Number.isFinite(parsed) ? parsed : tick.getTime();
      const latenessMs = Math.max(0, tick.getTime() - dueMs);
      if (latenessMs > toleranceMs) {
        // Bookkeeping happens even without credentials: a late job must never
        // become a silent catch-up publish later. No lease, graph or tunnel.
        const scheduled = job.scheduledUtc ?? tick.toISOString();
        const message = `missed run: scheduled ${scheduled}, late by ${Math.round(latenessMs / 60_000)} min; needs fresh human decision`;
        let marked: PublishJob;
        try {
          marked = deps.repo.markJobMissed(job.id, message);
        } catch (error) {
          // Another process parked/changed the job between the fresh read and
          // the transactional mark: report it, never abort the whole pass.
          if (error instanceof AppError && error.code === ERROR_CODES.conflict) {
            result.missed.push({ jobId: job.id, scheduledUtc: scheduled, latenessMs, action: "skipped_stopped" });
            continue;
          }
          throw error;
        }
        result.missed.push({
          jobId: job.id,
          scheduledUtc: scheduled,
          latenessMs,
          action: marked.state === "missed" ? "needs_human" : "skipped_stopped",
        });
        continue;
      }

      // Recheck the approved version BEFORE acquiring a lease or calling the
      // network. An altered draft fails closed as `failed`, not `published`.
      if (job.approvalId === null) {
        deps.repo.updateJob(job.id, {
          state: "failed",
          error: "approval verification failed: job has no approval",
        });
        result.skipped.push({ jobId: job.id, reason: "approval verification failed" });
        continue;
      }
      const verification = verifyApproval(deps.repo, deps.config, job.approvalId);
      if (!verification.ok) {
        deps.repo.updateJob(job.id, {
          state: "failed",
          error: `approval verification failed: ${verification.reasons[0] ?? "unknown reason"}`,
        });
        result.skipped.push({ jobId: job.id, reason: "approval verification failed" });
        continue;
      }

      // No credentials: skip the job without touching it (the lateness check
      // above still marks genuinely late jobs as missed). No lease, graph or
      // tunnel is created either way.
      const graph = deps.graph;
      const tunnelProvider = deps.tunnelProvider;
      const igUserId = deps.igUserId;
      if (graph === undefined || tunnelProvider === undefined || igUserId === undefined) {
        result.skipped.push({ jobId: job.id, reason: "no Meta credentials (issue #9)" });
        continue;
      }

      try {
        const done = deps.runJob !== undefined
          ? await deps.runJob(job.id)
          : await runPublishJob(job.id, {
              repo: deps.repo,
              config: deps.config,
              graph,
              tunnelProvider,
              igUserId,
              accountId: deps.accountId ?? "default",
              leaseOwner: owner,
              leaseMs: deps.leaseMs,
              ...(deps.now === undefined ? {} : { now: deps.now }),
            });
        result.ran.push({ jobId: job.id, draftId: job.draftId, outcome: outcomeOf(done.state) });
      } catch (error) {
        // Read the state back: a conflict is reported as such; any other
        // exception is only a success if the job itself records published
        // evidence, otherwise it stays `failed` (never a success claim).
        const conflict = error instanceof AppError && error.code === ERROR_CODES.conflict;
        let state: string | null = null;
        try {
          state = deps.repo.getJob(job.id).state;
        } catch {
          // Job vanished between listing and error handling: nothing to read.
        }
        const observable: Outcome = state !== null &&
          ["published", "published_with_warnings", "failed", "status_unknown"].includes(state)
          ? outcomeOf(state)
          : "failed";
        result.ran.push({
          jobId: job.id,
          draftId: job.draftId,
          outcome: conflict ? "conflict" : observable,
        });
      }
    }

    // Surface interrupted/terminal work whose due time has passed (e.g. a
    // crash left `publishing` with an expired lease) so it is visible for
    // reconciliation/stop without this pass running it. Published jobs and
    // future schedules are not reported.
    for (const job of deps.repo.listJobs()) {
      if (processed.has(job.id) || !ATTENTION_STATES.has(job.state)) continue;
      if (job.scheduledUtc !== null && job.scheduledUtc > startedAt) continue;
      result.skipped.push({ jobId: job.id, reason: `not in due states (${job.state})` });
    }
    return result;
  } finally {
    release();
  }
}

/** Earliest approved/scheduled job for the operator overview; null if none. */
export function nextDue(
  repo: Repository,
  now: Date,
): { jobId: string; scheduledUtc: string | null; inMs: number } | null {
  const first = repo.listScheduledJobs()[0];
  if (first === undefined) return null;
  const scheduledUtc = first.scheduledUtc;
  const raw = scheduledUtc === null ? 0 : Date.parse(scheduledUtc) - now.getTime();
  return {
    jobId: first.id,
    scheduledUtc,
    inMs: Number.isFinite(raw) ? Math.max(0, raw) : 0,
  };
}
