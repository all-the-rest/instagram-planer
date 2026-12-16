import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Draft, Repository } from "../store/repository.ts";

/**
 * High-level draft operations shared by CLI, HTTP and UI.
 */

export function startDraft(
  repo: Repository,
  input: { format: Draft["format"]; assetIds: string[]; sourceKind: string; sourceRef?: string; caption?: string },
): Draft {
  const draft = repo.createDraft({
    format: input.format,
    sourceKind: input.sourceKind,
    sourceRef: input.sourceRef ?? null,
    caption: input.caption ?? "",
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
 * suggestion's base revision.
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

  const changes = JSON.parse(suggestion.changesJson) as Record<string, unknown>;
  const applied: string[] = [];

  const textFields = ["caption"] as const;
  for (const field of textFields) {
    const value = changes[field];
    if (typeof value === "string") {
      repo.updateDraft(draft.id, draft.revision, { [field]: value });
      applied.push(field);
    }
  }

  const order = changes["order"];
  if (Array.isArray(order) && order.every((id): id is string => typeof id === "string")) {
    repo.reorderDraftImages(draft.id, order);
    applied.push("order");
  }

  const altTexts = changes["altTexts"];
  if (altTexts && typeof altTexts === "object") {
    for (const [assetId, value] of Object.entries(altTexts as Record<string, unknown>)) {
      if (typeof value === "string") {
        repo.setDraftImageFields(draft.id, assetId, { altText: value });
        applied.push(`altText:${assetId}`);
      }
    }
  }

  if (applied.length === 0) throw new AppError(ERROR_CODES.validation, "suggestion had no applicable fields");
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
