/** Acceptance C: editorial handoff, approval and export (synthetic fixtures). */

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import { AppError, ERROR_CODES } from "../src/core/errors.ts";
import { buildContactSheets } from "../src/editor/selection.ts";
import { checkDraftOffline, exportDraft } from "../src/export/offline.ts";
import { inspectJpeg } from "../src/ingest/jpeg.ts";
import { runPublishJob } from "../src/publish/pipeline.ts";
import { approvedFixture, freshRepo, publishDeps, repoFixture } from "./harness/fixtures.ts";
import { createMetaGraphMock } from "./harness/meta-graph-mock.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

test("C: a nine-photo folder yields three unique contact sheets and writes no files", () => {
  const dir = mkdtempSync(join(tmpdir(), "igp-acceptance-sheets-"));
  try {
    const ids = Array.from({ length: 9 }, (_, index) => `as_${index + 1}`);
    const sheets = buildContactSheets(ids);
    assert.equal(sheets.length, 3);
    assert.deepEqual(sheets[0]?.slots.map((slot) => slot.assetId), ["as_1", "as_2", "as_3", "as_4"]);
    assert.deepEqual(sheets[2]?.slots.map((slot) => slot.assetId), ["as_9"]);
    assert.equal(new Set(sheets.flatMap((sheet) => sheet.slots.map((slot) => slot.assetId))).size, 9);
    assert.deepEqual(readdirSync(dir), [], "no website/Git/export write");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C: swapping two photos keeps each alt text and its own person tags", () => {
  const { repo, close } = freshRepo();
  try {
    const a = repo.registerAsset({ id: "as_a", classification: "green", contentHash: "a" });
    const b = repo.registerAsset({ id: "as_b", classification: "green", contentHash: "b" });
    const draft = repo.createDraft({ format: "carousel", sourceKind: "folder" });
    repo.addDraftImage(draft.id, a, { altText: "Alt A" });
    repo.addDraftImage(draft.id, b, { altText: "Alt B" });
    repo.addPersonTag({ draftId: draft.id, assetId: a, handle: "anna", role: "image_tag", x: 0.2, y: 0.3, confirmed: true });
    repo.addPersonTag({ draftId: draft.id, handle: "bernd", role: "collaborator", confirmed: true });

    repo.reorderDraftImages(draft.id, [b, a]);
    const images = repo.listDraftImages(draft.id);
    assert.deepEqual(images.map((image) => image.assetId), [b, a]);
    assert.deepEqual(images.map((image) => image.altText), ["Alt B", "Alt A"]);
    const tags = repo.listPersonTags(draft.id);
    assert.equal(tags.find((tag) => tag.handle === "anna")?.assetId, a);
    assert.equal(tags.find((tag) => tag.handle === "bernd")?.assetId, null);
  } finally {
    close();
  }
});

test("C: an unsupported story collaboration is refused clearly and manual export still works", () => {
  const fixture = repoFixture({ format: "story", count: 1, caption: "Story" });
  try {
    assert.throws(
      () => fixture.repo.addPersonTag({
        draftId: fixture.draftId, handle: "friend", role: "collaborator", confirmed: true,
      }),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy &&
        /stories do not support collaborators/u.test(error.message),
    );
    // Override the generic 4:3 fixture with a valid 9:16 story derivative.
    const assetId = fixture.assetIds[0] as string;
    writeFileSync(join(fixture.config.mediaDir, assetId, "derivative.jpg"), jpegFixture({ width: 1080, height: 1920 }));
    assert.equal(checkDraftOffline(fixture.repo, fixture.config, fixture.draftId).ok, true);
    const exported = exportDraft(fixture.repo, fixture.config, fixture.draftId);
    assert.deepEqual(exported.files, ["001.jpg"]);
  } finally {
    fixture.close();
  }
});

test("C: approval without Meta credentials stays a local signed record", () => {
  const fixture = repoFixture();
  const graph = createMetaGraphMock();
  try {
    // No token and no GraphClient are needed to create the signed approval.
    const created = createApproval(fixture.repo, fixture.config, fixture.draftId, { accountId: "acc" });
    assert.equal(graph.calls.length, 0);
    assert.equal(fixture.repo.getDraft(fixture.draftId).approvedRevision, 1);
    assert.equal(fixture.repo.getJob(created.jobId).state, "approved");
  } finally {
    fixture.close();
  }
});

test("C: Meta success with failed tag warnings publishes once and never reposts", async () => {
  const fixture = approvedFixture({
    tags: [
      { handle: "friend", role: "image_tag", assetIndex: 0, x: 0.5, y: 0.5 },
      { handle: "buddy", role: "collaborator" },
    ],
  });
  const graph = createMetaGraphMock({
    publishResponse: { extra: { warnings: ["user_tags failed: username not found"] } },
  });
  graph.setDetails("/media_1", { permalink: "perm-tagged", timestamp: "2026-01-10T12:30:00Z" });
  try {
    const first = await runPublishJob(fixture.jobId, publishDeps(fixture, graph));
    assert.equal(first.state, "published_with_warnings");
    assert.match(first.warningsJson ?? "", /user_tags failed/u);
    assert.equal(first.mediaId, "media_1");
    assert.equal(graph.publishPosts().length, 1);
    assert.deepEqual(JSON.parse(graph.containerPosts()[0]?.form["user_tags"] ?? "[]"), [
      { username: "friend", x: 0.5, y: 0.5 },
    ]);

    const rerun = await runPublishJob(fixture.jobId, publishDeps(fixture, graph, { leaseOwner: "owner-2" }));
    assert.equal(rerun.state, "published_with_warnings");
    assert.equal(graph.publishPosts().length, 1, "a live post must never be repeated");
  } finally {
    fixture.close();
  }
});

test("C: preview order matches export positions and exported bytes carry no overlays or notes", () => {
  const fixture = repoFixture({ format: "carousel", count: 2, caption: "Oeffentlich" });
  try {
    fixture.repo.addComment({
      draftId: fixture.draftId, targetKind: "post", body: "INTERN-NOTIZ-42",
      author: "human", origin: "ui", sourceRevision: 1,
    });
    const previewOrder = checkDraftOffline(fixture.repo, fixture.config, fixture.draftId).images.map((image) => image.assetId);
    assert.deepEqual(previewOrder, fixture.assetIds);

    const exported = exportDraft(fixture.repo, fixture.config, fixture.draftId);
    assert.deepEqual(exported.manifest.files.map((file) => file.name), ["001.jpg", "002.jpg"]);
    assert.deepEqual(exported.manifest.files.map((file) => file.assetId), previewOrder);
    const altTexts = JSON.parse(readFileSync(join(exported.dir, "alt-texts.json"), "utf8")) as { assetId: string }[];
    assert.deepEqual(altTexts.map((entry) => entry.assetId), previewOrder);

    for (const name of exported.files) {
      const bytes = readFileSync(join(exported.dir, name));
      const info = inspectJpeg(bytes);
      assert.equal(info.hadExif, false);
      assert.equal(info.hadXmp, false);
      assert.equal(info.hadIptc, false);
      assert.equal(info.hadComment, false);
      assert.deepEqual(info.xmpLabels, []);
      assert.equal(bytes.includes("INTERN-NOTIZ-42"), false);
    }
    assert.equal(readdirSync(exported.dir).length, 5);
  } finally {
    fixture.close();
  }
});
