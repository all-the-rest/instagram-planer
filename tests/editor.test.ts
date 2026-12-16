import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { AnalysisCache, buildContactSheets, defaultSelection, validateCaption } from "../src/editor/selection.ts";
import { acceptSuggestion, detectConflicts, startDraft } from "../src/editor/workspace.ts";

function freshRepo(): Repository {
  return new Repository(openDatabase(":memory:"));
}

function withAssets(repo: Repository, ids: string[]): void {
  for (const id of ids) repo.registerAsset({ id, classification: "green", contentHash: id });
}

test("contact sheets group into 2x2 with unique IDs and empty slots omitted", () => {
  const sheets = buildContactSheets(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
  assert.equal(sheets.length, 3);
  assert.deepEqual(sheets[0]?.slots.map((s) => s.assetId), ["a", "b", "c", "d"]);
  assert.deepEqual(sheets[2]?.slots.map((s) => s.assetId), ["i"]);
  const allIds = sheets.flatMap((sheet) => sheet.slots.map((slot) => slot.assetId));
  assert.equal(new Set(allIds).size, 9);
});

test("analysis cache reuses results per content hash and invalidates on model change", () => {
  const repo = freshRepo();
  const cache = new AnalysisCache(repo);
  assert.equal(cache.get("hash1", "model-a", "v1"), null);
  cache.set("hash1", { model: "model-a", promptVersion: "v1", summary: "starkes Bild", favorite: true, createdAt: "x" });
  assert.equal(cache.get("hash1", "model-a", "v1")?.summary, "starkes Bild");
  assert.equal(cache.get("hash1", "model-b", "v1"), null);
  assert.equal(cache.get("hash2", "model-a", "v1"), null);
});

test("default selection is single or carousel of 3-5, no weak padding", () => {
  assert.deepEqual(defaultSelection(["a"]), ["a"]);
  assert.deepEqual(defaultSelection([]), []);
  assert.deepEqual(defaultSelection(["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(defaultSelection(["a", "b", "c", "d", "e", "f", "g"]), ["a", "b", "c", "d", "e"]);
});

test("caption validation rejects unconfirmed handles, missing alt text and yellow leaks", () => {
  const base = {
    caption: "Danke @confirmed",
    images: [{ assetId: "as_1", altText: "Torjubel", classification: "green" as const }],
    allowedHandles: ["confirmed"],
  };
  assert.equal(validateCaption(base).ok, true);

  assert.equal(validateCaption({ ...base, caption: "Danke @notallowed" }).ok, false);
  assert.equal(validateCaption({ ...base, images: [{ ...base.images[0]!, altText: "" }] }).ok, false);
  assert.equal(validateCaption({ ...base, images: [{ ...base.images[0]!, classification: "red" }] }).ok, false);
  assert.equal(validateCaption({ ...base, caption: "x".repeat(2201) }).ok, false);

  const yellow = validateCaption({
    caption: "Danke @confirmed #party",
    images: [{ assetId: "as_1", altText: "Gruppe", classification: "yellow" }],
    allowedHandles: ["confirmed"],
  });
  assert.equal(yellow.ok, false);
  assert.ok(yellow.problems.some((p) => p.includes("handles")));
});

test("start draft stores images in order", () => {
  const repo = freshRepo();
  withAssets(repo, ["as_1", "as_2"]);
  const draft = startDraft(repo, { format: "carousel", assetIds: ["as_1", "as_2"], sourceKind: "folder" });
  assert.deepEqual(repo.listDraftImages(draft.id).map((image) => image.assetId), ["as_1", "as_2"]);
});

test("accepting a suggestion applies only targeted fields and preserves other edits", () => {
  const repo = freshRepo();
  withAssets(repo, ["as_1", "as_2"]);
  const draft = startDraft(repo, { format: "carousel", assetIds: ["as_1", "as_2"], sourceKind: "folder", caption: "Mein Text" });
  const suggestionId = repo.addSuggestion({ draftId: draft.id, baseRevision: draft.revision, changes: { order: ["as_2", "as_1"] } });
  const result = acceptSuggestion(repo, suggestionId);
  assert.deepEqual(result.applied, ["order"]);
  assert.equal(result.draft.caption, "Mein Text");
  assert.deepEqual(repo.listDraftImages(draft.id).map((image) => image.assetId), ["as_2", "as_1"]);
});

test("stale suggestion is discarded instead of overwriting newer work", () => {
  const repo = freshRepo();
  withAssets(repo, ["as_1"]);
  const draft = startDraft(repo, { format: "feed", assetIds: ["as_1"], sourceKind: "folder" });
  const suggestionId = repo.addSuggestion({ draftId: draft.id, baseRevision: draft.revision, changes: { caption: "alt" } });
  repo.updateDraft(draft.id, draft.revision, { caption: "menschliche Korrektur" });
  assert.throws(() => acceptSuggestion(repo, suggestionId), /stale/);
  assert.equal(repo.getDraft(draft.id).caption, "menschliche Korrektur");
  assert.equal(repo.getSuggestion(suggestionId).status, "discarded");
});

test("independent field edits merge, same-field edits conflict", () => {
  const base = { caption: "alt", alt: "alt1" };
  const merged = detectConflicts(base, { caption: "neu" }, { alt: "neu1" });
  assert.deepEqual(merged.merged, { caption: "neu", alt: "neu1" });
  assert.equal(merged.conflicts.length, 0);

  const conflict = detectConflicts(base, { caption: "meins" }, { caption: "deins" });
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.conflicts[0]?.field, "caption");
});
