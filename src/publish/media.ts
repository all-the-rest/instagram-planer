/**
 * Shared publishing primitives used by the job and target pipelines.
 *
 * The persisted progress shape lives in `store/publish-steps.ts` (the store
 * owns the contract and re-exports it through this module for the pipelines).
 * The container phase never talks to the database: each pipeline supplies its
 * persistence adapter. The shared preconditions do receive the repository as
 * an input, and the Graph client is passed in per call.
 */

import type { GraphClient } from "../archive/meta-graph.ts";
import type { ApprovalPayload } from "../approval/approve.ts";
import type { AppConfig } from "../core/config.ts";
import { AppError } from "../core/errors.ts";
import { DEFAULT_PUBLISH_LIMITS, evaluateDraftRights, exportDraft, type PublishLimits } from "../export/offline.ts";
import type { Classification, EligibilityDecision } from "../policy/contract.ts";
import { evaluatePublishGate, type PersonTag, type PostView, type YellowConfirmation } from "../policy/gate.ts";
import { acknowledgedBlockers } from "../policy/rights.ts";
import type { Approval, Draft, DraftImage, Repository } from "../store/repository.ts";
import {
  emptySteps, isRecord, loadStepsFromJson,
  type PublishSteps, type StoryPageProgress,
} from "../store/publish-steps.ts";

export { emptySteps, hasPublishedEvidence, isRecord, loadStepsFromJson } from "../store/publish-steps.ts";
export type { PublishSteps, StoryPageProgress } from "../store/publish-steps.ts";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** Strip URLs and bearer tokens defensively; graph errors are already generic. */
export function sanitize(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"',;)\]]+/giu, "[url]")
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

export function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function parseWarnings(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** Defensive field lookup: top level or any entry of `data`, string or number. */
export function findField(value: unknown, key: string): string | undefined {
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

/** Response warnings/config_issue may sit at the top level or in data[0]. */
export function collectResponseWarnings(response: unknown, warn: (message: string) => void): void {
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

export interface PreparePublishInput {
  repo: Repository;
  config: AppConfig;
  draft: Draft;
  approval: Approval;
  payload: ApprovalPayload;
  /** Media hashes recorded on the executing row (job or target). */
  rowMediaHashes: string[];
  limits?: PublishLimits | undefined;
  now: Date;
  warn: (message: string) => void;
}

export interface PreparedPublish {
  images: DraftImage[];
  exported: ReturnType<typeof exportDraft>;
  confirmedTags: ReturnType<Repository["listPersonTags"]>;
  /** A story needing stickers: the caller decides its state mapping. */
  manualFinish: boolean;
}

/**
 * Run-time content preconditions shared by both pipelines: export, media-hash
 * binding (approval ↔ executing row ↔ manifest), policy gate and rights.
 * Approval/draft/account identity checks stay in the pipelines because their
 * timing (before or after the lease) and identity differ.
 */
export function preparePublishMedia(input: PreparePublishInput): PreparedPublish {
  const { repo, config, draft, approval, payload, rowMediaHashes, warn } = input;
  const images = repo.listDraftImages(draft.id)
    .filter((image) => image.role === "main")
    .sort((a, b) => a.position - b.position);

  const exported = ((): ReturnType<typeof exportDraft> => {
    try {
      return exportDraft(
        repo, config, draft.id, input.limits ?? DEFAULT_PUBLISH_LIMITS,
        payload.rightsAcknowledged === true ? { skipRightsCheck: true } : {},
      );
    } catch (error) {
      const problems = error instanceof AppError && Array.isArray(error.details["problems"])
        ? (error.details["problems"] as unknown[]).filter((item): item is string => typeof item === "string")
        : [];
      return fail(`precheck failed: ${problems.length > 0 ? problems.join("; ") : errorMessage(error)}`);
    }
  })();

  const approvedHashes = approval.mediaHashes;
  const manifestHashes = exported.manifest.files.map((file) => file.sha256);
  if (images.length > 0) {
    const unbound = approvedHashes.length === 0 || rowMediaHashes.length === 0 ||
      approvedHashes.length !== images.length || rowMediaHashes.length !== images.length ||
      approvedHashes.some((hash, index) => hash !== rowMediaHashes[index]);
    if (unbound) fail("approval does not bind all media");
    if (manifestHashes.length !== images.length ||
        approvedHashes.some((hash, index) => hash !== manifestHashes[index])) {
      fail("media changed since approval");
    }
  }

  const assets = repo.draftPolicyAssets(draft.id);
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
  const confirmedTags = repo.listPersonTags(draft.id).filter((tag) => tag.confirmed);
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

  // Rights are re-evaluated at run time, never trusted from the approval. The
  // rights model has one social use case, so every platform uses it.
  const rights = evaluateDraftRights(repo, draft.id, "instagram", input.now);
  for (const warning of rights.warnings) warn(warning);
  const rightsBlockers = acknowledgedBlockers(payload.rightsAcknowledged === true, rights.blockers);
  if (rightsBlockers.length > 0) {
    const blocker = rightsBlockers[0];
    fail(`${blocker?.code ?? "rights_blocked"}: ${blocker?.message ?? "usage rights not recorded"}`);
  }

  return { images, exported, confirmedTags, manualFinish: payload.manualFinish === true };
}

export class BusinessFailure extends Error {}
export class UnknownOutcome extends Error {}

/** Module-level `never` declarations so TS narrows after these calls. */
export function fail(message: string): never {
  throw new BusinessFailure(sanitize(message));
}
export function unknownOutcome(message: string): never {
  throw new UnknownOutcome(sanitize(message));
}

/**
 * Best-effort Instagram publishing quota read. A Graph/network error is a
 * warning, never a block; an exhausted quota is a business failure. The
 * caller decides where the numbers are persisted (steps/progress).
 */
export async function checkPublishingQuota(input: {
  graph: GraphClient;
  igUserId: string;
  warn: (message: string) => void;
  persist?: (quota: { total: number; usage: number }) => void;
}): Promise<void> {
  // Only the Graph read is best-effort. A persistence failure (lease lost)
  // must abort: it is not wrapped in this catch on purpose.
  const page = await input.graph.get(`/${input.igUserId}/content_publishing_limit`, {
    fields: "quota_total,quota_usage",
  }).catch(() => null);
  if (page === null) {
    input.warn("publishing quota unavailable");
    return;
  }
  const total = Number(findField(page, "quota_total") ?? Number.NaN);
  const usage = Number(findField(page, "quota_usage") ?? Number.NaN);
  if (!Number.isFinite(total) || !Number.isFinite(usage)) {
    input.warn("publishing quota unavailable");
    return;
  }
  input.persist?.({ total, usage });
  if (usage >= total) fail("publishing quota exhausted");
}

/** Details of a live post; best effort, never a reason to repost. */
export interface MediaDetails {
  permalink: string | null;
  publishedAt: string | null;
}

/** Best effort: a live post without details stays live; never repost. */
export async function fetchMediaDetails(
  graph: GraphClient,
  path: string,
  fields: string,
  warn: (message: string) => void,
): Promise<MediaDetails> {
  try {
    const page = await graph.get(path, { fields });
    collectResponseWarnings(page, warn);
    return {
      permalink: findField(page, "permalink") ?? findField(page, "permalink_url") ?? null,
      publishedAt: findField(page, "timestamp") ?? findField(page, "created_time") ?? null,
    };
  } catch (error) {
    warn(`media details unavailable: ${errorMessage(error)}`);
    return { permalink: null, publishedAt: null };
  }
}

/** The store's confirmed-tag shape (coordinates included). */
export interface ConfirmedPersonTag {
  assetId: string | null;
  handle: string;
  role: string;
  x: number | null;
  y: number | null;
}

/** Meta form fields for one image: alt text and confirmed image tags. */
export function instagramImageForm(
  image: DraftImage | undefined,
  confirmedTags: ConfirmedPersonTag[],
): Record<string, string> {
  const assetId = image?.assetId;
  const tagged = assetId === undefined ? [] : confirmedTags.filter(
    (tag) => tag.role === "image_tag" && tag.assetId === assetId && tag.x !== null && tag.y !== null,
  );
  return {
    ...(image?.altText ? { alt_text: image.altText } : {}),
    ...(tagged.length === 0
      ? {}
      : { user_tags: JSON.stringify(tagged.map((tag) => ({ username: tag.handle, x: tag.x, y: tag.y }))) }),
  };
}

/** Meta form fields for the parent container: caption and collaborators. */
export function instagramParentForm(draft: Draft, confirmedTags: ConfirmedPersonTag[]): Record<string, string> {
  const collaborators = confirmedTags.filter((tag) => tag.role === "collaborator");
  return {
    ...(draft.caption === "" ? {} : { caption: draft.caption }),
    ...(collaborators.length === 0
      ? {}
      : { collaborators: JSON.stringify(collaborators.map((tag) => tag.handle)) }),
  };
}

// ---------------------------------------------------- Instagram media publishing

export type InstagramFormat = "feed" | "carousel" | "story";
export type PollResult = "finished" | "published" | "failed" | "timeout";

/**
 * Persistence adapter for the Instagram container phase. Every method works on
 * the row this run owns:
 * - `renew` throws AppError(conflict) when the lease was lost;
 * - `fresh` returns the steps as persisted now (another run may have advanced them);
 * - `persist` writes the given steps; it must not overwrite on lost ownership;
 * - `recordedMediaId` is the primary media id already recorded on the row;
 * - `claim` is a compare-and-set for one publish-attempt key (container id or
 *   `story:<index>`); the adapter owns how it is stored.
 */
export interface InstagramProgress {
  renew(): void;
  fresh(): PublishSteps;
  persist(steps: PublishSteps): void;
  recordedMediaId(): string | null;
  claim(flag: string): boolean;
}

export interface InstagramPublishInput {
  graph: GraphClient;
  igUserId: string;
  format: InstagramFormat;
  urls: readonly string[];
  progress: InstagramProgress;
  hook: (step: string) => Promise<void>;
  warn: (message: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  maxPollMs: number;
  /** Form fields for one image (alt text, tags); may be empty. */
  imageForm: (index: number) => Record<string, string>;
  /** Caption/collaborators for the parent container. */
  parentForm: () => Record<string, string>;
}

/**
 * Create containers, poll them and publish, resuming from persisted steps.
 * Double-publish defence (before EVERY media_publish POST): renew the lease,
 * re-read the row and skip when a media id is already recorded, then claim the
 * attempt flag via CAS. The lease is renewed on every poll iteration.
 */
export async function publishInstagramMedia(input: InstagramPublishInput): Promise<void> {
  const { graph, igUserId, format, urls, progress, hook, warn, now, sleep } = input;
  let steps = progress.fresh();

  const persist = (): void => {
    progress.persist(steps);
    steps = progress.fresh(); // adopt whatever the store kept (CAS may have advanced it)
  };
  const sync = (): void => {
    steps = progress.fresh();
  };

  const createContainer = async (form: Record<string, string>): Promise<string> => {
    try {
      const response = await graph.post(`/${igUserId}/media`, form);
      collectResponseWarnings(response, warn);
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
      const page = await graph.get(`/${containerId}`, { fields: "status_code" });
      collectResponseWarnings(page, warn);
      return findField(page, "status_code");
    } catch (error) {
      fail(`container status check failed: ${errorMessage(error)}`);
    }
  };

  const pollUntilDone = async (containerId: string): Promise<PollResult> => {
    const deadline = now().getTime() + input.maxPollMs;
    for (;;) {
      progress.renew(); // a long poll must never outlive the exclusive lease
      const status = await pollOnce(containerId);
      if (status === "FINISHED") return "finished";
      if (status === "PUBLISHED") return "published";
      if (status === "ERROR" || status === "EXPIRED") return "failed";
      if (now().getTime() >= deadline) return "timeout";
      await sleep(input.pollIntervalMs);
    }
  };

  const publishContainer = async (containerId: string): Promise<string> => {
    try {
      const response = await graph.post(`/${igUserId}/media_publish`, { creation_id: containerId });
      collectResponseWarnings(response, warn);
      const id = findField(response, "id");
      if (id === undefined || id === "") throw new Error("publish response without media id");
      return id;
    } catch (error) {
      unknownOutcome(`publish was attempted for container ${containerId} but the outcome is unknown: ${errorMessage(error)}`);
    }
  };

  /** Feed/carousel parent guard: renew, re-read, skip on recorded media id, then CAS. */
  const publishParent = async (containerId: string): Promise<string> => {
    progress.renew();
    const recorded = progress.recordedMediaId();
    if (recorded !== null) {
      sync();
      return recorded;
    }
    if (!progress.claim(containerId)) {
      const after = progress.recordedMediaId();
      if (after !== null) {
        sync();
        return after;
      }
      unknownOutcome(`publish of container ${containerId} was attempted by another process but no media id is recorded`);
    }
    sync(); // keep the claimed flag in the local steps before persisting again
    return publishContainer(containerId);
  };

  /** Same guard per story page; completed pages are never resent. */
  const publishStoryPage = async (index: number, containerId: string): Promise<string> => {
    progress.renew();
    const freshPage = steps.containers.pages.find((page) => page.index === index);
    if (freshPage?.mediaId !== undefined) {
      sync();
      return freshPage.mediaId;
    }
    if (!progress.claim(`story:${index}`)) {
      const afterPage = progress.fresh().containers.pages.find((page) => page.index === index);
      if (afterPage?.mediaId !== undefined) {
        sync();
        return afterPage.mediaId;
      }
      unknownOutcome(`story page ${index} publish was attempted by another process but no media id is recorded`);
    }
    sync();
    return publishContainer(containerId);
  };

  const finishContainer = async (result: PollResult, containerId: string, label: string): Promise<void> => {
    if (result === "failed") fail(`${label} container ${containerId} ended in ERROR or EXPIRED`);
    if (result === "timeout") unknownOutcome(`${label} container ${containerId} status unknown after polling timeout`);
    if (result === "published") unknownOutcome(`${label} container ${containerId} already published; media id unknown`);
  };

  if (format === "feed") {
    const imageUrl = urls[0];
    if (imageUrl === undefined) fail("no image url for feed post");
    if (steps.containers.parent === null) {
      steps.containers.parent = await createContainer({
        image_url: imageUrl,
        ...input.parentForm(),
        ...input.imageForm(0),
      });
      persist();
      await hook("container:0");
    }
    const parent = steps.containers.parent;
    await finishContainer(await pollUntilDone(parent), parent, "feed");
    const mediaId = await publishParent(parent);
    if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
    persist();
  } else if (format === "carousel") {
    for (let index = 0; index < urls.length; index++) {
      if (index < steps.containers.children.length) continue; // never recreate on resume
      const imageUrl = urls[index];
      if (imageUrl === undefined) fail(`no image url for carousel image ${index}`);
      const childId = await createContainer({
        image_url: imageUrl,
        is_carousel_item: "true",
        ...input.imageForm(index),
      });
      steps.containers.children.push(childId);
      persist();
      await hook(`container:${index}`);
    }
    if (steps.containers.parent === null) {
      steps.containers.parent = await createContainer({
        media_type: "CAROUSEL",
        children: steps.containers.children.join(","),
        ...input.parentForm(),
      });
      persist();
      await hook(`container:${urls.length}`);
    }
    const parent = steps.containers.parent;
    await finishContainer(await pollUntilDone(parent), parent, "carousel");
    const mediaId = await publishParent(parent);
    if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
    persist();
  } else {
    for (let index = 0; index < urls.length; index++) {
      let page = steps.containers.pages.find((entry) => entry.index === index);
      if (page === undefined) {
        const imageUrl = urls[index];
        if (imageUrl === undefined) fail(`no image url for story page ${index}`);
        const containerId = await createContainer({ media_type: "STORIES", image_url: imageUrl });
        page = { index, containerId };
        steps.containers.pages.push(page);
        persist();
        await hook(`container:${index}`);
      }
      if (page.mediaId !== undefined) continue; // successful pages are never resent
      const result = await pollUntilDone(page.containerId);
      await finishContainer(result, page.containerId, `story page ${index}`);
      const mediaId = await publishStoryPage(index, page.containerId);
      // publishStoryPage synced fresh steps; re-find the page instead of
      // mutating a stale reference.
      const currentPage = steps.containers.pages.find((entry) => entry.index === index);
      if (currentPage !== undefined) currentPage.mediaId = mediaId;
      if (!steps.publishedMediaIds.includes(mediaId)) steps.publishedMediaIds.push(mediaId);
      persist();
    }
  }
}
