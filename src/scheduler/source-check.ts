/**
 * Source revalidation for the due runner (#33, #75).
 *
 * The runner re-reads a draft's source files only when an approval would
 * otherwise fail verification (a policy change made the stored decisions
 * stale) and only when the pass could publish at all. A source that is
 * temporarily unavailable is a skip, never a permanent job failure; a red or
 * unknown verdict is final. The hook itself lives in the CLI process, so the
 * plugin and volume root never reach an agent.
 */
import { verifyApproval, type VerificationResult } from "../approval/approve.ts";
import type { AppConfig } from "../core/config.ts";
import type { Repository } from "../store/repository.ts";

/**
 * Outcome of a host-side source revalidation.
 * `transient` means the source could not be read right now (ejected volume,
 * unreadable file, throwing hook): retry later instead of failing the unit.
 */
export type RevalidationVerdict =
  | { ok: true }
  | { ok: false; message: string; transient?: boolean };

/** Host hook that re-evaluates one draft's assets under the current policy. */
export type RevalidateHook = (draftId: string) => RevalidationVerdict;

export interface SourceCheck {
  verification: VerificationResult;
  /** True when the source was re-read now: a pipeline must not read it again. */
  revalidated: boolean;
  /** The revalidation verdict, or null when none was needed. */
  verdict: RevalidationVerdict | null;
}

/** Run the hook once. A throwing hook is transient: the unit is retried. */
export function revalidateSource(hook: RevalidateHook, draftId: string): RevalidationVerdict {
  try {
    return hook(draftId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    return { ok: false, transient: true, message: `source revalidation unreadable: ${reason}` };
  }
}

/**
 * Verify an approval, re-evaluating stale sources first. Only a failing
 * verification triggers the (expensive) source read, and a successful
 * revalidation is verified again before it counts.
 */
export function verifyWithRevalidation(
  repo: Repository,
  config: AppConfig,
  approvalId: string,
  draftId: string,
  hook: RevalidateHook | undefined,
): SourceCheck {
  const verification = verifyApproval(repo, config, approvalId);
  if (verification.ok || hook === undefined) return { verification, revalidated: false, verdict: null };
  const verdict = revalidateSource(hook, draftId);
  if (!verdict.ok) return { verification, revalidated: false, verdict };
  return { verification: verifyApproval(repo, config, approvalId), revalidated: true, verdict };
}
