/**
 * Delivery authority for one draft.
 *
 * A draft has at most one delivery authority. When a live publish target
 * exists, jobs are legacy and never deliver (pending jobs are parked). When a
 * job may deliver, or already delivered, the draft's targets wait. The job
 * direction is re-read per target; the target direction is evaluated once per
 * pass (the store lease CAS is the backstop for an overlapping pass).
 */
import type { PublishTarget, Repository } from "../store/repository.ts";
import { hasPublishedEvidence } from "../store/publish-steps.ts";

/**
 * Drafts whose live target makes their jobs legacy: the target is not
 * cancelled, not `planned` (it has no delivery path yet), and it was approved
 * for the draft's current revision.
 */
export function targetAuthorityDrafts(repo: Repository): Set<string> {
  return new Set(
    repo.listPublishTargets()
      .filter((target) => target.state !== "cancelled" && target.state !== "planned" &&
        target.approvedRevision === repo.getDraft(target.draftId).approvedRevision)
      .map((target) => target.draftId),
  );
}

/**
 * Why a target must not run for this draft, or null. In-flight jobs always
 * block, lease or not (a crashed publisher may already have sent the POST).
 * A delivered job blocks the current revision's Instagram target; any other
 * job with recorded media evidence needs a human reconcile first.
 */
export function deliveryBlock(
  repo: Repository,
  draftId: string,
  platform: PublishTarget["platform"],
): string | null {
  const draft = repo.findDraft(draftId);
  if (draft === null) return null;
  for (const job of repo.listJobs()) {
    if (job.draftId !== draftId) continue;
    if (job.state === "publishing" || job.state === "status_unknown") {
      return "draft job is in flight";
    }
    const delivered = job.state === "published" || job.state === "published_with_warnings";
    if (delivered) {
      if (platform === "instagram" && job.approvedRevision === draft.approvedRevision) {
        return "draft already delivered by a job";
      }
    } else if (hasPublishedEvidence(job.stepsJson)) {
      return "draft job has published media evidence that needs reconcile";
    }
  }
  return null;
}
