/**
 * Bounded emergency stop and the private operator overview.
 *
 * Stop-all parks every unsent job (clearing its lease) and closes this
 * process's image sessions. It never touches originals, draft content,
 * approvals or already published posts. Because a stopped job is not a
 * resumable state, no runner can pick it up again.
 */

import type { Repository } from "../store/repository.ts";
import {
  activeImageSessionCount, listActiveImageSessions, stopAllImageSessions,
  type ActiveImageSession,
} from "../transport/image-session.ts";

// status_unknown is locked too: an uncertain outcome must never be resumed or
// reconciled into a publish after an emergency stop.
const STOPPABLE_JOB_STATES = ["approved", "scheduled", "publishing", "status_unknown"];
/** Jobs still needing attention: planned work plus stories awaiting manual finish. */
const OPEN_JOB_STATES = [...STOPPABLE_JOB_STATES, "manual_finish"];
/** Terminal/unresolved states that require a human decision (never auto-resumed). */
const ATTENTION_JOB_STATES = ["missed", "status_unknown"];

export interface StopAllResult {
  jobsStopped: number;
  sessionsStopped: number;
}

export async function stopAll(repo: Repository): Promise<StopAllResult> {
  const jobs = repo.listJobs().filter((job) => STOPPABLE_JOB_STATES.includes(job.state));
  for (const job of jobs) repo.stopJob(job.id);
  // Sessions are process-local: the CLI only stops jobs in the database; a
  // running server also closes its own listeners here.
  const { stopped: sessionsStopped } = await stopAllImageSessions();
  return { jobsStopped: jobs.length, sessionsStopped };
}

export interface OperatorOverview {
  accounts: { id: string; username: string; loginMethod: string; externalAccountId: string }[];
  approvals: { id: string; draftId: string; revision: number; signer: string; createdAt: string }[];
  jobs: {
    id: string; draftId: string; state: string; scheduledUtc: string | null; accountId: string | null;
  }[];
  /** Missed/unknown jobs: reason and last update, no approval/capability ids. */
  attention: {
    id: string; draftId: string; state: string; scheduledUtc: string | null;
    error: string | null; updatedAt: string;
  }[];
  lastArchiveSync: {
    lastSuccessAt: string | null; status: string; coveredFrom: string | null;
    coveredTo: string | null; updatedAt: string | null;
  } | null;
  imageSessions: { active: number; routes: ActiveImageSession[] };
}

function text(value: unknown): string | null {
  return value === undefined || value === null ? null : String(value);
}

/** Restricted, non-secret view for the human operator page and CLI status. */
export function operatorOverview(repo: Repository): OperatorOverview {
  const sync = repo.getSyncState("instagram");
  const allJobs = repo.listJobs();
  const jobs = allJobs
    .filter((job) => OPEN_JOB_STATES.includes(job.state))
    .map((job) => ({
      id: job.id,
      draftId: job.draftId,
      state: job.state,
      scheduledUtc: job.scheduledUtc,
      accountId: job.accountId,
    }));
  const attention = allJobs
    .filter((job) => ATTENTION_JOB_STATES.includes(job.state))
    .map((job) => ({
      id: job.id,
      draftId: job.draftId,
      state: job.state,
      scheduledUtc: job.scheduledUtc,
      error: job.error,
      updatedAt: job.updatedAt,
    }));
  return {
    accounts: repo.listAccounts(),
    approvals: repo.listActiveApprovals(),
    jobs,
    attention,
    lastArchiveSync: sync === null ? null : {
      lastSuccessAt: text(sync["last_success_at"]),
      status: text(sync["status"]) ?? "unknown",
      coveredFrom: text(sync["covered_from"]),
      coveredTo: text(sync["covered_to"]),
      updatedAt: text(sync["updated_at"]),
    },
    imageSessions: {
      active: activeImageSessionCount(),
      routes: listActiveImageSessions(),
    },
  };
}
