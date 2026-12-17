/**
 * Offline draft validation, export-bundle creation and handoff simulation.
 *
 * Everything here is local DB/file logic by construction: no credentials,
 * no HTTP client, no network calls. An export is for manual posting; it never
 * claims that a post was published. Only Meta's `own_publish` evidence can
 * establish that, and a manual archive link stays distinguishable.
 */

import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { validateCaption } from "../editor/selection.ts";
import { inspectJpeg, sanitizeJpeg } from "../ingest/jpeg.ts";
import type { Classification } from "../policy/contract.ts";
import { containsHandle } from "../policy/gate.ts";
import { evaluateRights, type RightsEvaluation, type UseCase } from "../policy/rights.ts";
import type { DraftFormat, Repository } from "../store/repository.ts";

const SRGB_WARNING = "sRGB not verifiable locally (no colour surface in inspector); trusted ingest restricts colour segments";

/**
 * Configurable publish/export limits. Defaults mirror the current Meta limits
 * that matter here; callers (e.g. the publish pipeline) may inject stricter
 * values without changing the trusted ingest or the local file layout.
 */
export interface PublishLimits {
  maxBytes: number;
  widthMin: number;
  widthMax: number;
  feedAspect: [number, number];
  storyAspect: [number, number];
}

export const DEFAULT_PUBLISH_LIMITS: PublishLimits = {
  maxBytes: 8 * 1024 * 1024,
  widthMin: 320,
  widthMax: 1440,
  feedAspect: [0.8, 1.91],
  storyAspect: [0.5, 0.65],
};

/**
 * Documented format choices. Counts mirror the Meta limits that matter here;
 * story/reel are kept loose because both accept a single asset and more is
 * harmless in a manual handoff. sRGB is reported as unverified rather than
 * guessed: `inspectJpeg` exposes no colour-space field, while the trusted
 * ingest/sanitizer already preserves only JFIF/ICC/Adobe colour segments.
 */
const FORMAT_COUNTS: Record<DraftFormat, { min: number; max: number }> = {
  feed: { min: 1, max: 1 },
  carousel: { min: 2, max: 20 },
  story: { min: 1, max: 20 },
  reel: { min: 1, max: 1 },
};

function aspectRange(format: DraftFormat, limits: PublishLimits): [number, number] {
  return format === "story" || format === "reel" ? limits.storyAspect : limits.feedAspect;
}

export interface OfflineImage {
  assetId: string;
  classification: Classification;
  width: number;
  height: number;
  bytes: number;
  aspect: number;
}

export interface OfflineCheckResult {
  draftId: string;
  revision: number;
  format: DraftFormat;
  ok: boolean;
  problems: string[];
  warnings: string[];
  images: OfflineImage[];
}

/**
 * An explicit operator acknowledgement of unverified rights lets the approval
 * and pipeline stages continue with `rights_unknown` only. The offline export
 * check is strict by default; callers that carry an acknowledgement skip just
 * the rights hard problems and evaluate the instagram use case themselves.
 */
export interface OfflineCheckOptions {
  skipRightsCheck?: boolean;
}

export interface ManifestFile {
  name: string;
  assetId: string;
  sha256: string;
  width: number;
  height: number;
}

export interface ExportManifest {
  draftId: string;
  revision: number;
  format: DraftFormat;
  exportedAt: string;
  files: ManifestFile[];
  caption: string;
  scheduleLocal: string | null;
  scheduleUtc: string | null;
  timezone: string;
  people: { handle: string; role: string }[];
  policy: { yellow: boolean; yellowConfirmationRequired: boolean; srgbVerified: false; warnings: string[] };
}

/** Ordered entries: index 0 belongs to `001.jpg`, index 1 to `002.jpg`, ... */
export interface AltTextEntry {
  name: string;
  assetId: string;
  altText: string;
}

export interface ExportResult {
  dir: string;
  files: string[];
  manifest: ExportManifest;
}

export interface SimulationStep {
  step: string;
  detail: string;
}

export interface SimulationResult {
  draftId: string;
  revision: number;
  format: DraftFormat;
  steps: SimulationStep[];
  imageCount: number;
  yellowConfirmationRequired: boolean;
}

const unique = (values: string[]): string[] => [...new Set(values)];

/** Same lookup discipline as the private preview route, including symlink guard. */
function findDerivative(config: AppConfig, assetId: string): string | null {
  if (!/^as_[0-9a-f-]+$/i.test(assetId)) return null;
  const dir = join(config.mediaDir, assetId);
  if (!existsSync(dir)) return null;
  let file: string | undefined;
  try {
    file = readdirSync(dir).find((entry) => entry.endsWith(".jpg"));
  } catch {
    return null;
  }
  if (file === undefined) return null;
  try {
    const path = join(dir, file);
    const real = realpathSync(path);
    return real.startsWith(realpathSync(config.mediaDir) + sep) ? real : null;
  } catch {
    return null;
  }
}

function classificationOf(
  repo: Repository,
  assetId: string,
  known: Map<string, Classification>,
): Classification {
  const value = known.get(assetId);
  if (value === "red" || value === "yellow" || value === "green" || value === "unknown") return value;
  try {
    return repo.getAsset(assetId).classification;
  } catch {
    return "unknown"; // an unregistered asset is never publishable
  }
}

function mainImages(repo: Repository, draftId: string) {
  return repo.listDraftImages(draftId)
    .filter((image) => image.role === "main")
    .sort((a, b) => a.position - b.position);
}

function derivedState(classifications: Classification[]): Classification {
  if (classifications.includes("red")) return "red";
  if (classifications.includes("unknown")) return "unknown";
  if (classifications.includes("yellow")) return "yellow";
  return "green";
}

/** Resolve a draft's main assets + series rights and evaluate one use case. */
export function evaluateDraftRights(
  repo: Repository,
  draftId: string,
  use: UseCase,
  now: Date = new Date(),
): RightsEvaluation {
  const draft = repo.getDraft(draftId);
  const articleId = draft.sourceRef !== null && repo.listArticles().some((article) => article.id === draft.sourceRef)
    ? draft.sourceRef
    : null;
  const assetIds = mainImages(repo, draftId).map((image) => image.assetId);
  return evaluateRights({ assets: repo.effectiveRights(assetIds, articleId), now, use });
}

/** Complete local preflight. No writes, no external calls, no private fields. */
export function checkDraftOffline(
  repo: Repository,
  config: AppConfig,
  draftId: string,
  limits: PublishLimits = DEFAULT_PUBLISH_LIMITS,
  options: OfflineCheckOptions = {},
): OfflineCheckResult {
  const draft = repo.getDraft(draftId);
  const problems: string[] = [];
  const warnings: string[] = [];
  const images: OfflineImage[] = [];

  const draftImages = mainImages(repo, draftId);
  const known = new Map(repo.draftPolicyAssets(draftId).map((asset) => [asset.assetId, asset.classification as Classification]));
  const classifications = draftImages.map((image) => classificationOf(repo, image.assetId, known));
  const tags = repo.listPersonTags(draftId);

  const count = FORMAT_COUNTS[draft.format] ?? FORMAT_COUNTS.feed;
  if (draftImages.length === 0) {
    problems.push("draft has no images");
  } else if (draftImages.length < count.min || draftImages.length > count.max) {
    problems.push(`${draft.format} expects ${count.min}-${count.max} images, found ${draftImages.length}`);
  }

  const aspect = aspectRange(draft.format, limits);
  draftImages.forEach((image, index) => {
    const classification = classifications[index] ?? "unknown";
    const path = findDerivative(config, image.assetId);
    if (path === null) {
      problems.push(`derivative missing or outside media dir for image ${image.assetId}`);
      return;
    }
    let bytes: Buffer<ArrayBufferLike>;
    try {
      bytes = readFileSync(path);
    } catch {
      problems.push(`derivative unreadable for image ${image.assetId}`);
      return;
    }
    if (bytes.length > limits.maxBytes) {
      problems.push(`image ${image.assetId} is ${bytes.length} bytes (max ${limits.maxBytes})`);
    }
    const info = inspectJpeg(bytes);
    if (info.width === null || info.height === null || info.width <= 0 || info.height <= 0) {
      problems.push(`image ${image.assetId} has no valid JPEG dimensions`);
      return;
    }
    if (info.width < limits.widthMin || info.width > limits.widthMax) {
      problems.push(`image ${image.assetId} width ${info.width} outside ${limits.widthMin}-${limits.widthMax} px`);
    }
    const ratio = info.width / info.height;
    if (ratio < aspect[0] || ratio > aspect[1]) {
      problems.push(`image ${image.assetId} aspect ${ratio.toFixed(3)} outside ${aspect[0]}-${aspect[1]} for ${draft.format}`);
    }
    images.push({
      assetId: image.assetId,
      classification,
      width: info.width,
      height: info.height,
      bytes: bytes.length,
      aspect: ratio,
    });
  });

  // Red/unknown assets, alt text, caption length and unconfirmed handles are
  // all covered by the shared structural caption validation.
  const allowedHandles = tags.filter((tag) => tag.confirmed && tag.role === "mention").map((tag) => tag.handle);
  problems.push(...validateCaption({
    caption: draft.caption,
    images: draftImages.map((image, index) => ({
      assetId: image.assetId,
      altText: image.altText,
      classification: classifications[index] ?? "unknown",
    })),
    allowedHandles,
  }).problems);

  // Only an explicit red state is a hard block. The schema default "unknown"
  // means "not computed yet", not "ineligible": asset-level red/unknown are
  // already hard-blocked above, so deriving from assets loses no protection.
  if (draft.policyState === "red") {
    problems.push("draft policy state red blocks offline export");
  }

  const yellow = draft.policyState === "yellow" || classifications.includes("yellow");
  if (yellow) {
    if (tags.length > 0) problems.push(`yellow post must not tag or mention people (${tags.length} person tag(s))`);
    if (containsHandle(draft.caption) || /#\S+/u.test(draft.caption)) {
      problems.push("yellow post must not contain handles or hashtags");
    }
    warnings.push("yellow assets present: manual confirmation required before publishing");
  }

  const collaborators = tags.filter((tag) => tag.role === "collaborator");
  if (collaborators.length > 3) problems.push(`at most three collaborators allowed, found ${collaborators.length}`);
  if (draft.format === "story" && collaborators.length > 0) problems.push("stories do not support collaborators");
  for (const tag of tags) {
    if (tag.role !== "image_tag") continue;
    if (tag.assetId === null || !draftImages.some((image) => image.assetId === tag.assetId)) {
      problems.push(`image tag ${tag.id} refers to an image outside this draft`);
    }
  }

  const state = derivedState(classifications);
  if (draft.policyState === "unknown") {
    warnings.push(`draft policy state not computed yet; asset-derived state used: ${state}`);
  }
  if (draft.policyState === "mixed") warnings.push("policy state is mixed; verify asset classifications");
  else if (draft.policyState !== state) warnings.push(`policy state ${draft.policyState} differs from asset-derived state ${state}`);

  const unconfirmed = tags.filter((tag) => !tag.confirmed).length;
  if (unconfirmed > 0) warnings.push(`${unconfirmed} unconfirmed person tag(s) are ignored by the publish gate`);
  const openComments = repo.listComments(draftId, "open").length;
  if (openComments > 0) warnings.push(`${openComments} open comment(s) need review`);
  const pendingRow = repo.db
    .prepare("SELECT COUNT(*) AS c FROM suggestions WHERE draft_id = ? AND status = 'proposed'")
    .get(draftId);
  const pending = pendingRow ? Number(pendingRow["c"]) : 0;
  if (pending > 0) warnings.push(`${pending} proposed suggestion(s) pending`);

  // Usage rights are independent of colour: export is a local file write, so
  // only the rights status and embargo apply (no external-processing flag).
  if (options.skipRightsCheck !== true) {
    const rights = evaluateDraftRights(repo, draftId, "export");
    for (const blocker of rights.blockers) {
      problems.push(`${blocker.code}: ${blocker.message}${blocker.assetId === undefined ? "" : ` (${blocker.assetId})`}`);
    }
    warnings.push(...rights.warnings);
  }
  warnings.push(SRGB_WARNING);

  const allProblems = unique(problems);
  return {
    draftId,
    revision: draft.revision,
    format: draft.format,
    ok: allProblems.length === 0,
    problems: allProblems,
    warnings: unique(warnings),
    images,
  };
}

/**
 * Write a manual-posting bundle. Refuses any draft with hard offline
 * problems. Only sanitized JPEG bytes, caption text and the allowlisted
 * manifest fields leave this function: no original names, absolute source
 * paths, comments, suggestions, crop overlays or tokens.
 */
export function exportDraft(
  repo: Repository,
  config: AppConfig,
  draftId: string,
  limits: PublishLimits = DEFAULT_PUBLISH_LIMITS,
  options: OfflineCheckOptions = {},
): ExportResult {
  const check = checkDraftOffline(repo, config, draftId, limits, options);
  if (!check.ok) {
    throw new AppError(ERROR_CODES.policy, `offline validation failed for draft ${draftId}`, {
      draftId,
      problems: check.problems,
    });
  }

  const draft = repo.getDraft(draftId);
  const images = mainImages(repo, draftId);
  const target = join(config.exportDir, `${draftId}-r${draft.revision}`);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new AppError(ERROR_CODES.policy, "export target is a symlink");
  }
  if (existing?.isDirectory()) rmSync(target, { recursive: true, force: true });
  else if (existing !== undefined) throw new AppError(ERROR_CODES.policy, "export target is not a directory");
  mkdirSync(target, { recursive: true, mode: 0o700 });

  const files: string[] = [];
  const manifestFiles: ManifestFile[] = [];
  const altTexts: AltTextEntry[] = [];
  images.forEach((image, index) => {
    const path = findDerivative(config, image.assetId);
    if (path === null) throw new AppError(ERROR_CODES.internal, "derivative vanished during export");
    const clean = sanitizeJpeg(readFileSync(path)).data;
    const info = inspectJpeg(clean);
    if (info.width === null || info.height === null || clean[0] !== 0xff || clean[1] !== 0xd8) {
      throw new AppError(ERROR_CODES.internal, "sanitized JPEG is invalid");
    }
    const name = `${String(index + 1).padStart(3, "0")}.jpg`;
    writeFileSync(join(target, name), clean, { mode: 0o600 });
    files.push(name);
    manifestFiles.push({
      name,
      assetId: image.assetId,
      sha256: createHash("sha256").update(clean).digest("hex"),
      width: info.width,
      height: info.height,
    });
    altTexts.push({ name, assetId: image.assetId, altText: image.altText });
  });

  writeFileSync(join(target, "caption.txt"), draft.caption, { encoding: "utf8", mode: 0o600 });
  writeFileSync(join(target, "alt-texts.json"), `${JSON.stringify(altTexts, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  const manifest: ExportManifest = {
    draftId,
    revision: draft.revision,
    format: draft.format,
    exportedAt: new Date().toISOString(),
    files: manifestFiles,
    caption: draft.caption,
    scheduleLocal: draft.scheduleLocal,
    scheduleUtc: draft.scheduleUtc,
    timezone: draft.timezone,
    people: repo.listPersonTags(draftId)
      .filter((tag) => tag.confirmed)
      .map((tag) => ({ handle: tag.handle, role: tag.role })),
    policy: {
      yellow: check.warnings.some((warning) => warning.startsWith("yellow assets present")),
      yellowConfirmationRequired: check.warnings.some((warning) => /manual confirmation required/u.test(warning)),
      srgbVerified: false,
      warnings: check.warnings,
    },
  };
  writeFileSync(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return { dir: target, files, manifest };
}

/**
 * Recompute the canonical media hashes without writing an export bundle.
 * Uses the same derivative lookup, sanitizer and order as `exportDraft`, so
 * approval verification can detect changed or reordered media cheaply.
 */
export function sanitizedDraftHashes(repo: Repository, config: AppConfig, draftId: string): string[] {
  return mainImages(repo, draftId).map((image) => {
    const path = findDerivative(config, image.assetId);
    if (path === null) {
      throw new AppError(ERROR_CODES.policy, `derivative missing or outside media dir for image ${image.assetId}`);
    }
    const clean = sanitizeJpeg(readFileSync(path)).data;
    return createHash("sha256").update(clean).digest("hex");
  });
}

/** Pure handoff preview: describes the planned sequence without doing any of it. */
export function simulateDraft(repo: Repository, config: AppConfig, draftId: string): SimulationResult {
  const draft = repo.getDraft(draftId);
  const check = checkDraftOffline(repo, config, draftId);
  const imageCount = mainImages(repo, draftId).length;
  const yellowConfirmationRequired = draft.policyState === "yellow" || check.images.some((image) => image.classification === "yellow");

  const steps: SimulationStep[] = [
    {
      step: "validate-offline",
      detail: `Validate draft offline using local DB and files only (no network): ${check.ok ? "ok" : `${check.problems.length} problem(s) must be resolved`}`,
    },
  ];
  if (yellowConfirmationRequired) {
    steps.push({
      step: "manual-confirmation",
      detail: "Human must confirm that no depicted person is named (planned; no external calls)",
    });
  }
  steps.push({
    step: "stage-export",
    detail: `Stage ${imageCount} sanitized JPEG(s) plus caption.txt and alt-texts.json for manual posting (planned; simulate writes nothing)`,
  });
  steps.push({
    step: "temporary-image-listener",
    detail: "Temporary image listener for the manual handoff (issue #18, planned; not implemented)",
  });
  steps.push({
    step: "create-containers",
    detail: `Meta container create (planned; no external calls): ${
      draft.format === "carousel" && imageCount > 1 ? `1 parent + ${imageCount} child containers` : "1 container"
    }`,
  });
  steps.push({ step: "poll-status", detail: "Poll container status (planned; no external calls)" });
  steps.push({ step: "publish", detail: "Publish only after human approval (planned; no external calls)" });

  return { draftId, revision: draft.revision, format: draft.format, steps, imageCount, yellowConfirmationRequired };
}
