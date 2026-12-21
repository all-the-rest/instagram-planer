/**
 * Publish-target pipeline (#29 increment 2): one delivery target at a time.
 *
 * Order is part of the contract:
 *  1. approval verification and binding checks happen BEFORE any lease or
 *     Graph call (security review of increment 1);
 *  2. the lease is acquired with the store's compare-and-set;
 *  3. export/hash/gate/rights re-evaluate the CURRENT state – an approval is
 *     never trusted alone;
 *  4. an intent is persisted before every publish POST (attempt flag);
 *     container ids are persisted after their creation POST, so a crash can
 *     leave an orphan container but never a blind second publish.
 *
 * Business failures persist `failed`, ambiguous outcomes persist
 * `needs_reconcile` and are never retried automatically. Precondition, lease
 * and state conflicts throw AppError.
 *
 * Platform scope: Instagram (feed, carousel, story) and Facebook Page (single
 * photo feed post). Everything else fails closed with an explicit message.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { approvalPayload, verifyApproval } from "../approval/approve.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import type { PublishLimits } from "../export/offline.ts";
import type { PublishTarget, Repository } from "../store/repository.ts";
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
  preparePublishMedia,
  publishInstagramMedia,
  sanitize,
  unique,
  unknownOutcome,
  UnknownOutcome,
  type InstagramProgress,
} from "./media.ts";

const LEASE_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MAX_POLL_MS = 300_000;

export interface TargetPublishDeps {
  repo: Repository;
  config: AppConfig;
  /** Graph client for a target: system-user token (Instagram) or Page token. */
  graphFor: (target: PublishTarget) => GraphClient | Promise<GraphClient>;
  tunnelProvider: TunnelProvider;
  /** Test-only override (node test runner only): `inProcess: true` keeps the listener in this process. */
  sessionOptions?: { inProcess?: boolean } | undefined;
  /** Test-only seam (node test runner only); defaults to the image child via startImageJobSession. */
  startSession?: typeof startImageJobSession | undefined;
  now?: (() => Date) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  pollIntervalMs?: number | undefined;
  maxPollMs?: number | undefined;
  leaseMs?: number | undefined;
  leaseOwner?: string | undefined;
  limits?: PublishLimits | undefined;
  hooks?: { afterStep?: ((step: string) => void | Promise<void>) | undefined } | undefined;
  /**
   * Host-supplied source revalidation (#33). Runs before any graph call or
   * image session; the plugin/profile stay in the host closure. A rejecting
   * result parks the target as failed instead of publishing.
   */
  revalidateDraft?: ((draftId: string) => { ok: true } | { ok: false; message: string }) | undefined;
}

/**
 * Run (or resume) one publish target.
 * - `published` is an idempotent no-op;
 * - `needs_reconcile` refuses to run until a human resolved it;
 * - terminal `cancelled`/`missed` cannot be resumed;
 * - `planned` has no approval yet.
 */
export async function runPublishTarget(targetId: string, deps: TargetPublishDeps): Promise<PublishTarget> {
  assertTestOnlySessionOverrides(deps);
  const repo = deps.repo;
  let target = repo.getPublishTarget(targetId);

  if (target.state === "published") return target;
  if (target.state === "needs_reconcile") {
    throw new AppError(ERROR_CODES.conflict, "target outcome is unknown; reconcile before publishing", { targetId });
  }
  if (target.state === "cancelled" || target.state === "missed") {
    throw new AppError(ERROR_CODES.conflict, `target is ${target.state}; it cannot be resumed`, { targetId });
  }
  if (target.state !== "approved" && target.state !== "publishing" && target.state !== "failed") {
    throw new AppError(ERROR_CODES.conflict, `target is ${target.state}; it is not runnable`, { targetId });
  }

  const nowFn = deps.now ?? (() => new Date());
  const sleepFn = deps.sleep ?? (async (ms: number): Promise<void> => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
  });
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollMs = deps.maxPollMs ?? DEFAULT_MAX_POLL_MS;
  const leaseMs = deps.leaseMs ?? LEASE_MS;
  const owner = deps.leaseOwner ?? newPrefixedId("lease");
  const warnMessages: string[] = [];
  const warn = (message: string): void => {
    warnMessages.push(sanitize(message));
  };

  // ------------------------------------------- approval BEFORE lease or graph
  const draft = repo.getDraft(target.draftId);
  const approval = ((): ReturnType<Repository["getApproval"]> | null => {
    if (target.approvalId === null) return null;
    try {
      return repo.getApproval(target.approvalId);
    } catch {
      return null;
    }
  })();
  if (approval === null) {
    // Never overwrite a concurrent publisher's state: parking is lease-aware.
    const parked = repo.parkPublishTarget(targetId, "failed", "target has no readable approval");
    if (parked === null) {
      throw new AppError(ERROR_CODES.conflict, "target is owned by another publisher or already settled", { targetId });
    }
    return parked;
  }
  const verification = verifyApproval(repo, deps.config, approval.id);
  if (!verification.ok) {
    const message = sanitize(`approval verification failed: ${verification.reasons[0] ?? "unknown reason"}`);
    const parked = repo.parkPublishTarget(targetId, "failed", message);
    if (parked === null) {
      throw new AppError(ERROR_CODES.conflict, "target is owned by another publisher or already settled", { targetId });
    }
    return parked;
  }
  if (approval.draftId !== target.draftId) {
    throw new AppError(ERROR_CODES.conflict, "approval belongs to a different draft", { targetId });
  }
  if (approval.revision !== target.approvedRevision || draft.revision !== target.approvedRevision) {
    throw new AppError(ERROR_CODES.conflict, "approval revision does not match the target draft", { targetId });
  }
  if (draft.approvedRevision !== target.approvedRevision) {
    throw new AppError(ERROR_CODES.conflict, "target revision is not the draft's approved revision", { targetId });
  }
  if (approval.accountId !== null && approval.accountId !== target.accountId) {
    throw new AppError(ERROR_CODES.conflict, "approval account does not match the target account", { targetId });
  }
  if (draft.accountId !== null && draft.accountId !== target.accountId) {
    throw new AppError(ERROR_CODES.conflict, "draft account does not match the target account", { targetId });
  }
  // Source revalidation before any graph call or image session (#33). A
  // throwing host hook is a hold, never a silent skip.
  if (deps.revalidateDraft) {
    let verdict: { ok: true } | { ok: false; message: string };
    try {
      verdict = deps.revalidateDraft(draft.id);
    } catch (error) {
      verdict = { ok: false, message: `source revalidation unreadable: ${errorMessage(error)}` };
    }
    if (!verdict.ok) {
      const parked = repo.parkPublishTarget(targetId, "failed", sanitize(`source_revalidation_blocked: ${verdict.message}`));
      if (parked === null) {
        throw new AppError(ERROR_CODES.conflict, "target is owned by another publisher or already settled", { targetId });
      }
      return parked;
    }
  }
  if (JSON.stringify(approval.mediaHashes) !== JSON.stringify(parseStringArray(target.mediaHashesJson))) {
    throw new AppError(ERROR_CODES.conflict, "approval media does not match the target media", { targetId });
  }
  // The approval binds the schedule: a target may never run earlier. A NULL
  // due time is fine: the scheduler treats the schedule as the due instant.
  if (approval.scheduleUtc !== null && target.dueAt !== null &&
      Date.parse(target.dueAt) < Date.parse(approval.scheduleUtc)) {
    throw new AppError(ERROR_CODES.conflict, "target due time is earlier than the approved schedule", { targetId });
  }

  if (!repo.acquirePublishTargetLease(targetId, owner, leaseMs)) {
    throw new AppError(ERROR_CODES.conflict, "target is leased by another publishing process", { targetId });
  }

  let session: ImageJobSession | undefined;
  let sessionStopped = false;
  const renew = (): void => {
    if (!repo.renewPublishTargetLease(targetId, owner, leaseMs)) {
      throw new AppError(ERROR_CODES.conflict, "publish lease was lost", { targetId });
    }
  };
  // The lease adapter exists before the first write or external call: quota
  // numbers, precheck and container ids are persisted under it from the start.
  const progress: InstagramProgress = {
    renew,
    fresh: () => loadStepsFromJson(repo.getPublishTarget(targetId).stepsJson),
    persist: (steps) => {
      if (!repo.updatePublishTargetProgress(targetId, owner, JSON.stringify(steps))) {
        throw new AppError(ERROR_CODES.conflict, "publish progress could not be persisted (lease lost)", { targetId });
      }
    },
    recordedMediaId: () => repo.getPublishTarget(targetId).postId,
    // Read-check-write in one store transaction under the lease CAS.
    claim: (flag) => repo.claimPublishTargetAttempt(targetId, owner, flag),
  };
  /** Collected warnings and the precheck marker ride along with the next lease-fenced write. */
  const withWarnings = (state: "published" | "failed" | "needs_reconcile"): { stepsJson?: string } => {
    const steps = progress.fresh();
    const before = JSON.stringify(steps);
    if (state !== "published" && steps.precheck === "pending") steps.precheck = "failed";
    steps.warnings = unique([...steps.warnings, ...warnMessages]);
    return JSON.stringify(steps) === before ? {} : { stepsJson: JSON.stringify(steps) };
  };
  const stopSession = async (): Promise<void> => {
    if (session === undefined || sessionStopped) return;
    sessionStopped = true;
    try {
      await session.stop();
    } catch (error) {
      warn(`session cleanup failed: ${errorMessage(error)}`);
    }
  };
  /**
   * Terminal writes are lease-fenced (the owner is the fencing token): a
   * stale runner can never overwrite a newer owner's state. Warnings and the
   * session cleanup are folded in before the write.
   */
  const settle = async (
    state: "published" | "failed" | "needs_reconcile",
    patch: { postId?: string | null; permalink?: string | null; publishedAt?: string | null; lastError?: string | null } = {},
  ): Promise<PublishTarget> => {
    await stopSession();
    return repo.setPublishTargetState(targetId, state, { ...patch, ...withWarnings(state) }, { leaseOwner: owner });
  };

  try {
    target = repo.setPublishTargetState(targetId, "publishing", {
      attempts: target.attempts + 1,
      lastError: null,
    }, { leaseOwner: owner });
    const payload = approvalPayload(approval);

    // Path building must never turn an operator-set id into an absolute URL
    // (the bearer token would follow it to another host).
    if (!/^\d+$/.test(target.targetExternalId)) {
      fail("target external id is not a numeric Meta id");
    }

    // A caption override is not covered by the signed payload: fail closed
    // until overrides get their own approval binding.
    if (target.captionOverride !== null && target.captionOverride !== draft.caption) {
      fail("caption override is not covered by the approval; approve the draft caption instead");
    }

    // Shared with the job pipeline: export, hash binding, gate and rights.
    const prepared = preparePublishMedia({
      repo, config: deps.config, draft, approval, payload,
      rowMediaHashes: parseStringArray(target.mediaHashesJson),
      ...(deps.limits === undefined ? {} : { limits: deps.limits }),
      now: nowFn(),
      warn,
    });
    const images = prepared.images;
    const confirmedTags = prepared.confirmedTags;
    const precheckSteps = progress.fresh();
    precheckSteps.precheck = "ok";
    progress.persist(precheckSteps);
    if (draft.format === "reel") fail("unsupported_format: reels are not supported by the publish pipeline");
    if (target.platform !== "instagram" && target.platform !== "facebook_page") {
      fail(`unsupported platform: ${String(target.platform)}`);
    }
    if (target.platform === "facebook_page" && draft.format !== "feed") {
      fail(`facebook_page supports feed posts in this increment; ${draft.format} is not implemented`);
    }

    // No target equivalent of manual_finish (ADR): it parks as failed with
    // an explicit message so a human finishes it outside the pipeline.
    if (prepared.manualFinish && draft.format === "story") {
      return await settle("failed", {
        lastError: "story requires manual finish (stickers); not auto-published",
      });
    }

    const graph = await (async (): Promise<GraphClient> => {
      try {
        return await deps.graphFor(target);
      } catch (error) {
        // A missing Page token or network error is a clear pre-publish
        // failure: map it as failed instead of leaving the row publishing.
        return fail(`graph client unavailable: ${errorMessage(error)}`);
      }
    })();

    if (target.platform === "instagram") {
      await checkPublishingQuota({
        graph,
        igUserId: target.targetExternalId,
        warn,
        persist: (quota) => {
          const steps = progress.fresh();
          steps.quota = quota;
          progress.persist(steps);
        },
      });
    }

    // --------------------------------------------------------------- session
    const bytes = prepared.exported.files.map((name) => readExported(prepared.exported.dir, name));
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

    const hook = async (step: string): Promise<void> => {
      await deps.hooks?.afterStep?.(step);
    };

    if (target.platform === "instagram") {
      await publishInstagramMedia({
        graph,
        igUserId: target.targetExternalId,
        format: draft.format,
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

      const steps = loadStepsFromJson(repo.getPublishTarget(targetId).stepsJson);
      const mediaId = steps.publishedMediaIds[0] ?? repo.getPublishTarget(targetId).postId;
      if (mediaId === undefined || mediaId === null) {
        unknownOutcome("publish finished without a recorded media id");
      }
      const details = await fetchMediaDetails(graph, `/${mediaId}`, "permalink,timestamp", warn);
      return await settle("published", {
        postId: mediaId,
        permalink: details.permalink,
        publishedAt: details.publishedAt ?? nowFn().toISOString(),
      });
    }

    // ------------------------------------------------------- Facebook Page
    if (urls.length !== 1) fail("facebook_page feed publishing needs exactly one image");
    const imageUrl = urls[0];
    if (imageUrl === undefined) fail("no image url for facebook photo");
    renew();
    if (!progress.claim("facebook:photo")) {
      unknownOutcome("a facebook photo post was already attempted for this target but no post id is recorded");
    }
    let response: Record<string, unknown>;
    try {
      response = await graph.post(`/${target.targetExternalId}/photos`, {
        url: imageUrl,
        ...(draft.caption === "" ? {} : { caption: draft.caption }),
        published: "true",
      });
    } catch (error) {
      unknownOutcome(`facebook photo post was attempted but the outcome is unknown: ${errorMessage(error)}`);
    }
    collectResponseWarnings(response, warn);
    const postId = findField(response, "post_id") ?? findField(response, "id");
    if (postId === undefined) unknownOutcome("facebook photo post returned no id");
    const details = await fetchMediaDetails(graph, `/${postId}`, "permalink_url,created_time", warn);
    return await settle("published", {
      postId,
      permalink: details.permalink,
      publishedAt: details.publishedAt ?? nowFn().toISOString(),
    });
  } catch (error) {
    if (error instanceof BusinessFailure) {
      return await settle("failed", { lastError: error.message });
    }
    if (error instanceof UnknownOutcome) {
      return await settle("needs_reconcile", { lastError: error.message });
    }
    throw error;
  } finally {
    await stopSession();
    repo.releasePublishTargetLease(targetId, owner);
  }
}

/** Read one exported derivative; a missing file is a business failure. */
function readExported(dir: string, name: string): Buffer {
  try {
    return readFileSync(join(dir, name));
  } catch (error) {
    return fail(`exported media unreadable: ${errorMessage(error)}`);
  }
}
