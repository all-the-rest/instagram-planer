import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import { emptySteps, loadStepsFromJson } from "../src/publish/media.ts";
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

test("progress is writable only by the lease owner in a resumable state", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    // No lease, no progress.
    assert.equal(repo.updatePublishTargetProgress(target.id, "worker", "{\"precheck\":\"ok\"}"), false);
    assert.equal(repo.getPublishTarget(target.id).stepsJson, "{}");
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    assert.equal(repo.updatePublishTargetProgress(target.id, "other", "{\"precheck\":\"x\"}"), false);
    assert.equal(repo.updatePublishTargetProgress(target.id, "worker", "{\"precheck\":\"ok\"}"), true);
    assert.equal(repo.getPublishTarget(target.id).stepsJson, "{\"precheck\":\"ok\"}");
    // A terminal target rejects progress even for the former owner.
    repo.setPublishTargetState(target.id, "cancelled");
    assert.equal(repo.updatePublishTargetProgress(target.id, "worker", "{\"precheck\":\"late\"}"), false);
  } finally {
    close();
  }
});

test("parking never overwrites a concurrent publisher's lease", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1", approvedRevision: 1,
      state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "other", 60_000), true);
    assert.equal(repo.parkPublishTarget(target.id, "failed", "x"), null, "a leased target is not parked");
    assert.equal(repo.getPublishTarget(target.id).state, "approved");
    assert.equal(repo.parkPublishTarget(target.id, "failed", "x", "other")?.state, "failed", "the owner may park it");
  } finally {
    close();
  }
});

test("parking never hides an in-flight or uncertain outcome", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1", approvedRevision: 1,
    });
    repo.setPublishTargetState(target.id, "needs_reconcile");
    assert.equal(repo.parkPublishTarget(target.id, "failed", "x"), null);
    assert.equal(repo.getPublishTarget(target.id).state, "needs_reconcile");
    repo.setPublishTargetState(target.id, "approved");
    repo.setPublishTargetState(target.id, "publishing");
    assert.equal(repo.parkPublishTarget(target.id, "missed", "x"), null);
    assert.equal(repo.getPublishTarget(target.id).state, "publishing");
  } finally {
    close();
  }
});

test("a human retry re-arms only when nothing was attempted or published", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1", approvedRevision: 1,
      state: "approved",
    });
    const steps = (): Record<string, unknown> =>
      JSON.parse(repo.getPublishTarget(target.id).stepsJson) as Record<string, unknown>;

    // A clean failure (no attempted POST, no published media): retry starts fresh.
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    repo.updatePublishTargetProgress(target.id, "worker", JSON.stringify({
      containers: { children: [], parent: "cont_0", pages: [] },
    }));
    repo.setPublishTargetState(target.id, "failed", { lastError: "container expired" });
    repo.setPublishTargetState(target.id, "approved");
    assert.equal((steps()["containers"] as { parent: string | null }).parent, "cont_0", "an active lease blocks the re-arm");
    repo.setPublishTargetState(target.id, "failed", { lastError: "container expired" });
    repo.releasePublishTargetLease(target.id, "worker");
    repo.setPublishTargetState(target.id, "approved");
    assert.deepEqual(steps()["containers"], { children: [], parent: null, pages: [] }, "stale containers are cleared");
    assert.deepEqual(steps()["publishAttempts"], {}, "and no attempt guard exists");

    // A claimed attempt without a recorded media id is uncertainty: keep it.
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    assert.equal(repo.claimPublishTargetAttempt(target.id, "worker", "cont_1"), true);
    repo.setPublishTargetState(target.id, "failed", { lastError: "after attempt" });
    repo.releasePublishTargetLease(target.id, "worker");
    repo.setPublishTargetState(target.id, "approved");
    assert.equal((steps()["publishAttempts"] as Record<string, boolean>)["cont_1"], true, "a claimed attempt is never re-armed away");

    // Same for needs_reconcile: guards and containers stay.
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    assert.equal(repo.claimPublishTargetAttempt(target.id, "worker", "cont_2"), true);
    repo.setPublishTargetState(target.id, "needs_reconcile");
    repo.setPublishTargetState(target.id, "approved");
    assert.equal((steps()["publishAttempts"] as Record<string, boolean>)["cont_2"], true, "a needs_reconcile retry keeps its guards");
  } finally {
    close();
  }
});

test("a stale lease owner cannot settle a target after a takeover", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1", approvedRevision: 1,
      state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-a", -1000), true);
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-b", 60_000), true, "expired lease is taken over");
    assert.throws(
      () => repo.setPublishTargetState(target.id, "failed", { lastError: "stale" }, { leaseOwner: "worker-a" }),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(repo.getPublishTarget(target.id).state, "approved", "the newer owner's row is untouched");
    assert.equal(
      repo.setPublishTargetState(target.id, "failed", { lastError: "mine" }, { leaseOwner: "worker-b" }).state,
      "failed",
      "the current owner may settle",
    );
  } finally {
    close();
  }
});

test("the store writes the same steps_json keys the publish layer reads", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1", approvedRevision: 1,
      state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    const seeded = emptySteps();
    seeded.containers.parent = "cont_1";
    repo.updatePublishTargetProgress(target.id, "worker", JSON.stringify(seeded));
    assert.equal(repo.claimPublishTargetAttempt(target.id, "worker", "cont_1"), true);
    assert.equal(
      loadStepsFromJson(repo.getPublishTarget(target.id).stepsJson).publishAttempts["cont_1"],
      true,
      "the claim is visible through the publish-layer loader",
    );
    // A second, attempt-free target proves the re-arm clears the same keys.
    const clean = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-2", approvedRevision: 1,
      state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(clean.id, "worker", 60_000), true);
    const seededClean = emptySteps();
    seededClean.containers.parent = "cont_9";
    repo.updatePublishTargetProgress(clean.id, "worker", JSON.stringify(seededClean));
    repo.setPublishTargetState(clean.id, "failed");
    repo.releasePublishTargetLease(clean.id, "worker");
    repo.setPublishTargetState(clean.id, "approved");
    const after = loadStepsFromJson(repo.getPublishTarget(clean.id).stepsJson);
    assert.deepEqual(after.publishAttempts, {}, "the re-arm clears what the loader reads");
    assert.deepEqual(after.containers, { children: [], parent: null, pages: [] });

    // Story pages and published media ids are re-arm guards too.
    assert.equal(repo.acquirePublishTargetLease(clean.id, "worker", 60_000), true);
    repo.updatePublishTargetProgress(clean.id, "worker", JSON.stringify({
      ...emptySteps(),
      publishedMediaIds: ["media_live"],
      containers: { children: [], parent: "cont_2", pages: [{ index: 0, containerId: "cont_2", mediaId: "media_live" }] },
    }));
    repo.setPublishTargetState(clean.id, "failed");
    repo.releasePublishTargetLease(clean.id, "worker");
    repo.setPublishTargetState(clean.id, "approved");
    const kept = loadStepsFromJson(repo.getPublishTarget(clean.id).stepsJson);
    assert.deepEqual(kept.publishedMediaIds, ["media_live"], "published media ids block the re-arm");
    assert.equal(kept.containers.pages[0]?.mediaId, "media_live", "a published page blocks the re-arm");
    assert.throws(
      () => repo.claimPublishTargetAttempt(clean.id, "worker", "__proto__"),
      /invalid publish attempt key/u,
    );
  } finally {
    close();
  }
});

test("a target is not leasable while its draft job is in flight", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
      .run(draft.id);
    const job = repo.createJob({ draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: [] });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "1001",
      approvedRevision: 1, approvalId: "ap1", state: "approved",
    });
    assert.equal(repo.acquireJobLease(job.id, "job-worker", 60_000), true);
    assert.equal(
      repo.acquirePublishTargetLease(target.id, "target-worker", 60_000),
      false,
      "a leased job is already a delivery owner",
    );
    repo.updateJob(job.id, { state: "publishing" });
    assert.equal(
      repo.acquirePublishTargetLease(target.id, "target-worker", 60_000),
      false,
      "an in-flight job and a target can never be leased together",
    );
    repo.updateJob(job.id, { state: "failed" });
    repo.releaseJobLease(job.id, "job-worker");
    assert.equal(repo.acquirePublishTargetLease(target.id, "target-worker", 60_000), true);
  } finally {
    close();
  }
});

test("a target due before its approved schedule is not due", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at, schedule_utc) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x', ?)")
      .run(draft.id, "2026-01-11T00:00:00.000Z");
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "1001",
      approvedRevision: 1, approvalId: "ap1", state: "approved",
    });
    assert.deepEqual(repo.listDuePublishTargets("2026-01-10T00:00:00.000Z"), [], "not before the approved schedule");
    // A NULL due time defers to the schedule instead of hiding the target.
    assert.deepEqual(repo.listDuePublishTargets("2026-01-11T00:00:00.000Z").map((row) => row.id), [target.id]);
    assert.equal(repo.firstPendingPublishTarget()?.id, target.id);
    // A due time before the schedule is never runnable (the pipeline refuses it).
    repo.db.prepare("UPDATE publish_targets SET due_at = ? WHERE id = ?").run("2026-01-10T00:00:00.000Z", target.id);
    assert.deepEqual(repo.listDuePublishTargets("2026-01-12T00:00:00.000Z"), []);
    repo.db.prepare("UPDATE publish_targets SET due_at = ? WHERE id = ?").run("2026-01-11T00:00:00.000Z", target.id);
    assert.deepEqual(repo.listDuePublishTargets("2026-01-11T00:00:00.000Z").map((row) => row.id), [target.id]);
  } finally {
    close();
  }
});

test("a recorded post id blocks the re-arm even with unreadable progress", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "1001",
      approvedRevision: 1, approvalId: null, state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    repo.updatePublishTargetProgress(target.id, "worker", JSON.stringify({ publishAttempts: { cont_1: true } }));
    repo.setPublishTargetState(target.id, "failed");
    repo.releasePublishTargetLease(target.id, "worker");
    repo.db.prepare("UPDATE publish_targets SET steps_json = 'not json', post_id = 'post_1' WHERE id = ?").run(target.id);
    repo.setPublishTargetState(target.id, "approved");
    assert.equal(repo.getPublishTarget(target.id).stepsJson, "not json", "a live post id is never re-armed away");
  } finally {
    close();
  }
});
