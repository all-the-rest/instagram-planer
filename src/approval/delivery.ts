import type { Repository } from "../store/repository.ts";

/**
 * Read-only delivery projection for the profile preview (issue #102).
 *
 * One entry per draft that is planned, scheduled or delivered, plus the most
 * recent published archive media. It only reads: no state is written, no job
 * or target is touched. Raw error texts, URLs and opaque media-session ids are
 * deliberately absent - the UI needs a state, a time and a thumbnail, not the
 * failure details of the publish pipeline.
 */

export type DeliveryState =
  | "draft"
  | "planned"
  | "scheduled"
  | "publishing"
  | "published"
  | "published_with_warnings"
  | "failed"
  | "needs_reconcile"
  | "missed"
  | "manual_finish"
  | "stopped";

export interface DeliveryEntry {
  /** Null for archive media that has no local draft (already published). */
  draftId: string | null;
  /** "story" entries belong to the story list, everything else to the grid. */
  kind: "post" | "story";
  format: string;
  accountId: string | null;
  state: DeliveryState;
  scheduledUtc: string | null;
  dueAt: string | null;
  publishedAt: string | null;
  /** Local sanitized preview of the draft's title image. */
  thumbnailAssetId: string | null;
  /** Archived Instagram media id; its thumbnail is served through the local cache. */
  mediaId: string | null;
  /** Short, non-secret title for tooltips and the story list. */
  title: string;
}

/** How many published archive items the preview shows per account; the archive itself is untouched. */
export const DELIVERY_ARCHIVE_LIMIT = 12;

const STATE_RANK: Record<DeliveryState, number> = {
  published: 0,
  published_with_warnings: 0,
  publishing: 1,
  needs_reconcile: 2,
  failed: 3,
  missed: 4,
  manual_finish: 5,
  scheduled: 6,
  planned: 7,
  stopped: 8,
  draft: 9,
};

export function jobDeliveryState(state: string): DeliveryState {
  switch (state) {
    case "published": return "published";
    case "published_with_warnings": return "published_with_warnings";
    case "publishing": return "publishing";
    case "failed": return "failed";
    case "missed": return "missed";
    case "status_unknown": return "needs_reconcile";
    case "manual_finish": return "manual_finish";
    case "stopped": return "stopped";
    case "scheduled": case "approved": return "scheduled";
    default: return "planned";
  }
}

export function targetDeliveryState(state: string): DeliveryState {
  switch (state) {
    case "published": return "published";
    case "publishing": return "publishing";
    case "needs_reconcile": return "needs_reconcile";
    case "failed": return "failed";
    case "missed": return "missed";
    case "cancelled": return "stopped";
    case "approved": case "planned": return "scheduled";
    default: return "planned";
  }
}

/** Fallback for drafts without a job or target row (legacy or export-only data). */
export function draftDeliveryState(status: string): DeliveryState {
  switch (status) {
    case "published": return "published";
    case "published_with_warning": return "published_with_warnings";
    case "publishing": return "publishing";
    case "failed": return "failed";
    case "missed": return "missed";
    case "unknown": return "needs_reconcile";
    case "stopped": return "stopped";
    case "scheduled": case "approved": return "scheduled";
    case "exported": return "planned";
    default: return "draft";
  }
}

/** Bucket for the grid order: delivered first, then attention, planned, parked. */
export function deliveryBucket(state: DeliveryState): number {
  if (state === "published" || state === "published_with_warnings") return 0;
  if (state === "failed" || state === "missed" || state === "needs_reconcile" || state === "manual_finish") return 1;
  if (state === "stopped") return 3;
  return 2;
}

function timeOf(entry: DeliveryEntry): string {
  return entry.publishedAt ?? entry.dueAt ?? entry.scheduledUtc ?? "";
}

/**
 * Profile order: newest delivered first, upcoming planned next (soonest
 * first), attention and parked entries after them. Undated entries last.
 */
export function compareDelivery(a: DeliveryEntry, b: DeliveryEntry): number {
  const bucket = deliveryBucket(a.state) - deliveryBucket(b.state);
  if (bucket !== 0) return bucket;
  const left = timeOf(a);
  const right = timeOf(b);
  if (!left && !right) return a.title.localeCompare(b.title);
  if (!left) return 1;
  if (!right) return -1;
  const descending = deliveryBucket(a.state) === 0;
  return descending ? right.localeCompare(left) : left.localeCompare(right);
}

function shortTitle(caption: unknown, fallback: string): string {
  const [firstLine = ""] = String(caption ?? "").split("\n");
  const first = firstLine.trim();
  const text = first || fallback;
  return text.length > 80 ? text.slice(0, 79) + "…" : text;
}

function asText(value: unknown): string | null {
  return value === undefined || value === null || value === "" ? null : String(value);
}

interface Candidate {
  state: DeliveryState;
  scheduledUtc: string | null;
  dueAt: string | null;
  publishedAt: string | null;
}

/**
 * Pick the most advanced delivery of one draft: a published target wins over
 * a fresh planned job, an uncertain outcome wins over a plain schedule. Two
 * published records keep the newest publication time.
 */
function stateRank(state: DeliveryState): number {
  return STATE_RANK[state] ?? 99;
}

function pickCandidate(candidates: Candidate[]): Candidate | null {
  let best: Candidate | null = null;
  for (const candidate of candidates) {
    if (best === null) { best = candidate; continue; }
    const current: Candidate = best;
    const rank = stateRank(candidate.state) - stateRank(current.state);
    if (rank < 0) best = candidate;
    else if (rank === 0 && (candidate.publishedAt ?? "") > (current.publishedAt ?? "")) best = candidate;
  }
  return best;
}

export function deliveryEntries(
  repo: Repository,
  options: { archiveLimit?: number } = {},
): DeliveryEntry[] {
  const archiveLimit = options.archiveLimit ?? DELIVERY_ARCHIVE_LIMIT;
  const entries: DeliveryEntry[] = [];
  // Archive media that is already represented by a draft's publish record must
  // not appear as a second tile; the map keeps the draft entry so it can
  // inherit the archive account when the draft has none.
  const deliveredMedia = new Map<string, DeliveryEntry>();

  for (const draft of repo.listDrafts()) {
    const jobs = repo.listJobs({ draftId: draft.id });
    const targets = repo.listPublishTargets({ draftId: draft.id });
    const hasSchedule = asText(draft.scheduleUtc) !== null;
    if (jobs.length === 0 && targets.length === 0 && !hasSchedule && draft.status === "draft") continue;

    const candidates: Candidate[] = [];
    const publishedMedia: string[] = [];
    for (const job of jobs) {
      if (job.mediaId !== null) publishedMedia.push(job.mediaId);
      candidates.push({
        state: jobDeliveryState(job.state),
        scheduledUtc: job.scheduledUtc,
        dueAt: null,
        publishedAt: job.publishedAt,
      });
    }
    for (const target of targets) {
      if (target.postId !== null) publishedMedia.push(target.postId);
      candidates.push({
        state: targetDeliveryState(target.state),
        scheduledUtc: null,
        dueAt: target.dueAt,
        publishedAt: target.publishedAt,
      });
    }
    if (candidates.length === 0) {
      const fallback = draftDeliveryState(draft.status);
      candidates.push({
        state: fallback === "draft" && hasSchedule ? "scheduled" : fallback,
        scheduledUtc: draft.scheduleUtc,
        dueAt: null,
        publishedAt: null,
      });
    }
    const chosen = pickCandidate(candidates);
    if (chosen === null) continue;
    const scheduledUtc = chosen.scheduledUtc ?? asText(draft.scheduleUtc);
    // "terminiert" only with a real time; an approved/planned entry without
    // one is honestly just "geplant".
    const state: DeliveryState =
      chosen.state === "scheduled" && scheduledUtc === null && chosen.dueAt === null
        ? "planned"
        : chosen.state;
    const cover = repo
      .listDraftImages(draft.id)
      .filter((image) => image.role === "main")
      .sort((a, b) => a.position - b.position)[0];
    const entry: DeliveryEntry = {
      draftId: draft.id,
      kind: draft.format === "story" ? "story" : "post",
      format: draft.format,
      accountId: draft.accountId,
      state,
      scheduledUtc,
      dueAt: chosen.dueAt,
      publishedAt: chosen.publishedAt,
      thumbnailAssetId: cover ? cover.assetId : null,
      mediaId: null,
      title: shortTitle(draft.caption, "Entwurf ohne Caption"),
    };
    entries.push(entry);
    for (const mediaId of publishedMedia) deliveredMedia.set(mediaId, entry);
  }

  // Published Instagram media from the local archive: the images are fetched
  // from Meta on demand and cached locally, never stored in the repository.
  // The newest items are selected per account, so an account filter in the UI
  // can never cut away an older account's media behind a global limit.
  if (archiveLimit > 0) {
    const perAccount = new Map<string, Record<string, unknown>[]>();
    for (const row of repo.listMedia({ origin: "own" })) {
      if (row["parent_id"] !== null && row["parent_id"] !== undefined) continue;
      if (String(row["product_type"] ?? "") === "STORY") continue;
      const mediaId = asText(row["id"]);
      if (mediaId === null) continue;
      const known = deliveredMedia.get(mediaId);
      if (known) {
        // A draft without an account would vanish from a per-account filter
        // once its archive twin is deduplicated; the archive row knows the
        // account the media was published under.
        if (!known.accountId) known.accountId = asText(row["account_id"]);
        continue;
      }
      const key = asText(row["account_id"]) ?? "";
      const list = perAccount.get(key) ?? [];
      list.push(row);
      perAccount.set(key, list);
    }
    const rows = [...perAccount.values()]
      .flatMap((list) =>
        list
          .sort((a, b) => String(b["timestamp_utc"] ?? "").localeCompare(String(a["timestamp_utc"] ?? "")))
          .slice(0, archiveLimit),
      );
    for (const row of rows) {
      const mediaId = asText(row["id"]);
      if (mediaId === null) continue;
      entries.push({
        draftId: null,
        kind: "post",
        format: "feed",
        accountId: asText(row["account_id"]),
        state: "published",
        scheduledUtc: null,
        dueAt: null,
        publishedAt: asText(row["timestamp_utc"]),
        thumbnailAssetId: null,
        mediaId,
        title: shortTitle(row["caption"], "Instagram-Beitrag"),
      });
    }
  }

  return entries.sort(compareDelivery);
}
