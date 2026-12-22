/**
 * Bounded emergency stop and the private operator overview.
 *
 * Stop-all parks every unsent job and target (clearing their leases) and
 * closes this process's image sessions. It never touches originals, draft
 * content, approvals or already published posts. Because a stopped unit is
 * not a resumable state, no runner can pick it up again.
 */

import {
  PUBLISH_TARGET_ATTENTION_STATES,
  PUBLISH_TARGET_STOPPABLE_STATES,
  type Repository,
} from "../store/repository.ts";
import {
  activeImageSessionCount, listActiveImageSessions, stopAllImageSessions,
  type ActiveImageSession,
} from "../transport/image-session.ts";
import { deliveryEntries, type DeliveryEntry } from "./delivery.ts";

// status_unknown is locked too: an uncertain outcome must never be resumed or
// reconciled into a publish after an emergency stop.
const STOPPABLE_JOB_STATES = ["approved", "scheduled", "publishing", "status_unknown"];
/** Jobs still needing attention: planned work plus stories awaiting manual finish. */
const OPEN_JOB_STATES = [...STOPPABLE_JOB_STATES, "manual_finish"];
/** Terminal/unresolved states that require a human decision (never auto-resumed). */
const ATTENTION_JOB_STATES = ["missed", "status_unknown"];
/** Target counterparts: an uncertain outcome, a failed attempt or a missed run needs a human. */
const ATTENTION_TARGET_STATES: readonly string[] = PUBLISH_TARGET_ATTENTION_STATES;

export interface StopAllResult {
  jobsStopped: number;
  targetsStopped: number;
  sessionsStopped: number;
}

export async function stopAll(repo: Repository): Promise<StopAllResult> {
  // Close this process's listeners first: an error while parking rows must
  // never leave image tunnels open after an emergency stop.
  const { stopped: sessionsStopped } = await stopAllImageSessions();
  const jobs = repo.listJobs().filter((job) => STOPPABLE_JOB_STATES.includes(job.state));
  for (const job of jobs) repo.stopJob(job.id);
  const targets = repo
    .listPublishTargets()
    .filter((target) => (PUBLISH_TARGET_STOPPABLE_STATES as readonly string[]).includes(target.state));
  for (const target of targets) repo.stopPublishTarget(target.id);
  return { jobsStopped: jobs.length, targetsStopped: targets.length, sessionsStopped };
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
  /** Open delivery targets (everything stop-all would lock). */
  targets: {
    id: string; draftId: string; platform: string; state: string; dueAt: string | null;
  }[];
  /** Targets awaiting a human (uncertain, failed or missed), like attention jobs. */
  targetAttention: {
    id: string; draftId: string; platform: string; state: string;
    error: string | null; updatedAt: string;
  }[];
  lastArchiveSync: {
    lastSuccessAt: string | null; status: string; coveredFrom: string | null;
    coveredTo: string | null; updatedAt: string | null;
  } | null;
  imageSessions: { active: number; routes: ActiveImageSession[] };
  /**
   * Read-only profile projection (issue #102): planned, delivered and failed
   * drafts plus recent published archive media. Includes `published`, which
   * the job/target lists above deliberately leave out. No error texts or
   * secrets; the only URLs are stored public permalinks (http/https only).
   */
  delivery: DeliveryEntry[];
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
  const allTargets = repo.listPublishTargets();
  const targets = allTargets
    .filter((target) => (PUBLISH_TARGET_STOPPABLE_STATES as readonly string[]).includes(target.state))
    .map((target) => ({
      id: target.id,
      draftId: target.draftId,
      platform: target.platform,
      state: target.state,
      dueAt: target.dueAt,
    }));
  const targetAttention = allTargets
    .filter((target) => ATTENTION_TARGET_STATES.includes(target.state))
    .map((target) => ({
      id: target.id,
      draftId: target.draftId,
      platform: target.platform,
      state: target.state,
      error: target.lastError,
      updatedAt: target.updatedAt,
    }));
  return {
    accounts: repo.listAccounts(),
    approvals: repo.listActiveApprovals(),
    jobs,
    targets,
    targetAttention,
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
    delivery: deliveryEntries(repo),
  };
}
