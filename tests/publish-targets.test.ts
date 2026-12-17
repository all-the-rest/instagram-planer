import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

function freshRepo(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  return { repo: new Repository(db), close: () => db.close() };
}

/** Mark the draft revision as human-approved, as the approval flow does. */
function approveDraft(repo: Repository, draftId: string, revision = 1): void {
  repo.db.prepare("UPDATE drafts SET approved_revision = ? WHERE id = ?").run(revision, draftId);
}

test("publish target create/get roundtrip", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[\"h1\",\"h2\"]', 'green', 'sig', 'human', 'x')")
      .run(draft.id);
    const created = repo.createPublishTarget({
      draftId: draft.id,
      approvalId: "ap1",
      platform: "instagram",
      accountId: "acc-1",
      targetExternalId: "ig-user-1",
      approvedRevision: 1,
      captionOverride: "Eigener Text",
      dueAt: "2026-12-18T10:00:00.000Z",
      mediaHashes: ["h1", "h2"],
    });
    const got = repo.getPublishTarget(created.id);
    assert.deepEqual(got, created);
    assert.equal(got.draftId, draft.id);
    assert.equal(got.approvalId, "ap1");
    assert.equal(got.platform, "instagram");
    assert.equal(got.accountId, "acc-1");
    assert.equal(got.targetExternalId, "ig-user-1");
    assert.equal(got.captionOverride, "Eigener Text");
    assert.equal(got.approvedRevision, 1);
    assert.equal(got.state, "planned");
    assert.equal(got.dueAt, "2026-12-18T10:00:00.000Z");
    assert.equal(got.mediaHashesJson, '["h1","h2"]');
    assert.equal(got.containerId, null);
    assert.equal(got.postId, null);
    assert.equal(got.permalink, null);
    assert.equal(got.publishedAt, null);
    assert.equal(got.attempts, 0);
    assert.equal(got.lastError, null);
    assert.equal(got.needsReconcile, false);
    assert.equal(got.leaseOwner, null);
    assert.equal(got.leaseUntil, null);
    assert.ok(got.createdAt && got.updatedAt);

    const minimal = repo.createPublishTarget({
      draftId: draft.id, platform: "facebook_page", accountId: "acc-1",
      targetExternalId: "page-1", approvedRevision: 1,
    });
    assert.equal(minimal.captionOverride, null); // NULL means: draft caption
    assert.equal(minimal.dueAt, null);
    assert.equal(minimal.mediaHashesJson, "[]");
    assert.throws(
      () => repo.getPublishTarget("missing"),
      (error: unknown) => error instanceof AppError && error.code === "not_found",
    );
  } finally {
    close();
  }
});

test("publish targets are unique per draft, platform, target and revision", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const base = {
      draftId: draft.id, platform: "instagram" as const, accountId: "acc-1",
      targetExternalId: "ig-1", approvedRevision: 1,
    };
    repo.createPublishTarget(base);
    assert.throws(
      () => repo.createPublishTarget(base),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(repo.createPublishTarget({ ...base, approvedRevision: 2 }).approvedRevision, 2);
    assert.equal(
      repo.createPublishTarget({ ...base, platform: "facebook_page", targetExternalId: "page-1" }).platform,
      "facebook_page",
    );
    assert.equal(repo.listPublishTargets().length, 3);
  } finally {
    close();
  }
});

test("publish target rejects an unknown draft id", () => {
  const { repo, close } = freshRepo();
  try {
    assert.throws(
      () => repo.createPublishTarget({
        draftId: "missing", platform: "instagram", accountId: "acc-1",
        targetExternalId: "ig-1", approvedRevision: 1,
      }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.equal(repo.listPublishTargets().length, 0);
  } finally {
    close();
  }
});

test("listPublishTargets filters by draft, platform and state", () => {
  const { repo, close } = freshRepo();
  try {
    const draftA = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const draftB = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const base = { accountId: "acc-1", approvedRevision: 1 };
    const aIg = repo.createPublishTarget({
      ...base, draftId: draftA.id, platform: "instagram", targetExternalId: "ig-1", state: "approved",
    });
    const aFb = repo.createPublishTarget({
      ...base, draftId: draftA.id, platform: "facebook_page", targetExternalId: "page-1",
    });
    repo.setPublishTargetState(aFb.id, "failed");
    const bIg = repo.createPublishTarget({
      ...base, draftId: draftB.id, platform: "instagram", targetExternalId: "ig-2", state: "approved",
    });

    assert.equal(repo.listPublishTargets().length, 3);
    assert.deepEqual(repo.listPublishTargets({ draftId: draftA.id }).map((target) => target.id), [aIg.id, aFb.id]);
    assert.deepEqual(repo.listPublishTargets({ platform: "facebook_page" }).map((target) => target.id), [aFb.id]);
    assert.deepEqual(repo.listPublishTargets({ state: "approved" }).map((target) => target.id), [aIg.id, bIg.id]);
    assert.deepEqual(
      repo.listPublishTargets({ draftId: draftA.id, platform: "instagram", state: "approved" }).map((target) => target.id),
      [aIg.id],
    );
    assert.deepEqual(repo.listPublishTargets({ state: "cancelled" }), []);
  } finally {
    close();
  }
});

test("setPublishTargetState persists the state and patch fields", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc-1",
      targetExternalId: "ig-1", approvedRevision: 1,
    });
    const publishing = repo.setPublishTargetState(target.id, "publishing", {
      containerId: "cont-1",
      attempts: 1,
    });
    assert.equal(publishing.state, "publishing");
    assert.equal(publishing.containerId, "cont-1");
    assert.equal(publishing.postId, null);
    assert.equal(publishing.attempts, 1);
    assert.equal(publishing.needsReconcile, false);
    assert.ok(publishing.updatedAt >= target.updatedAt);

    const published = repo.setPublishTargetState(target.id, "published", {
      postId: "post-1",
      permalink: "https://example.invalid/p/1",
      publishedAt: "2026-12-17T10:01:00.000Z",
      lastError: null,
      needsReconcile: false,
    });
    assert.equal(published.state, "published");
    assert.equal(published.postId, "post-1");
    assert.equal(published.permalink, "https://example.invalid/p/1");
    assert.equal(published.publishedAt, "2026-12-17T10:01:00.000Z");
    assert.equal(published.needsReconcile, false);
    assert.equal(published.containerId, "cont-1"); // untouched by a later patch
    assert.equal(repo.getPublishTarget(target.id).state, "published");
    assert.throws(
      () => repo.setPublishTargetState("missing", "failed"),
      (error: unknown) => error instanceof AppError && error.code === "not_found",
    );
  } finally {
    close();
  }
});

test("listDuePublishTargets returns only approved and due targets in due order", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const make = (targetExternalId: string, dueAt: string | null = null) => repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc-1",
      targetExternalId, approvedRevision: 1, dueAt,
    });
    const early = make("ig-early", "2026-12-17T09:00:00.000Z");
    const mid = make("ig-mid", "2026-12-17T10:00:00.000Z");
    const late = make("ig-late", "2026-12-17T11:00:00.000Z");
    const future = make("ig-future", "2026-12-18T09:00:00.000Z");
    const noDue = make("ig-no-due");
    const published = make("ig-published", "2026-12-17T08:00:00.000Z");

    for (const target of [early, mid, late, future]) repo.setPublishTargetState(target.id, "approved");
    repo.setPublishTargetState(published.id, "published", { publishedAt: "2026-12-17T08:30:00.000Z" });
    // noDue and the published target must not appear regardless of their times.
    assert.deepEqual(
      repo.listDuePublishTargets("2026-12-17T10:30:00.000Z").map((target) => target.id),
      [early.id, mid.id],
    );
    assert.equal(repo.listDuePublishTargets("2026-12-17T08:00:00.000Z").length, 0);
    assert.deepEqual(
      repo.listDuePublishTargets("2026-12-18T12:00:00.000Z").map((target) => target.id),
      [early.id, mid.id, late.id, future.id],
    );
    assert.equal(noDue.dueAt, null);
  } finally {
    close();
  }
});
