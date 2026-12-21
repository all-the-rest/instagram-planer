/**
 * Due-time helpers for the operator overview and the runner's due filter.
 * Kept apart from run-due.ts so the runner stays readable.
 */
import type { PublishTarget, Repository } from "../store/repository.ts";

/**
 * The instant a target is really due: its own due time, else the approval's
 * schedule (the same fallback the due queries use).
 */
export function effectiveDueAt(repo: Repository, target: PublishTarget): string | null {
  if (target.dueAt !== null) return target.dueAt;
  if (target.approvalId === null) return null;
  try {
    return repo.getApproval(target.approvalId).scheduleUtc;
  } catch {
    return null;
  }
}

/** Earliest approved target for the operator overview; null if none. */
export function nextDueTarget(
  repo: Repository,
  now: Date,
): { targetId: string; platform: string; dueAt: string | null; inMs: number } | null {
  const first = repo.firstPendingPublishTarget();
  if (first === null) return null;
  const dueAt = effectiveDueAt(repo, first);
  const raw = dueAt === null ? 0 : Date.parse(dueAt) - now.getTime();
  return {
    targetId: first.id,
    platform: first.platform,
    dueAt,
    inMs: Number.isFinite(raw) ? Math.max(0, raw) : 0,
  };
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
