import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import { loadStepsFromJson } from "../src/publish/media.ts";
import { openDatabase } from "../src/store/db.ts";
import {
  PUBLISH_TARGET_ATTENTION_STATES,
  PUBLISH_TARGET_RESUMABLE_STATES, PUBLISH_TARGET_STATES,
  PUBLISH_TARGET_STOPPABLE_STATES, PUBLISH_TARGET_TERMINAL_STATES, Repository,
} from "../src/store/repository.ts";

function freshRepo(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  return { repo: new Repository(db), close: () => db.close() };
}

/** Mark the draft revision as human-approved, as the approval flow does. */
function approveDraft(repo: Repository, draftId: string, revision = 1): void {
  repo.db.prepare("UPDATE drafts SET approved_revision = ? WHERE id = ?").run(revision, draftId);
}

test("publish target leases are exclusive, renewable only by the owner and expire", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-a", 60_000), true);
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-b", 60_000), false);
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-a", 60_000), true);
    assert.equal(repo.renewPublishTargetLease(target.id, "worker-b", 60_000), false);
    assert.equal(repo.renewPublishTargetLease(target.id, "worker-a", 60_000), true);
    assert.equal(repo.releasePublishTargetLease(target.id, "worker-b"), false);
    assert.equal(repo.releasePublishTargetLease(target.id, "worker-a"), true);

    // An expired lease can be taken over; only resumable states are leasable.
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-b", -1_000), true);
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker-c", 60_000), true);
    const planned = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-2", approvedRevision: 1,
    });
    assert.equal(repo.acquirePublishTargetLease(planned.id, "worker-a", 60_000), false);
  } finally {
    close();
  }
});

test("published publish targets are terminal and never due again", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved", dueAt: "2000-01-01T00:00:00.000Z",
    });
    const now = "2026-01-01T00:00:00.000Z";
    assert.deepEqual(repo.listDuePublishTargets(now).map((t) => t.id), [target.id]);

    repo.setPublishTargetState(target.id, "published", {
      publishedAt: now, postId: "post-1", permalink: "https://example.invalid/p",
    });
    assert.deepEqual(repo.listDuePublishTargets(now), []);
    assert.throws(
      () => repo.setPublishTargetState(target.id, "approved"),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    // Re-setting the same terminal state stays allowed (idempotent updates).
    assert.equal(repo.setPublishTargetState(target.id, "published").state, "published");
  } finally {
    close();
  }
});

test("a NULL target due time means due immediately, matching job semantics", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.deepEqual(
      repo.listDuePublishTargets("2026-01-01T00:00:00.000Z").map((t) => t.id),
      [target.id],
    );
  } finally {
    close();
  }
});

test("needs_reconcile is derived from the state, never set independently", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    const uncertain = repo.setPublishTargetState(target.id, "needs_reconcile", { lastError: "outcome unknown" });
    assert.equal(uncertain.needsReconcile, true);
    assert.throws(
      () => repo.setPublishTargetState(target.id, "approved", { needsReconcile: true }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.throws(
      () => repo.setPublishTargetState(target.id, "needs_reconcile", { needsReconcile: false }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    // An uncertain target is never leasable until a human reconciles it.
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), false);
    const reconciled = repo.setPublishTargetState(target.id, "approved");
    assert.equal(reconciled.needsReconcile, false);
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
  } finally {
    close();
  }
});

test("stopPublishTarget cancels unsent targets, clears the lease and leaves terminal ones", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const base = {
      draftId: draft.id, platform: "instagram" as const, accountId: "acc", approvedRevision: 1,
    };
    const open = repo.createPublishTarget({ ...base, targetExternalId: "ig-1", state: "approved" });
    repo.acquirePublishTargetLease(open.id, "worker", 60_000);
    const stopped = repo.stopPublishTarget(open.id);
    assert.equal(stopped.state, "cancelled");
    assert.equal(stopped.leaseOwner, null);
    assert.equal(stopped.leaseUntil, null);

    const published = repo.createPublishTarget({ ...base, targetExternalId: "ig-2", state: "approved" });
    repo.setPublishTargetState(published.id, "published", { publishedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(repo.stopPublishTarget(published.id).state, "published");
  } finally {
    close();
  }
});

test("the publish-target lifecycle subsets partition the state vocabulary", () => {
  const all = new Set<string>(PUBLISH_TARGET_STATES);
  const terminal = new Set<string>(PUBLISH_TARGET_TERMINAL_STATES);
  const stoppable = new Set<string>(PUBLISH_TARGET_STOPPABLE_STATES);
  assert.deepEqual([...stoppable].sort(), ["approved", "planned", "publishing"]);
  for (const state of terminal) assert.equal(stoppable.has(state), false, `${state} is both terminal and stoppable`);
  for (const state of ["failed", "needs_reconcile"]) {
    assert.equal(stoppable.has(state), false, `${state} must stay parked for a human decision`);
  }
  // Resumable and stoppable are independent: failed is retryable but parked.
  for (const state of PUBLISH_TARGET_RESUMABLE_STATES) assert.ok(all.has(state), `${state} must be a known state`);
  // The overview vocabulary is explicit, not derived.
  assert.deepEqual([...PUBLISH_TARGET_ATTENTION_STATES].sort(), ["failed", "missed", "needs_reconcile"]);
  for (const state of PUBLISH_TARGET_ATTENTION_STATES) assert.ok(all.has(state), `${state} must be a known state`);
});

test("the persisted target schema is frozen", () => {
  const { repo, close } = freshRepo();
  try {
    const row = repo.db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'publish_targets'")
      .get() as { sql: string } | undefined;
    assert.ok(row !== undefined);
    // An applied migration is immutable. Editing V4 in place would leave
    // already-migrated databases on the old schema while reporting version 4,
    // so any change to the vocabularies or constraints needs a NEW migration.
    // The hash includes the V5 ALTER (steps_json); it moves only with a new
    // migration, never with a code edit alone.
    assert.equal(
      createHash("sha256").update(row.sql).digest("hex"),
      "7da978dfeab108fdcc2f51940c06899d2e8d9fe32ff88690df6ac9f5a04604c4",
    );
  } finally {
    close();
  }
});

test("the publication marker is only valid on a published row", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.throws(
      () => repo.setPublishTargetState(target.id, "approved", { publishedAt: "2026-01-01T00:00:00.000Z" }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    // The DB CHECK holds even for a direct write.
    assert.throws(
      () => repo.db
        .prepare("UPDATE publish_targets SET published_at = ? WHERE id = ?")
        .run("2026-01-01T00:00:00.000Z", target.id),
      /CHECK/u,
    );
  } finally {
    close();
  }
});

test("createPublishTarget binds the approval to the draft and revision", () => {
  const { repo, close } = freshRepo();
  try {
    const draftA = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const draftB = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
      .run(draftA.id);
    const base = {
      draftId: draftA.id, platform: "instagram" as const, accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, approvalId: "ap1",
    };
    assert.equal(repo.createPublishTarget(base).approvalId, "ap1");
    assert.throws(
      () => repo.createPublishTarget({ ...base, draftId: draftB.id }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.throws(
      () => repo.createPublishTarget({ ...base, approvedRevision: 2 }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.throws(
      () => repo.createPublishTarget({ ...base, approvalId: "missing" }),
      (error: unknown) => error instanceof AppError && error.code === "not_found",
    );
    repo.db
      .prepare("UPDATE approvals SET account_id = 'acc-signed', media_hashes_json = '[\"h1\"]' WHERE id = 'ap1'")
      .run();
    assert.throws(
      () => repo.createPublishTarget({ ...base, targetExternalId: "ig-2", accountId: "acc-other" }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.throws(
      () => repo.createPublishTarget({ ...base, targetExternalId: "ig-2", mediaHashes: ["h2"] }),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.equal(
      repo.createPublishTarget({ ...base, targetExternalId: "ig-2", accountId: "acc-signed", mediaHashes: ["h1"] }).approvalId,
      "ap1",
    );
  } finally {
    close();
  }
});

test("createPublishTarget only starts at planned or approved; reconcile never leases", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const base = { draftId: draft.id, platform: "instagram" as const, accountId: "acc", approvedRevision: 1 };
    for (const state of ["publishing", "published", "needs_reconcile"] as const) {
      assert.throws(
        () => repo.createPublishTarget({ ...base, targetExternalId: `ig-${state}`, state }),
        (error: unknown) => error instanceof AppError && error.code === "validation",
      );
    }
    const approved = repo.createPublishTarget({ ...base, targetExternalId: "ig-1", state: "approved" });
    const uncertain = repo.setPublishTargetState(approved.id, "needs_reconcile");
    assert.equal(uncertain.needsReconcile, true);
    assert.equal(repo.acquirePublishTargetLease(uncertain.id, "worker", 60_000), false);
  } finally {
    close();
  }
});

test("leaving a resumable state clears the lease and stop records an event", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    const reconciled = repo.setPublishTargetState(target.id, "needs_reconcile");
    assert.equal(reconciled.leaseOwner, null);
    assert.equal(reconciled.leaseUntil, null);

    const stopped = repo.setPublishTargetState(target.id, "approved");
    assert.equal(stopped.state, "approved");
    repo.stopPublishTarget(target.id);
    const events = repo.db
      .prepare("SELECT kind FROM change_events WHERE kind = 'target.stopped'")
      .all() as { kind: string }[];
    assert.equal(events.length, 1);
  } finally {
    close();
  }
});

test("only the draft's current approved revision is due or leasable", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id, 2);
    const base = { draftId: draft.id, platform: "instagram" as const, accountId: "acc", targetExternalId: "ig-1" };
    const stale = repo.createPublishTarget({ ...base, approvedRevision: 1, state: "approved" });
    const current = repo.createPublishTarget({ ...base, approvedRevision: 2, state: "approved" });
    const now = "2026-01-01T00:00:00.000Z";
    assert.deepEqual(repo.listDuePublishTargets(now).map((t) => t.id), [current.id]);
    assert.equal(repo.acquirePublishTargetLease(stale.id, "worker", 60_000), false);
    assert.equal(repo.acquirePublishTargetLease(current.id, "worker", 60_000), true);
    // A later human approval retires the older revision.
    approveDraft(repo, draft.id, 1);
    assert.deepEqual(repo.listDuePublishTargets(now).map((t) => t.id), [stale.id]);
  } finally {
    close();
  }
});

test("a target stopped while publishing becomes uncertain, not cancelled", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    repo.acquirePublishTargetLease(target.id, "worker", 60_000);
    repo.setPublishTargetState(target.id, "publishing");
    const stopped = repo.stopPublishTarget(target.id);
    assert.equal(stopped.state, "needs_reconcile");
    assert.equal(stopped.needsReconcile, true);
    assert.equal(stopped.leaseOwner, null);
    assert.match(stopped.lastError ?? "", /reconciled/u);
    // The true external outcome can still be recorded after a human decision.
    const reconciled = repo.setPublishTargetState(target.id, "published", {
      publishedAt: "2026-01-01T00:00:00.000Z", postId: "post-1",
    });
    assert.equal(reconciled.state, "published");
  } finally {
    close();
  }
});

test("equal due times keep insertion order", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const due = "2026-01-01T00:00:00.000Z";
    const ids = ["a", "b", "c"].map((name) => repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: `ig-${name}`,
      approvedRevision: 1, state: "approved", dueAt: due,
    }).id);
    assert.deepEqual(repo.listDuePublishTargets(due).map((t) => t.id), ids);
  } finally {
    close();
  }
});

test("stop-all never touches an uncertain target twice and reconcile stays possible", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    repo.acquirePublishTargetLease(target.id, "worker", 60_000);
    repo.setPublishTargetState(target.id, "publishing");
    assert.equal(repo.stopPublishTarget(target.id).state, "needs_reconcile");
    // A second stop must not hide the possible post behind a terminal cancel.
    assert.equal(repo.stopPublishTarget(target.id).state, "needs_reconcile");
    const reconciled = repo.setPublishTargetState(target.id, "published", {
      publishedAt: "2026-01-01T00:00:00.000Z", postId: "post-1",
    });
    assert.equal(reconciled.state, "published");
  } finally {
    close();
  }
});

test("a failed target can be re-leased for an explicit retry", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    repo.setPublishTargetState(target.id, "failed", { lastError: "graph error" });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
  } finally {
    close();
  }
});

test("a lease cannot be renewed after the draft revision moved on", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id, 1);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.equal(repo.acquirePublishTargetLease(target.id, "worker", 60_000), true);
    assert.equal(repo.renewPublishTargetLease(target.id, "worker", 60_000), true);
    approveDraft(repo, draft.id, 2);
    assert.equal(repo.renewPublishTargetLease(target.id, "worker", 60_000), false);
  } finally {
    close();
  }
});

test("dueAt must be a canonical UTC ISO instant", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const base = { draftId: draft.id, platform: "instagram" as const, accountId: "acc", approvedRevision: 1 };
    for (const dueAt of ["2026-12-17T10:00:00+01:00", "2026-12-17 10:00", "2026-12-17T10:00:00.000Z "]) {
      assert.throws(
        () => repo.createPublishTarget({ ...base, targetExternalId: "ig-1", dueAt }),
        (error: unknown) => error instanceof AppError && error.code === "validation",
      );
    }
    assert.equal(repo.createPublishTarget({ ...base, targetExternalId: "ig-1", dueAt: "2026-12-17T09:00:00.000Z" }).dueAt, "2026-12-17T09:00:00.000Z");
  } finally {
    close();
  }
});

test("a published target always carries its publication time", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    assert.throws(
      () => repo.setPublishTargetState(target.id, "published"),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
    assert.throws(
      () => repo.db.prepare("UPDATE publish_targets SET state = 'published' WHERE id = ?").run(target.id),
      /CHECK/u,
    );
    assert.equal(
      repo.setPublishTargetState(target.id, "published", { publishedAt: "2026-01-01T00:00:00.000Z" }).publishedAt,
      "2026-01-01T00:00:00.000Z",
    );
  } finally {
    close();
  }
});

test("an uncertain target is only resolved to approved or published", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    repo.setPublishTargetState(target.id, "needs_reconcile");
    for (const state of ["cancelled", "missed", "failed"] as const) {
      assert.throws(
        () => repo.setPublishTargetState(target.id, state),
        (error: unknown) => error instanceof AppError && error.code === "validation",
        `needs_reconcile must not become ${state}`,
      );
    }
    assert.equal(repo.setPublishTargetState(target.id, "approved").state, "approved");
  } finally {
    close();
  }
});

test("the reconcile mirror CHECK rejects direct inconsistent writes", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const target = repo.createPublishTarget({
      draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1,
    });
    assert.throws(
      () => repo.db.prepare("UPDATE publish_targets SET needs_reconcile = 1 WHERE id = ?").run(target.id),
      /CHECK/u,
    );
    // Setting one side alone is refused in both directions.
    assert.throws(
      () => repo.db.prepare("UPDATE publish_targets SET state = 'needs_reconcile' WHERE id = ?").run(target.id),
      /CHECK/u,
    );
    repo.db.prepare("UPDATE publish_targets SET state = 'needs_reconcile', needs_reconcile = 1 WHERE id = ?").run(target.id);
    assert.throws(
      () => repo.db.prepare("UPDATE publish_targets SET needs_reconcile = 0 WHERE id = ?").run(target.id),
      /CHECK/u,
    );
  } finally {
    close();
  }
});

test("a NULL due time sorts before dated targets", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    approveDraft(repo, draft.id);
    const base = {
      draftId: draft.id, platform: "instagram" as const, accountId: "acc", approvedRevision: 1, state: "approved" as const,
    };
    const dated = repo.createPublishTarget({ ...base, targetExternalId: "ig-dated", dueAt: "2026-01-01T00:00:00.000Z" });
    const immediate = repo.createPublishTarget({ ...base, targetExternalId: "ig-now" });
    assert.deepEqual(
      repo.listDuePublishTargets("2026-01-01T00:00:00.000Z").map((t) => t.id),
      [immediate.id, dated.id],
    );
  } finally {
    close();
  }
});

test("corrupted nested progress resumes safely instead of throwing", () => {
  const steps = loadStepsFromJson(JSON.stringify({
    containers: "x",
    publishAttempts: 3,
    publishedMediaIds: "y",
    quota: { total: "many" },
    warnings: [1, "kept"],
  }));
  assert.deepEqual(steps.containers, { children: [], parent: null, pages: [] });
  assert.deepEqual(steps.publishAttempts, {});
  assert.deepEqual(steps.publishedMediaIds, []);
  assert.equal(steps.quota, "unavailable");
  assert.deepEqual(steps.warnings, ["kept"]);
});
