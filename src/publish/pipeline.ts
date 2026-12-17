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
 * Persistent progress has ONE shape, stored verbatim in jobs.steps_json:
 * {
 *   precheck: string,                       // "pending" | "ok" | failure marker
 *   quota: { total, usage } | "unavailable",
 *   containers: {
 *     children: string[],                   // carousel child container ids, draft order
 *     parent: string | null,                // feed container OR carousel parent (created LAST)
 *     pages: { index, containerId, mediaId? }[]  // story only, draft order
 *   },
 *   publishedMediaIds: string[],            // feed/carousel: [parent]; story: one per page
 *   publishAttempts: Record<string, boolean>, // CAS flags: parent container id or "story:<index>"
 *   archive: "ok" | "partial",
 *   cleanup: "pending" | "ok"
 * }
 * Carousel children are created first and the parent is created last; the
 * parent's `children` form field is the ordered child CONTAINER ids.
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
import type { GraphClient, GraphPage } from "../archive/meta-graph.ts";
import { DEFAULT_PUBLISH_LIMITS, evaluateDraftRights, exportDraft, type PublishLimits } from "../export/offline.ts";
import type { Classification, EligibilityDecision } from "../policy/contract.ts";
import { evaluatePublishGate, type PersonTag, type PostView, type YellowConfirmation } from "../policy/gate.ts";
import { acknowledgedBlockers } from "../policy/rights.ts";
import { PUBLISH_JOB_STATES } from "../store/repository.ts";
import type { Draft, DraftFormat, DraftImage, PublishJob, PublishJobState, Repository } from "../store/repository.ts";
import { startImageJobSession, type ImageJobSession } from "../transport/image-session.ts";
import type { TunnelProvider } from "../transport/tunnel.ts";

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
  sessionOptions?: { inProcess?: boolean } | undefined;
  now?: (() => Date) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  pollIntervalMs?: number | undefined;
  maxPollMs?: number | undefined;
  /** Lease duration; renewed on every poll iteration and before every POST. */
  leaseMs?: number | undefined;
  limits?: PublishLimits | undefined;
  leaseOwner?: string | undefined;
  hooks?: PublishHooks | undefined;
}

export interface StoryPageProgress {
  index: number;
  containerId: string;
  mediaId?: string;
}

export interface PublishSteps {
  precheck: string;
  quota: { total: number; usage: number } | "unavailable";
  containers: {
    children: string[];
    parent: string | null;
    pages: StoryPageProgress[];
  };
  publishedMediaIds: string[];
  publishAttempts: Record<string, boolean>;
  archive: "ok" | "partial";
  cleanup: "pending" | "ok";
}

function emptySteps(): PublishSteps {
  return {
    precheck: "pending",
    quota: "unavailable",
    containers: { children: [], parent: null, pages: [] },
    publishedMediaIds: [],
    publishAttempts: {},
    archive: "ok",
    cleanup: "pending",
  };
}

function loadSteps(job: PublishJob): PublishSteps {
  try {
    const parsed = JSON.parse(job.stepsJson) as Partial<PublishSteps> | null;
    if (parsed === null || typeof parsed !== "object") return emptySteps();
    const base = emptySteps();
    return {
      ...base,
      ...parsed,
      containers: { ...base.containers, ...(parsed.containers ?? {}) },
      publishAttempts: { ...base.publishAttempts, ...(parsed.publishAttempts ?? {}) },
    };
  } catch {
    return emptySteps();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** Strip URLs and bearer tokens defensively; graph errors are already generic. */
function sanitize(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"',;)\]]+/giu, "[url]")
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function parseWarnings(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** Defensive field lookup: top level or any entry of `data`, string or number. */
function findField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value[key];
  if (typeof direct === "string" || typeof direct === "number") return String(direct);
  const data = value["data"];
  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findField(item, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

class BusinessFailure extends Error {}
class UnknownOutcome extends Error {}

/** Module-level `never` declarations so TS narrows after these calls. */
function fail(message: string): never {
  throw new BusinessFailure(sanitize(message));
}
function unknownOutcome(message: string): never {
  throw new UnknownOutcome(sanitize(message));
}

type PollResult = "finished" | "published" | "failed" | "timeout";
interface MediaDetails {
  permalink: string | null;
  publishedAt: string | null;
}

async function fetchMediaDetails(
  graph: GraphClient,
  mediaId: string,
  warn: (message: string) => void,
): Promise<MediaDetails> {
  try {
    // Best effort: a live post without caption/tags stays live; never repost.
    const page = await graph.get(`/${mediaId}`, {
      fields: "permalink,timestamp,caption,media_type,media_product_type",
    });
    collectResponseWarnings(page, warn);
    return {
      permalink: findField(page, "permalink") ?? null,
      publishedAt: findField(page, "timestamp") ?? null,
    };
  } catch (error) {
    warn(`media details unavailable: ${errorMessage(error)}`);
    return { permalink: null, publishedAt: null };
  }
}

/** Response warnings/config_issue may sit at the top level or in data[0]. */
function collectResponseWarnings(response: unknown, warn: (message: string) => void): void {
  const candidates: unknown[] = [];
  if (isRecord(response)) {
    candidates.push(response);
    if (Array.isArray(response["data"])) candidates.push(...response["data"]);
  }
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const warnings = candidate["warnings"];
    if (typeof warnings === "string") warn(warnings);
    else if (Array.isArray(warnings)) {
      for (const item of warnings) warn(typeof item === "string" ? item : JSON.stringify(item));
    }
    const issue = candidate["config_issue"];
    if (issue !== undefined && issue !== null) {
      warn(`config_issue: ${typeof issue === "string" ? issue : JSON.stringify(issue)}`);
    }
  }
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
  const steps = loadSteps(job);
  const nowFn = deps.now ?? (() => new Date());
  const sleepFn = deps.sleep ?? (async (ms: number): Promise<void> => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
  });
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollMs = deps.maxPollMs ?? DEFAULT_MAX_POLL_MS;

  const warn = (message: string): void => { warnings.push(sanitize(message)); };
  const hook = async (step: string): Promise<void> => { await deps.hooks?.afterStep?.(step); };
  const collectWarnings = (response: unknown): void => collectResponseWarnings(response, warn);
  const renewLease = (): void => {
    if (!repo.renewJobLease(jobId, owner, leaseMs)) {
      throw new AppError(ERROR_CODES.conflict, "publish lease was lost", { jobId });
    }
  };
  /** Adopt DB state after a CAS claim or another runner's progress. */
  const adoptFresh = (fresh: PublishJob): void => {
    job = fresh;
    Object.assign(steps, loadSteps(fresh));
  };

  const persistSteps = (): PublishJob => {
    job = repo.updateJob(jobId, { stepsJson: JSON.stringify(steps) });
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
    });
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
    job = repo.updateJob(jobId, { state: "publishing", attempts: job.attempts + 1 });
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
    const images = repo.listDraftImages(job.draftId)
      .filter((image) => image.role === "main")
      .sort((a, b) => a.position - b.position);

    // ------------------------------------------------- export + hash + gate
    const exported = ((): ReturnType<typeof exportDraft> => {
      try {
        return exportDraft(
          repo, deps.config, job.draftId, deps.limits ?? DEFAULT_PUBLISH_LIMITS,
          payload.rightsAcknowledged === true ? { skipRightsCheck: true } : {},
        );
      } catch (error) {
        const problems = error instanceof AppError && Array.isArray(error.details["problems"])
          ? (error.details["problems"] as unknown[]).filter((item): item is string => typeof item === "string")
          : [];
        return fail(`precheck failed: ${problems.length > 0 ? problems.join("; ") : errorMessage(error)}`);
      }
    })();
    steps.precheck = "ok";
    persistSteps();

    const approvedHashes = approval.mediaHashes;
    const jobHashes = parseStringArray(job.mediaHashesJson);
    const manifestHashes = exported.manifest.files.map((file) => file.sha256);
    if (images.length > 0) {
      const unbound = approvedHashes.length === 0 || jobHashes.length === 0 ||
        approvedHashes.length !== images.length || jobHashes.length !== images.length ||
        approvedHashes.some((hash, index) => hash !== jobHashes[index]);
      if (unbound) fail("approval does not bind all media");
      if (manifestHashes.length !== images.length ||
          approvedHashes.some((hash, index) => hash !== manifestHashes[index])) {
        fail("media changed since approval");
      }
    }

    const assets = repo.draftPolicyAssets(job.draftId);
    const decisions: EligibilityDecision[] = assets.map((asset) => {
      const registered = repo.getAsset(asset.assetId);
      return {
        assetId: asset.assetId,
        classification: asset.classification as Classification,
        reasonCode: "approved-asset",
        policyVersion: registered.classificationVersion ?? "unknown",
        pluginId: "trusted-checker",
      };
    });
    const confirmedTags = repo.listPersonTags(job.draftId).filter((tag) => tag.confirmed);
    const post: PostView = {
      draftId: draft.id,
      revision: draft.revision,
      caption: draft.caption,
      altTexts: images.map((image) => image.altText),
      personTags: confirmedTags.map((tag): PersonTag => ({
        handle: tag.handle,
        role: tag.role as PersonTag["role"],
        ...(tag.assetId === null ? {} : { assetId: tag.assetId }),
      })),
    };
    // The only accepted yellow confirmation comes from the signed payload;
    // no caller-supplied boolean can satisfy the gate.
    const yellowConfirmation: YellowConfirmation | undefined = payload.yellow === null ? undefined : {
      confirmedAt: payload.createdAt,
      confirmedBy: "human",
      draftId: payload.draftId,
      revision: payload.revision,
      assetVersions: payload.yellow.assetVersions,
      statement: "no_depicted_person_named",
    };
    const gate = evaluatePublishGate({
      decisions,
      post,
      ...(yellowConfirmation === undefined ? {} : { yellowConfirmation }),
    });
    for (const warning of gate.warnings) warn(warning);
    if (!gate.allowed) {
      const blocker = gate.blockers[0];
      fail(`${blocker?.code ?? "gate_blocked"}: ${blocker?.message ?? "publish gate blocked the post"}`);
    }

    // Rights are re-evaluated at RUN time, not trusted from the approval: a
    // later denial or embargo blocks even a previously approved job. The
    // signed acknowledgement only covers `rights_unknown` (the operator took
    // responsibility that rights were cleared externally); it never bypasses
    // a recorded denial, restriction, embargo or missing use/external flag.
    // This happens before quota/tunnel/graph: a blocked job makes zero calls.
    const rights = evaluateDraftRights(repo, draft.id, "instagram", nowFn());
    for (const warning of rights.warnings) warn(warning);
    const rightsBlockers = acknowledgedBlockers(payload.rightsAcknowledged === true, rights.blockers);
    if (rightsBlockers.length > 0) {
      const blocker = rightsBlockers[0];
      fail(`${blocker?.code ?? "rights_blocked"}: ${blocker?.message ?? "usage rights not recorded"}`);
    }

    // A story that needs stickers is parked before any network/tunnel work.
    // The flag is stored for every format but only stories act on it: other
    // formats have no manual-finish step in the current publish flow.
    if (payload.manualFinish && draft.format === "story") {
      warn("story requires manual finish (stickers); not auto-published");
      return finish("manual_finish");
    }

    // ------------------------------------------------------ quota best effort
    // Real Meta responses put quota fields either at the top level or in
    // data[0]; findField() handles both. Any error is a warning, not a block.
    try {
      const quotaPage: GraphPage = await deps.graph.get(`/${deps.igUserId}/content_publishing_limit`, {
        fields: "quota_total,quota_usage",
      });
      const total = Number(findField(quotaPage, "quota_total") ?? Number.NaN);
      const usage = Number(findField(quotaPage, "quota_usage") ?? Number.NaN);
      if (!Number.isFinite(total) || !Number.isFinite(usage)) {
        warn("publishing quota unavailable");
      } else {
        steps.quota = { total, usage };
        persistSteps();
        if (usage >= total) fail("publishing quota exhausted");
      }
    } catch (error) {
      if (error instanceof BusinessFailure) throw error;
      warn("publishing quota unavailable");
    }

    const format = draft.format;
    if (format === "reel") fail("unsupported_format: reels are not supported by the publish pipeline");

    // --------------------------------------------------------------- session
    const bytes = exported.files.map((name) => readFileSync(join(exported.dir, name)));
    try {
      session = await startImageJobSession({
        images: bytes,
        provider: deps.tunnelProvider,
        inProcess: deps.sessionOptions?.inProcess ?? true,
        ttlMs: SESSION_TTL_MS,
      });
      await session.preflight();
    } catch (error) {
      fail(`temporary image preflight failed: ${errorMessage(error)}`);
    }
    const activeSession = session;
    if (activeSession === undefined) fail("temporary image preflight failed");
    const urls = activeSession.publicUrls;

    const createContainer = async (form: Record<string, string>): Promise<string> => {
      try {
        const response = await deps.graph.post(`/${deps.igUserId}/media`, form);
        collectWarnings(response);
        const id = findField(response, "id");
        if (id === undefined || id === "") fail("container create returned no id");
        return id;
      } catch (error) {
        if (error instanceof BusinessFailure) throw error;
        fail(`container create failed: ${errorMessage(error)}`);
      }
    };

    const pollOnce = async (containerId: string): Promise<string | undefined> => {
      try {
        const page = await deps.graph.get(`/${containerId}`, { fields: "status_code" });
        collectWarnings(page);
        return findField(page, "status_code");
      } catch (error) {
        fail(`container status check failed: ${errorMessage(error)}`);
      }
    };

    const pollUntilDone = async (containerId: string): Promise<PollResult> => {
      const deadline = nowFn().getTime() + maxPollMs;
      for (;;) {
        renewLease(); // a long poll must never outlive the exclusive lease
        const status = await pollOnce(containerId);
        if (status === "FINISHED") return "finished";
        if (status === "PUBLISHED") return "published";
        if (status === "ERROR" || status === "EXPIRED") return "failed";
        if (nowFn().getTime() >= deadline) return "timeout";
        await sleepFn(pollIntervalMs);
      }
    };

    const publishContainer = async (containerId: string): Promise<string> => {
      try {
        const response = await deps.graph.post(`/${deps.igUserId}/media_publish`, { creation_id: containerId });
        collectWarnings(response);
        const id = findField(response, "id");
        if (id === undefined || id === "") throw new Error("publish response without media id");
        return id;
      } catch (error) {
        unknownOutcome(`publish was attempted for container ${containerId} but the outcome is unknown: ${errorMessage(error)}`);
      }
    };

    /**
     * Feed/carousel parent guard: renew, re-read, skip on recorded media id,
     * then claim the CAS flag. No POST is sent unless this runner owns the flag.
     */
    const publishParent = async (containerId: string): Promise<string> => {
      renewLease();
      const fresh = repo.getJob(jobId);
      if (fresh.mediaId !== null) {
        adoptFresh(fresh);
        return fresh.mediaId;
      }
      if (!repo.claimStepFlag(jobId, `publishAttempts.${containerId}`)) {
        const after = repo.getJob(jobId);
        if (after.mediaId !== null) {
          adoptFresh(after);
          return after.mediaId;
        }
        unknownOutcome(`publish of container ${containerId} was attempted by another process but no media id is recorded`);
      }
      adoptFresh(repo.getJob(jobId)); // keep the claimed flag in local steps
      return publishContainer(containerId);
    };

    /** Same guard per story page; completed pages are never resent. */
    const publishStoryPage = async (index: number, containerId: string): Promise<string> => {
      renewLease();
      const fresh = repo.getJob(jobId);
      const freshPage = loadSteps(fresh).containers.pages.find((page) => page.index === index);
      if (freshPage?.mediaId !== undefined) {
        adoptFresh(fresh);
        return freshPage.mediaId;
      }
      if (!repo.claimStepFlag(jobId, `publishAttempts.story:${index}`)) {
        const after = repo.getJob(jobId);
        const afterPage = loadSteps(after).containers.pages.find((page) => page.index === index);
        if (afterPage?.mediaId !== undefined) {
          adoptFresh(after);
          return afterPage.mediaId;
        }
        unknownOutcome(`story page ${index} publish was attempted by another process but no media id is recorded`);
      }
      adoptFresh(repo.getJob(jobId));
      return publishContainer(containerId);
    };

    const finishContainer = async (result: PollResult, containerId: string, label: string): Promise<void> => {
      if (result === "failed") fail(`${label} container ${containerId} ended in ERROR or EXPIRED`);
      if (result === "timeout") unknownOutcome(`${label} container ${containerId} status unknown after polling timeout`);
      if (result === "published") unknownOutcome(`${label} container ${containerId} already published; media id unknown`);
    };

    const imageTagForm = (index: number): Record<string, string> => {
      const assetId = images[index]?.assetId;
      const tagged = assetId === undefined ? [] : confirmedTags.filter(
        (tag) => tag.role === "image_tag" && tag.assetId === assetId && tag.x !== null && tag.y !== null,
      );
      if (tagged.length === 0) return {};
      return {
        user_tags: JSON.stringify(tagged.map((tag) => ({ username: tag.handle, x: tag.x, y: tag.y }))),
      };
    };
    const collaboratorForm = (): Record<string, string> => {
      const collaborators = confirmedTags.filter((tag) => tag.role === "collaborator");
      return collaborators.length === 0 ? {} : { collaborators: JSON.stringify(collaborators.map((tag) => tag.handle)) };
    };
    const captionForm = (): Record<string, string> => (draft.caption === "" ? {} : { caption: draft.caption });

    // -------------------------------------------------------------- containers
    if (format === "feed") {
      const imageUrl = urls[0];
      if (imageUrl === undefined) fail("no image url for feed post");
      if (steps.containers.parent === null) {
        const form: Record<string, string> = {
          image_url: imageUrl,
          ...captionForm(),
          ...(images[0]?.altText ? { alt_text: images[0].altText } : {}),
          ...imageTagForm(0),
          ...collaboratorForm(),
        };
        steps.containers.parent = await createContainer(form);
        persistSteps();
        await hook("container:0");
      }
      const parent = steps.containers.parent;
      await finishContainer(await pollUntilDone(parent), parent, "feed");
      const mediaId = await publishParent(parent);
      if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
      persistSteps();
    } else if (format === "carousel") {
      for (let index = 0; index < urls.length; index++) {
        if (index < steps.containers.children.length) continue; // never recreate on resume
        const imageUrl = urls[index];
        const image = images[index];
        if (imageUrl === undefined) fail(`no image url for carousel image ${index}`);
        const form: Record<string, string> = {
          image_url: imageUrl,
          is_carousel_item: "true",
          ...(image?.altText ? { alt_text: image.altText } : {}),
          ...imageTagForm(index),
        };
        const childId = await createContainer(form);
        steps.containers.children.push(childId);
        persistSteps();
        await hook(`container:${index}`);
      }
      if (steps.containers.parent === null) {
        const form: Record<string, string> = {
          media_type: "CAROUSEL",
          children: steps.containers.children.join(","),
          ...captionForm(),
          ...collaboratorForm(),
        };
        steps.containers.parent = await createContainer(form);
        persistSteps();
        await hook(`container:${urls.length}`);
      }
      const parent = steps.containers.parent;
      await finishContainer(await pollUntilDone(parent), parent, "carousel");
      const mediaId = await publishParent(parent);
      if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
      persistSteps();
    } else if (format === "story") {
      for (let index = 0; index < urls.length; index++) {
        let page = steps.containers.pages.find((entry) => entry.index === index);
        if (page === undefined) {
          const imageUrl = urls[index];
          if (imageUrl === undefined) fail(`no image url for story page ${index}`);
          const containerId = await createContainer({ media_type: "STORIES", image_url: imageUrl });
          page = { index, containerId };
          steps.containers.pages.push(page);
          persistSteps();
          await hook(`container:${index}`);
        }
        if (page.mediaId !== undefined) continue; // successful pages are never resent
        const result = await pollUntilDone(page.containerId);
        await finishContainer(result, page.containerId, `story page ${index}`);
        const mediaId = await publishStoryPage(index, page.containerId);
        // publishStoryPage adopts fresh DB steps (CAS flag); re-find the page
        // in the current steps object instead of mutating a stale reference.
        const currentPage = steps.containers.pages.find((entry) => entry.index === index);
        if (currentPage !== undefined) currentPage.mediaId = mediaId;
        if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
        persistSteps();
      }
    }

    // ------------------------------------------------------- details + archive
    const details = new Map<string, MediaDetails>();
    for (const mediaId of steps.publishedMediaIds) {
      details.set(mediaId, await fetchMediaDetails(deps.graph, mediaId, warn));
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

  const steps = loadSteps(job);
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
    details.set(mediaId, await fetchMediaDetails(deps.graph, mediaId, warn));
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
