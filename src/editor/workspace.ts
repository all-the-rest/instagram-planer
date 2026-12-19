import { AppError, ERROR_CODES } from "../core/errors.ts";
import { assertYellowHandleAllowed } from "../policy/gate.ts";
import type { Draft, Repository } from "../store/repository.ts";

/**
 * High-level draft operations shared by CLI, HTTP and UI.
 */

export function startDraft(
  repo: Repository,
  input: {
    format: Draft["format"];
    assetIds: string[];
    sourceKind: string;
    sourceRef?: string;
    caption?: string;
    accountId?: string | null;
    /** The HTTP create route hands out a fresh draft at revision 0. */
    revision?: number;
  },
): Draft {
  const draft = repo.createDraft({
    format: input.format,
    sourceKind: input.sourceKind,
    sourceRef: input.sourceRef ?? null,
    caption: input.caption ?? "",
    accountId: input.accountId ?? null,
    ...(input.revision === undefined ? {} : { revision: input.revision }),
  });
  for (const assetId of input.assetIds) repo.addDraftImage(draft.id, assetId);
  return repo.getDraft(draft.id);
}

export interface ApplySuggestionResult {
  draft: Draft;
  applied: string[];
}

/**
 * Apply an accepted field-level suggestion. The whole-draft replacement is
 * deliberately impossible: only known fields are written, against the
 * suggestion's base revision. Everything is validated before the first write,
 * so a failed accept never leaves a half-applied draft.
 */
export function acceptSuggestion(repo: Repository, suggestionId: string): ApplySuggestionResult {
  const suggestion = repo.getSuggestion(suggestionId);
  if (suggestion.status !== "proposed") {
    throw new AppError(ERROR_CODES.conflict, `suggestion is ${suggestion.status}`);
  }
  const draft = repo.getDraft(suggestion.draftId);
  if (draft.revision !== suggestion.baseRevision) {
    repo.decideSuggestion(suggestionId, "discarded");
    throw new AppError(ERROR_CODES.conflict, "suggestion is stale", {
      baseRevision: suggestion.baseRevision,
      currentRevision: draft.revision,
    });
  }

  let changes: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(suggestion.changesJson);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    changes = parsed as Record<string, unknown>;
  } catch {
    repo.decideSuggestion(suggestionId, "discarded");
    throw new AppError(ERROR_CODES.validation, "suggestion changes are not a JSON object");
  }

  // ---- validate the complete change set before writing anything
  const existing = repo.listDraftImages(draft.id);
  const existingIds = existing.map((image) => image.assetId);
  const existingSet = new Set(existingIds);

  const caption = changes["caption"];
  if (caption !== undefined && typeof caption !== "string") {
    throw new AppError(ERROR_CODES.validation, "caption must be a string");
  }

  let order: string[] | null = null;
  if (changes["order"] !== undefined) {
    const wanted = changes["order"];
    if (!Array.isArray(wanted) || !wanted.every((id): id is string => typeof id === "string")) {
      throw new AppError(ERROR_CODES.validation, "order must be a list of asset IDs");
    }
    const sortedWanted = [...wanted].sort();
    const sortedExisting = [...existingIds].sort();
    if (sortedWanted.length !== sortedExisting.length || sortedWanted.some((id, i) => id !== sortedExisting[i])) {
      throw new AppError(ERROR_CODES.validation, "order must be a permutation of the draft images");
    }
    order = wanted;
  }

  const altTexts: [string, string][] = [];
  if (changes["altTexts"] !== undefined) {
    const raw = changes["altTexts"];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new AppError(ERROR_CODES.validation, "altTexts must be an object");
    }
    for (const [assetId, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== "string") throw new AppError(ERROR_CODES.validation, `alt text for ${assetId} must be a string`);
      if (!existingSet.has(assetId)) throw new AppError(ERROR_CODES.notFound, `image ${assetId} is not in the draft`);
      altTexts.push([assetId, value]);
    }
  }

  if (caption === undefined && order === null && altTexts.length === 0) {
    throw new AppError(ERROR_CODES.validation, "suggestion had no applicable fields");
  }

  // Yellow is post-wide: a suggestion must never reintroduce a handle through
  // a caption or alt text. Validate here, before any write, and leave the
  // suggestion proposed so a human can fix the draft and retry the accept.
  assertYellowHandleAllowed(
    repo.draftPolicyAssets(draft.id).some((asset) => asset.classification === "yellow"),
    [
      ...(typeof caption === "string" ? [{ value: caption, field: "caption" }] : []),
      ...altTexts.map(([, value]) => ({ value, field: "alt text" })),
    ],
  );

  // ---- apply; caption last so a CAS failure cannot follow a text change
  const applied: string[] = [];
  if (order) {
    repo.reorderDraftImages(draft.id, order);
    applied.push("order");
  }
  for (const [assetId, value] of altTexts) {
    repo.setDraftImageFields(draft.id, assetId, { altText: value });
    applied.push(`altText:${assetId}`);
  }
  if (typeof caption === "string") {
    const current = repo.getDraft(draft.id);
    repo.updateDraft(draft.id, current.revision, { caption });
    applied.push("caption");
  }

  repo.decideSuggestion(suggestionId, "accepted");
  return { draft: repo.getDraft(draft.id), applied };
}

/**
 * Merge policy for parallel edits: independent fields merge, the same field
 * keeps both versions visible for a human decision.
 */
export function detectConflicts(
  base: Record<string, string>,
  mine: Record<string, string>,
  theirs: Record<string, string>,
): { merged: Record<string, string>; conflicts: { field: string; mine: string; theirs: string }[] } {
  const merged: Record<string, string> = { ...base };
  const conflicts: { field: string; mine: string; theirs: string }[] = [];
  for (const field of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const m = mine[field];
    const t = theirs[field];
    const b = base[field] ?? "";
    if (m !== undefined && t !== undefined && m !== t && m !== b && t !== b) {
      conflicts.push({ field, mine: m, theirs: t });
    } else if (m !== undefined) {
      merged[field] = m;
    } else if (t !== undefined) {
      merged[field] = t;
    }
  }
  return { merged, conflicts };
}
