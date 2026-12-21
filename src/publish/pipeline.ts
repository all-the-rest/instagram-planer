/**
 * Approved-draft publishing pipeline (library only: no CLI, no scheduler).
 *
 * Business failures (precheck, quota, policy gate, container ERROR/EXPIRED,
 * unbound/altered media) persist `failed` and RETURN the job. Precondition,
 * lease, state and idempotency conflicts throw AppError. An attempted publish
 * whose result is not known persists `status_unknown` and RETURNs the job;
 * such a job must be reconciled with Meta before any further publish attempt.
 *
 * Canonical approval hash: lowercase sha256 hex of the SANITIZED derivative
 * bytes, in the exact order of the export manifest (= draft image order).
 * Approval and job must bind every image; a different order is a mismatch.
 *
 * Persistent progress uses the shared PublishSteps shape from media.ts,
 * stored verbatim in jobs.steps_json. Carousel children are created first and
 * the parent is created last; the parent's `children` form field is the
 * ordered child CONTAINER ids.
 *
 * Double-publish defence (before EVERY media_publish POST): renew the lease,
 * re-read the job and skip when a media id is already recorded, then claim the
 * attempt flag via repository.claimStepFlag (transactional CAS). The lease is
 * renewed on every poll iteration; losing it aborts before a POST is sent.
 *
 * Never persisted: tunnel public URLs, image_url form values, access tokens.
 * Public URLs live only in the in-memory session and are passed to Meta via
 * form fields; sanitize() strips any http(s) URL from warnings/errors.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { approvalPayload, verifyApproval } from "../approval/approve.ts";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import type { PublishLimits } from "../export/offline.ts";
import { PUBLISH_JOB_STATES } from "../store/repository.ts";
import type { Draft, DraftFormat, DraftImage, PublishJob, PublishJobState, Repository } from "../store/repository.ts";
import { assertTestOnlySessionOverrides, startImageJobSession, type ImageJobSession } from "../transport/image-session.ts";
import type { TunnelProvider } from "../transport/tunnel.ts";
import {
  BusinessFailure,
  checkPublishingQuota,
  collectResponseWarnings,
  errorMessage,
  fail,
  fetchMediaDetails,
  findField,
  instagramImageForm,
  instagramParentForm,
  loadStepsFromJson,
  parseStringArray,
  parseWarnings,
  preparePublishMedia,
  publishInstagramMedia,
  sanitize,
  unique,
  UnknownOutcome,
  type InstagramProgress,
  type MediaDetails,
} from "./media.ts";

export type { PublishSteps, StoryPageProgress } from "./media.ts";

const LEASE_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MAX_POLL_MS = 300_000;

export interface PublishHooks {
  /** Hooks may be async; a thrown hook aborts the run with its state persisted. */
  afterStep?: ((step: string) => void | Promise<void>) | undefined;
}

export interface PublishDeps {
  repo: Repository;
  config: AppConfig;
  graph: GraphClient;
  tunnelProvider: TunnelProvider;
  igUserId: string;
  accountId: string;
  /** Test-only override (node test runner only): `inProcess: true` keeps the listener in this process. */
  sessionOptions?: { inProcess?: boolean } | undefined;
  /** Test-only seam (node test runner only); defaults to the image child via startImageJobSession. */
  startSession?: typeof startImageJobSession | undefined;
  now?: (() => Date) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  pollIntervalMs?: number | undefined;
  maxPollMs?: number | undefined;
  /** Lease duration; renewed on every poll iteration and before every POST. */
  leaseMs?: number | undefined;
  limits?: PublishLimits | undefined;
  leaseOwner?: string | undefined;
  hooks?: PublishHooks | undefined;
  /**
   * Host-supplied source revalidation (#33). It runs before any graph call or
   * image session; the plugin/profile and volume root stay in the host closure
   * and never reach the agent. A rejecting result fails the job closed.
   */
  revalidateDraft?: ((draftId: string) => { ok: true } | { ok: false; message: string }) | undefined;
}

function productTypeOf(format: DraftFormat): string {
  if (format === "carousel") return "CAROUSEL";
  if (format === "story" || format === "reel") return "STORY";
  return "FEED";
}

function mediaTypeOf(format: DraftFormat): string {
  return format === "carousel" ? "CAROUSEL_ALBUM" : "IMAGE";
}

/**
 * Archive feedback is best effort; callers convert a throw into a warning.
 * The parent/page rows are written BEFORE child reconciliation so the child
 * media rows satisfy their parent_id foreign key. Unreconciled carousel
 * children leave photo links at `recheck`/level 4 instead of claiming an
 * exact photo-to-child mapping.
 */
async function writeArchiveFeedback(
  graph: GraphClient,
  repo: Repository,
  deps: PublishDeps,
  context: {
    draft: Draft;
    images: DraftImage[];
    format: DraftFormat;
    mediaIds: string[];
    details: Map<string, MediaDetails>;
    publishedAt: string;
    warn: (message: string) => void;
  },
): Promise<void> {
  const { draft, images, format, mediaIds, details, publishedAt, warn } = context;
  // No outer transaction: repo.upsertLink() manages its own transaction, so
  // nesting would fail and turn a successful publish into a false warning.
  for (const mediaId of mediaIds) {
    repo.upsertMedia({
      id: mediaId,
      accountId: deps.accountId,
      mediaType: mediaTypeOf(format),
      productType: productTypeOf(format),
      caption: draft.caption,
      timestampUtc: publishedAt,
      permalink: details.get(mediaId)?.permalink ?? null,
      origin: "own",
    });
  }
  const primary = mediaIds[0];
  const childIds = format === "carousel" && primary !== undefined
    ? await reconcileChildren(graph, deps, primary, images.length, draft, publishedAt, warn)
    : null;
  const childMismatch = format === "carousel" && childIds === null && mediaIds.length > 0;
  const articleId = draft.sourceRef !== null && repo.listArticles().some((article) => article.id === draft.sourceRef)
    ? draft.sourceRef
    : null;
  if (articleId !== null && primary !== undefined) {
    repo.upsertLink({
      kind: "article_post",
      articleId,
      mediaId: primary,
      status: "confirmed",
      evidence: "own_publish",
      evidenceLevel: 1,
      manual: false,
      ...(format === "story" ? { provenanceNote: "story: first page only" } : {}),
    });
  }
  for (const [index, image] of images.entries()) {
    const target = childIds !== null
      ? childIds[index] ?? primary
      : format === "story"
        ? mediaIds[index] ?? primary
        : primary;
    if (target === undefined) continue;
    repo.upsertLink({
      kind: "photo_media",
      assetId: image.assetId,
      mediaId: target,
      status: childMismatch ? "recheck" : "confirmed",
      evidence: "own_publish",
      evidenceLevel: childMismatch ? 4 : 1,
      manual: false,
    });
  }
}

/** Reconcile carousel children only when count and order are plausible. */
async function reconcileChildren(
  graph: GraphClient,
  deps: PublishDeps,
  parentMediaId: string,
  imageCount: number,
  draft: Draft,
  publishedAt: string,
  warn: (message: string) => void,
): Promise<string[] | null> {
  try {
    const page = await graph.get(`/${parentMediaId}/children`, { fields: "id" });
    collectResponseWarnings(page, warn);
    const data = Array.isArray(page.data) ? page.data : [];
    const ids = data
      .map((item) => findField(item, "id"))
      .filter((value): value is string => typeof value === "string" && value !== "");
    if (ids.length !== imageCount) {
      warn("children not reconciled");
      return null;
    }
    deps.repo.transaction(() => {
      ids.forEach((id, index) => {
        deps.repo.upsertMedia({
          id,
          accountId: deps.accountId,
          mediaType: "IMAGE",
          productType: "FEED",
          caption: draft.caption,
          timestampUtc: publishedAt,
          permalink: null,
          origin: "own",
          parentId: parentMediaId,
          childPosition: index,
        });
      });
    });
    return ids;
  } catch (error) {
    warn(`children not reconciled: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * Run (or resume) one approved publishing job. Resumable states reuse the
 * recorded containers/pages; `published*` are idempotent no-ops and
 * `status_unknown` throws a conflict until reconciled.
 */
export async function runPublishJob(jobId: string, deps: PublishDeps): Promise<PublishJob> {
  assertTestOnlySessionOverrides(deps);
  const repo = deps.repo;
  let job = repo.getJob(jobId);

  if (job.state === "published" || job.state === "published_with_warnings") return job;
  if (job.state === "status_unknown") {
    throw new AppError(ERROR_CODES.conflict, "job outcome is unknown; reconcile before publishing", { jobId });
  }
  if (job.state === "stopped" || job.state === "manual_finish" || job.state === "missed") {
    throw new AppError(ERROR_CODES.conflict, `job is ${job.state}; it cannot be resumed`, { jobId });
  }
  if (!PUBLISH_JOB_STATES.includes(job.state as PublishJobState)) {
    throw new AppError(ERROR_CODES.validation, `unsupported job state: ${job.state}`, { jobId });
  }

  // Business failure, not a lease/state conflict: a broken approval never
  // reaches a lease, graph call or tunnel session.
  const approval = ((): ReturnType<Repository["getApproval"]> => {
    try {
      return repo.getApproval(job.approvalId ?? "");
    } catch {
      throw new AppError(ERROR_CODES.conflict, "job has no readable approval", { jobId });
    }
  })();
  const verification = verifyApproval(repo, deps.config, approval.id);
  if (!verification.ok) {
    job = repo.updateJob(jobId, {
      state: "failed",
      error: sanitize(`approval verification failed: ${verification.reasons[0] ?? "unknown reason"}`),
    });
    return job;
  }
  // The signature and binding were checked over these exact stored bytes.
  const payload = approvalPayload(approval);

  const owner = deps.leaseOwner ?? newPrefixedId("lease");
  const leaseMs = deps.leaseMs ?? LEASE_MS;
  if (!repo.acquireJobLease(jobId, owner, leaseMs)) {
    throw new AppError(ERROR_CODES.conflict, "job is leased by another publishing process", { jobId });
  }

  let session: ImageJobSession | undefined;
  let reachedPublishPhase = false;
  const warnings = parseWarnings(job.warningsJson);
  const steps = loadStepsFromJson(job.stepsJson);
  const nowFn = deps.now ?? (() => new Date());
  const sleepFn = deps.sleep ?? (async (ms: number): Promise<void> => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
  });
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollMs = deps.maxPollMs ?? DEFAULT_MAX_POLL_MS;

  const warn = (message: string): void => { warnings.push(sanitize(message)); };
  const hook = async (step: string): Promise<void> => { await deps.hooks?.afterStep?.(step); };
  const renewLease = (): void => {
    if (!repo.renewJobLease(jobId, owner, leaseMs)) {
      throw new AppError(ERROR_CODES.conflict, "publish lease was lost", { jobId });
    }
  };
  /** Adopt DB state after a CAS claim or another runner's progress. */
  const adoptFresh = (fresh: PublishJob): void => {
    job = fresh;
    Object.assign(steps, loadStepsFromJson(fresh.stepsJson));
  };

  const persistSteps = (): PublishJob => {
    if (!repo.updateJobProgress(jobId, owner, JSON.stringify(steps))) {
      throw new AppError(ERROR_CODES.conflict, "publish progress could not be persisted (lease lost)", { jobId });
    }
    job = repo.getJob(jobId);
    return job;
  };
  const finish = (
    state: string,
    extra: {
      mediaId?: string | null;
      permalink?: string | null;
      publishedAt?: string | null;
      error?: string | null;
    } = {},
  ): PublishJob => {
    job = repo.updateJob(jobId, {
      state,
      warningsJson: JSON.stringify(unique(warnings)),
      mediaId: extra.mediaId === undefined ? job.mediaId : extra.mediaId,
      permalink: extra.permalink === undefined ? job.permalink : extra.permalink,
      publishedAt: extra.publishedAt === undefined ? job.publishedAt : extra.publishedAt,
      error: extra.error === undefined ? null : extra.error,
    }, { leaseOwner: owner });
    return job;
  };

  const cleanupSession = async (): Promise<void> => {
    if (session === undefined) return;
    const active = session;
    session = undefined;
    try {
      await active.stop();
      if (reachedPublishPhase) {
        steps.cleanup = "ok";
        persistSteps();
      }
      await hook("cleanup");
    } catch (error) {
      warn(`session cleanup failed: ${errorMessage(error)}`);
    }
  };

  try {
    // --------------------------------------------------------- preconditions
    job = repo.updateJob(jobId, { state: "publishing", attempts: job.attempts + 1 }, { leaseOwner: owner });
    const draft = repo.getDraft(job.draftId);
    if (approval.draftId !== job.draftId) {
      throw new AppError(ERROR_CODES.conflict, "approval belongs to a different draft", { jobId });
    }
    if (approval.revision !== job.approvedRevision || approval.revision !== draft.revision) {
      throw new AppError(ERROR_CODES.conflict, "approval revision does not match the draft", { jobId });
    }
    if (approval.accountId !== null && approval.accountId !== deps.accountId) {
      throw new AppError(ERROR_CODES.conflict, "approval account does not match the publishing account", { jobId });
    }
    if (draft.accountId !== null && draft.accountId !== deps.accountId) {
      throw new AppError(ERROR_CODES.conflict, "draft account does not match the publishing account", { jobId });
    }
    // Source revalidation before anything leaves the host (#33): a re-exported
    // red asset or an ejected volume fails here with zero graph calls and no
    // tunnel session. A throwing host hook is a hold, never a silent skip.
    if (deps.revalidateDraft) {
      let verdict: { ok: true } | { ok: false; message: string };
      try {
        verdict = deps.revalidateDraft(draft.id);
      } catch (error) {
        verdict = { ok: false, message: `source revalidation unreadable: ${errorMessage(error)}` };
      }
      if (!verdict.ok) fail(`source_revalidation_blocked: ${verdict.message}`);
    }
    // Shared with the target pipeline: export, hash binding, gate and rights.
    const prepared = preparePublishMedia({
      repo, config: deps.config, draft, approval, payload,
      rowMediaHashes: parseStringArray(job.mediaHashesJson),
      ...(deps.limits === undefined ? {} : { limits: deps.limits }),
      now: nowFn(),
      warn,
    });
    const images = prepared.images;
    const confirmedTags = prepared.confirmedTags;
    steps.precheck = "ok";
    persistSteps();

    // A story that needs stickers is parked before any network/tunnel work.
    // The flag is stored for every format but only stories act on it: other
    // formats have no manual-finish step in the current publish flow.
    if (prepared.manualFinish && draft.format === "story") {
      warn("story requires manual finish (stickers); not auto-published");
      return finish("manual_finish");
    }

    // ------------------------------------------------------ quota best effort
    await checkPublishingQuota({
      graph: deps.graph,
      igUserId: deps.igUserId,
      warn,
      persist: (quota) => {
        steps.quota = quota;
        persistSteps();
      },
    });

    const format = draft.format;
    if (format === "reel") fail("unsupported_format: reels are not supported by the publish pipeline");

    // --------------------------------------------------------------- session
    const bytes = prepared.exported.files.map((name): Buffer => {
      try {
        return readFileSync(join(prepared.exported.dir, name));
      } catch (error) {
        return fail(`exported media unreadable: ${errorMessage(error)}`);
      }
    });
    try {
      session = await (deps.startSession ?? startImageJobSession)({
        images: bytes,
        provider: deps.tunnelProvider,
        inProcess: deps.sessionOptions?.inProcess ?? false,
        ttlMs: SESSION_TTL_MS,
        dataDir: deps.config.dataDir,
      });
      await session.preflight();
    } catch (error) {
      fail(`temporary image preflight failed: ${errorMessage(error)}`);
    }
    const activeSession = session;
    if (activeSession === undefined) fail("temporary image preflight failed");
    const urls = activeSession.publicUrls;

    // -------------------------------------------------------------- containers
    // Shared with the target pipeline: same guards, same resume semantics.
    const progress: InstagramProgress = {
      renew: renewLease,
      fresh: () => loadStepsFromJson(repo.getJob(jobId).stepsJson),
      persist: (next) => {
        renewLease(); // never overwrite a newer owner's progress
        Object.assign(steps, next);
        persistSteps();
      },
      recordedMediaId: () => repo.getJob(jobId).mediaId,
      claim: (key) => {
        const claimed = repo.claimStepFlag(jobId, `publishAttempts.${key}`, owner);
        if (claimed) adoptFresh(repo.getJob(jobId)); // keep the claimed flag in local steps
        return claimed;
      },
    };
    await publishInstagramMedia({
      graph: deps.graph,
      igUserId: deps.igUserId,
      format,
      urls,
      progress,
      hook,
      warn,
      now: nowFn,
      sleep: sleepFn,
      pollIntervalMs,
      maxPollMs,
      imageForm: (index) => instagramImageForm(images[index], confirmedTags),
      parentForm: () => instagramParentForm(draft, confirmedTags),
    });

    // ------------------------------------------------------- details + archive
    const details = new Map<string, MediaDetails>();
    for (const mediaId of steps.publishedMediaIds) {
      details.set(mediaId, await fetchMediaDetails(deps.graph, `/${mediaId}`, "permalink,timestamp,caption,media_type,media_product_type", warn));
    }
    const primaryMediaId = steps.publishedMediaIds[0] ?? null;
    const publishedAt = (primaryMediaId === null ? null : details.get(primaryMediaId)?.publishedAt) ?? nowFn().toISOString();
    try {
      await writeArchiveFeedback(deps.graph, repo, deps, {
        draft, images, format,
        mediaIds: steps.publishedMediaIds,
        details, publishedAt, warn,
      });
    } catch (error) {
      warn(`archive feedback incomplete: ${errorMessage(error)}`);
      steps.archive = "partial";
      persistSteps();
    }

    reachedPublishPhase = true;
    await cleanupSession();
    return finish(warnings.length > 0 ? "published_with_warnings" : "published", {
      mediaId: primaryMediaId,
      permalink: primaryMediaId === null ? null : details.get(primaryMediaId)?.permalink ?? null,
      publishedAt,
    });
  } catch (error) {
    if (error instanceof BusinessFailure) return finish("failed", { error: error.message });
    if (error instanceof UnknownOutcome) return finish("status_unknown", { error: error.message });
    throw error;
  } finally {
    // Safety net for hook-thrown "crashes": stop is idempotent, so a normal
    // cleanup above makes this a no-op. Only the current owner can release.
    try {
      await cleanupSession();
    } catch {
      // Never mask a propagated conflict/crash with a teardown error.
    }
    repo.releaseJobLease(jobId, owner);
  }
}

/**
 * Reconcile a `status_unknown` job with Meta. Only `status_code` is read:
 * Meta reports a published container with the container's own id, so no media
 * id can be recovered from the API. PUBLISHED therefore stays status_unknown
 * with a warning unless steps already recorded a media id. ERROR/EXPIRED
 * becomes failed; IN_PROGRESS stays unknown. Never sends media_publish.
 */
export async function reconcilePublishJob(jobId: string, deps: PublishDeps): Promise<PublishJob> {
  const repo = deps.repo;
  let job = repo.getJob(jobId);
  if (job.state === "stopped" || job.state === "manual_finish" || job.state === "missed") {
    throw new AppError(ERROR_CODES.conflict, `job is ${job.state}; it cannot be reconciled`, { jobId });
  }
  if (job.state !== "status_unknown") return job;

  const steps = loadStepsFromJson(job.stepsJson);
  const warnings = parseWarnings(job.warningsJson);
  const warn = (message: string): void => { warnings.push(sanitize(message)); };
  const originalError = job.error;
  const finish = (
    state: string,
    extra: { mediaId?: string | null; permalink?: string | null; publishedAt?: string | null; error?: string | null } = {},
  ): PublishJob => {
    job = repo.updateJob(jobId, {
      state,
      warningsJson: JSON.stringify(unique(warnings)),
      stepsJson: JSON.stringify(steps),
      mediaId: extra.mediaId === undefined ? job.mediaId : extra.mediaId,
      permalink: extra.permalink === undefined ? job.permalink : extra.permalink,
      publishedAt: extra.publishedAt === undefined ? job.publishedAt : extra.publishedAt,
      error: extra.error === undefined ? null : extra.error,
    });
    return job;
  };
  const nowFn = deps.now ?? (() => new Date());

  interface Pending { containerId: string }
  const pending: Pending[] = [];
  const parent = steps.containers.parent;
  if (parent !== null && job.mediaId === null && steps.publishedMediaIds.length === 0) {
    pending.push({ containerId: parent });
  }
  for (const page of steps.containers.pages) {
    if (page.mediaId === undefined) pending.push({ containerId: page.containerId });
  }

  for (const entry of pending) {
    let status: string | undefined;
    try {
      const page = await deps.graph.get(`/${entry.containerId}`, { fields: "status_code" });
      status = findField(page, "status_code");
    } catch (error) {
      warn(`reconcile status check failed: ${errorMessage(error)}`);
      return finish("status_unknown", { error: originalError });
    }
    if (status === "ERROR" || status === "EXPIRED") {
      return finish("failed", { error: `container ${entry.containerId} ended in ${status}` });
    }
    if (status !== "PUBLISHED") continue; // IN_PROGRESS / unknown variant: stay unknown
    warn("container reports PUBLISHED but media id cannot be recovered via API; check in Meta app");
  }

  const allResolved = steps.containers.pages.every((page) => page.mediaId !== undefined) &&
    (parent === null || job.mediaId !== null || steps.publishedMediaIds.length > 0);
  if (!allResolved) return finish("status_unknown", { error: originalError });

  const draft = repo.getDraft(job.draftId);
  const images = repo.listDraftImages(job.draftId)
    .filter((image) => image.role === "main")
    .sort((a, b) => a.position - b.position);
  const details = new Map<string, MediaDetails>();
  for (const mediaId of steps.publishedMediaIds) {
    details.set(mediaId, await fetchMediaDetails(deps.graph, `/${mediaId}`, "permalink,timestamp,caption,media_type,media_product_type", warn));
  }
  const primary = steps.publishedMediaIds[0] ?? job.mediaId;
  const publishedAt = (primary === null ? null : details.get(primary)?.publishedAt) ?? nowFn().toISOString();
  try {
    await writeArchiveFeedback(deps.graph, repo, deps, {
      draft, images, format: draft.format,
      mediaIds: steps.publishedMediaIds,
      details, publishedAt, warn,
    });
  } catch (error) {
    warn(`archive feedback incomplete: ${errorMessage(error)}`);
    steps.archive = "partial";
  }
  return finish(warnings.length > 0 ? "published_with_warnings" : "published", {
    mediaId: primary,
    permalink: primary === null ? null : details.get(primary)?.permalink ?? null,
    publishedAt,
  });
}
