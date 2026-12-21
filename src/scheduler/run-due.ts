/**
 * Local due runner: one process, one sequential pass over due jobs and
 * publish targets.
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
import { deliveryBlock, targetAuthorityDrafts } from "./delivery-authority.ts";
import { effectiveDueAt } from "./due-times.ts";
import {
  revalidateSource, verifyWithRevalidation, type RevalidateHook,
} from "./source-check.ts";
import { runPublishJob } from "../publish/pipeline.ts";
import { PUBLISH_TARGET_ATTENTION_STATES } from "../store/repository.ts";
import type { PublishJob, PublishTarget, Repository } from "../store/repository.ts";
import type { TunnelProvider } from "../transport/tunnel.ts";

const DEFAULT_TOLERANCE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/** Time-due jobs in these states need attention but are never retried here. */
const ATTENTION_STATES = new Set([
  "publishing", "failed", "status_unknown", "missed", "stopped", "manual_finish",
]);

/**
 * Time-due targets in these states need attention but are never retried here.
 * `publishing` leftovers are reported too (parity with jobs); a live pass is
 * not "attention" in the operator overview.
 */
const TARGET_ATTENTION_STATES = new Set<string>([...PUBLISH_TARGET_ATTENTION_STATES, "publishing"]);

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
  /**
   * Run one due publish target. Omitted without Meta credentials; the owner
   * lets the target pipeline renew the same lease. `revalidated` tells the
   * runner the source was already re-checked in this pass, so it must not do
   * it a second time.
   */
  runTarget?: ((targetId: string, owner: string, options?: { revalidated?: boolean }) => Promise<PublishTarget>) | undefined;
  toleranceMs?: number | undefined;
  leaseMs?: number | undefined;
  owner?: string | undefined;
  killSwitch?: (() => boolean) | undefined;
  /** Host-side source revalidation, passed through to the publish job (#33). */
  /** Re-check a draft's source assets; only a stale approval triggers it. */
  revalidateDraft?: RevalidateHook | undefined;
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
  targets: {
    ran: { targetId: string; draftId: string; platform: string; outcome: string }[];
    missed: { targetId: string; dueAt: string; latenessMs: number; action: "needs_human" | "skipped_parked" }[];
    skipped: { targetId: string; reason: string }[];
  };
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
 * check/remove race. `touch` renews the owner timestamp: a pass that runs
 * longer than `staleMs` (many due items, long polls) keeps its lock, while a
 * crashed pass stops renewing and becomes stale. Network filesystems and
 * clock skew are out of scope.
 */
export function acquireSchedulerLock(
  dataDir: string,
  options: { now?: (() => Date) | undefined; staleMs?: number | undefined } = {},
): { release: () => void; touch: () => void } {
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
  const touch = (): void => {
    try {
      const current = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")) as {
        token?: unknown;
      };
      if (current.token !== owner.token) return; // never renew a foreign lock
      const temporary = join(dir, `owner.${owner.token}.tmp`);
      writeFileSync(temporary, JSON.stringify({ ...owner, startedAt: nowFn().toISOString() }));
      renameSync(temporary, join(dir, "owner.json"));
    } catch {
      // A heartbeat failure never fails the work; the next pass re-checks.
    }
  };

  if (tryCreateLock(dir, owner)) return { release, touch };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isStaleLock(dir, nowFn().getTime(), staleMs)) {
      throw new AppError(ERROR_CODES.conflict, "scheduler already running", { lockPath: dir });
    }
    removeStaleLock(dir);
    if (tryCreateLock(dir, owner)) return { release, touch };
  }
  throw new AppError(ERROR_CODES.conflict, "scheduler already running", { lockPath: dir });
}

/** A target outcome is only claimed for states that really are one. */
function targetOutcomeOf(state: string): string {
  switch (state) {
    case "published":
    case "failed":
    case "needs_reconcile":
    case "missed":
    case "cancelled":
      return state;
    default:
      // Halfway states (publishing) are not a result claim.
      return "conflict";
  }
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
  const result: RunDueResult = {
    ran: [], missed: [], skipped: [],
    targets: { ran: [], missed: [], skipped: [] },
    scheduleWarnings: [], startedAt,
  };

  const lock = acquireSchedulerLock(deps.config.dataDir, {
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

    // One delivery authority per draft: when a live target exists, jobs are
    // legacy and never deliver. A cancelled or stale-revision target is not an
    // authority (the operator cancelled that delivery). Pending jobs are
    // parked; in-flight ones only block.
    const targetDrafts = targetAuthorityDrafts(deps.repo);
    const processed = new Set<string>();
    for (const listed of deps.repo.listDueJobs(startedAt)) {
      // A long pass keeps its lock even while it is only skipping or polling;
      // a crashed pass stops renewing and becomes stale.
      lock.touch();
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
      if (targetDrafts.has(job.draftId)) {
        // Targets are the authoritative delivery record for this draft.
        try {
          deps.repo.stopPendingJob(job.id);
          result.skipped.push({ jobId: job.id, reason: "superseded by publish target (job stopped)" });
        } catch (error) {
          if (!(error instanceof AppError && error.code === ERROR_CODES.conflict)) throw error;
          result.skipped.push({ jobId: job.id, reason: "superseded by publish target (state changed)" });
        }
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

      // Credentials decide whether this pass could publish at all. A
      // tokenless pass must not revalidate: an unmounted source would fail
      // jobs permanently for no benefit (the target path checks first too).
      const graph = deps.graph;
      const tunnelProvider = deps.tunnelProvider;
      const igUserId = deps.igUserId;
      const canPublish = graph !== undefined && tunnelProvider !== undefined && igUserId !== undefined;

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
      // A policy change after approval makes the stored asset decisions stale,
      // so verification refuses them. Verify first and only then re-evaluate
      // the sources (source-check.ts): a fresh approval costs no file reads.
      // With a mounted source root a stale decision is refreshed; a stricter
      // verdict blocks before any graph call, a transiently unavailable source
      // only skips this pass (the job stays approved and is retried).
      const check = canPublish
        ? verifyWithRevalidation(deps.repo, deps.config, job.approvalId, job.draftId, deps.revalidateDraft)
        : { verification: verifyApproval(deps.repo, deps.config, job.approvalId), revalidated: false, verdict: null };
      if (check.verdict !== null && !check.verdict.ok) {
        if (check.verdict.transient === true) {
          result.skipped.push({ jobId: job.id, reason: `source unavailable: ${check.verdict.message}` });
          continue;
        }
        // A real policy block (red/unknown): fail closed like the pipeline.
        deps.repo.updateJob(job.id, {
          state: "failed",
          error: `source revalidation blocked: ${check.verdict.message}`,
        });
        result.skipped.push({ jobId: job.id, reason: "source revalidation blocked" });
        continue;
      }
      const preRevalidated = check.revalidated;
      const verification = check.verification;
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
              // Already done above for this pass; the pipeline re-check would
              // only read every source file a second time.
              ...(deps.revalidateDraft === undefined || preRevalidated ? {} : { revalidateDraft: deps.revalidateDraft }),
            });
        result.ran.push({ jobId: job.id, draftId: job.draftId, outcome: outcomeOf(done.state) });
      } catch (error) {
        // Read the state back: a conflict is reported as such; any other
        // exception is only a success if the job itself records published
        // evidence, otherwise it stays `failed` (never a success claim).
        const conflict = error instanceof AppError && error.code === ERROR_CODES.conflict;
        let fresh: PublishJob | null = null;
        try {
          fresh = deps.repo.getJob(job.id);
        } catch {
          // Job vanished between listing and error handling: nothing to read.
        }
        const state = fresh?.state ?? null;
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

    // ---------------------------------------------------------------- targets
    // Same contract as jobs: never a silent catch-up publish. Approval
    // verification, the lease and the double-publish guards live in
    // runPublishTarget; this pass only decides what is due and reports.
    const processedTargets = new Set<string>();
    for (const listed of deps.repo.listDuePublishTargets(startedAt)) {
      lock.touch(); // also renew while a target only polls or is skipped
      processedTargets.add(listed.id);
      const tick = nowFn();
      if (deps.killSwitch?.() === true) {
        result.targets.skipped.push({ targetId: listed.id, reason: "killed" });
        break;
      }
      const target = deps.repo.getPublishTarget(listed.id);
      if (target.state !== "approved") {
        result.targets.skipped.push({ targetId: target.id, reason: `not in due states (${target.state})` });
        continue;
      }
      const effectiveDue = effectiveDueAt(deps.repo, target);
      const parsed = effectiveDue === null ? tick.getTime() : Date.parse(effectiveDue);
      const dueMs = Number.isFinite(parsed) ? parsed : tick.getTime();
      const latenessMs = Math.max(0, tick.getTime() - dueMs);
      if (latenessMs > toleranceMs) {
        const due = effectiveDue ?? tick.toISOString();
        const message = `missed run: due ${due}, late by ${Math.round(latenessMs / 60_000)} min; needs fresh human decision`;
        const parked = deps.repo.parkPublishTarget(target.id, "missed", message);
        result.targets.missed.push({
          targetId: target.id, dueAt: due, latenessMs,
          action: parked === null ? "skipped_parked" : "needs_human",
        });
        continue;
      }
      // Read the authority fresh from the store: an overlapping pass may have
      // started a job in the meantime.
      const blocked = deliveryBlock(deps.repo, target.draftId, target.platform);
      if (blocked !== null) {
        result.targets.skipped.push({ targetId: target.id, reason: blocked });
        continue;
      }
      if (deps.runTarget === undefined) {
        result.targets.skipped.push({ targetId: target.id, reason: "no Meta credentials (issue #9)" });
        continue;
      }
      // Same rule as jobs: refresh stale asset decisions from the mounted
      // source, but never park a target because its source is transiently
      // unavailable. A real policy block parks it failed, like the pipeline.
      let targetRevalidated = false;
      if (deps.revalidateDraft !== undefined) {
        const verdict = revalidateSource(deps.revalidateDraft, target.draftId);
        if (!verdict.ok && verdict.transient === true) {
          result.targets.skipped.push({ targetId: target.id, reason: `source unavailable: ${verdict.message}` });
          continue;
        }
        if (!verdict.ok) {
          deps.repo.parkPublishTarget(target.id, "failed", `source revalidation blocked: ${verdict.message}`);
          result.targets.skipped.push({ targetId: target.id, reason: "source revalidation blocked" });
          continue;
        }
        targetRevalidated = true;
      }
      try {
        const done = await deps.runTarget(target.id, owner, { revalidated: targetRevalidated });
        result.targets.ran.push({
          targetId: target.id, draftId: target.draftId, platform: target.platform, outcome: done.state,
        });
      } catch (error) {
        const conflict = error instanceof AppError && error.code === ERROR_CODES.conflict;
        let state: string | null = null;
        try {
          state = deps.repo.getPublishTarget(target.id).state;
        } catch {
          // Target vanished between listing and error handling.
        }
        result.targets.ran.push({
          targetId: target.id, draftId: target.draftId, platform: target.platform,
          outcome: conflict ? "conflict" : targetOutcomeOf(state ?? "failed"),
        });
      }
    }
    for (const target of deps.repo.listPublishTargets()) {
      if (processedTargets.has(target.id) || !TARGET_ATTENTION_STATES.has(target.state)) continue;
      if (target.dueAt !== null && target.dueAt > startedAt) continue;
      result.targets.skipped.push({ targetId: target.id, reason: `not in due states (${target.state})` });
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
    lock.release();
  }
}
