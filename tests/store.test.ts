import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { operatorOverview } from "../src/approval/stop-all.ts";
import { AppError } from "../src/core/errors.ts";
import { backupDatabase, eraseDatabase, migrate, openDatabase } from "../src/store/db.ts";
import {
  PLANNED_PUBLISH_JOB_STATES, PUBLISH_JOB_STATES, Repository, RESUMABLE_PUBLISH_JOB_STATES,
} from "../src/store/repository.ts";

function freshRepo(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  return { repo: new Repository(db), close: () => db.close() };
}

test("migrations apply once", () => {
  const db = openDatabase(":memory:");
  const rows = db.prepare("SELECT version FROM schema_migrations").all();
  assert.deepEqual(rows.map((r) => Number(r["version"])), [1, 2, 3, 4]);
  // V2 adds payload_json to pre-existing approvals; on a fresh DB V1 already
  // has the column and the guarded V2 migration must not duplicate it.
  const columns = db.prepare("PRAGMA table_info('approvals')").all() as { name: string }[];
  assert.equal(columns.filter((column) => column.name === "payload_json").length, 1);
  db.close();
});

test("a legacy V1 approvals table gains the nullable payload column", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  db.exec("CREATE TABLE approvals (id TEXT PRIMARY KEY, draft_id TEXT, revision INTEGER, signature TEXT)");
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', 'x')").run();
  assert.equal(migrate(db), 3); // V2 (approval payload) + V3 (rights) + V4 (publish targets)
  const columns = db.prepare("PRAGMA table_info('approvals')").all() as { name: string }[];
  assert.equal(columns.filter((column) => column.name === "payload_json").length, 1);
  assert.equal(migrate(db), 0);
  db.close();
});

test("draft update is a revision CAS and stale writes fail", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
  assert.equal(draft.revision, 1);
  const updated = repo.updateDraft(draft.id, 1, { caption: "Hallo" });
  assert.equal(updated.revision, 2);
  assert.equal(updated.caption, "Hallo");
  assert.throws(() => repo.updateDraft(draft.id, 1, { caption: "stale" }), /stale/);
  assert.equal(repo.getDraft(draft.id).caption, "Hallo");
});

test("editing a draft invalidates an old approval", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
  repo.db
    .prepare("UPDATE drafts SET approved_revision = 1, approved_at = 'x', approval_record_id = 'ap' WHERE id = ?")
    .run(draft.id);
  const updated = repo.updateDraft(draft.id, 1, { caption: "neu" });
  assert.equal(updated.approvedRevision, null);
  assert.equal(updated.approvalRecordId, null);
});

test("reorder keeps each image's identity, alt text and tags", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "carousel", sourceKind: "folder" });
  const a = repo.registerAsset({ classification: "green", contentHash: "a" });
  const b = repo.registerAsset({ classification: "yellow", contentHash: "b" });
  repo.addDraftImage(draft.id, a, { altText: "Alt A" });
  repo.addDraftImage(draft.id, b, { altText: "Alt B" });
  assert.deepEqual(repo.listDraftImages(draft.id).map((i) => i.assetId), [a, b]);

  const reordered = repo.reorderDraftImages(draft.id, [b, a]);
  assert.deepEqual(reordered.map((i) => i.assetId), [b, a]);
  assert.deepEqual(reordered.map((i) => i.altText), ["Alt B", "Alt A"]);

  assert.throws(() => repo.reorderDraftImages(draft.id, [b, b]), /permutation/);
});

test("duplicate comment delivery is idempotent", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
  const first = repo.addComment({
    draftId: draft.id, targetKind: "post", body: "Bitte prüfen", author: "human",
    origin: "ui", sourceRevision: 1, idempotencyKey: "evt-1",
  });
  const second = repo.addComment({
    draftId: draft.id, targetKind: "post", body: "Bitte prüfen", author: "human",
    origin: "ui", sourceRevision: 1, idempotencyKey: "evt-1",
  });
  assert.equal(first.id, second.id);
  assert.equal(repo.listComments(draft.id).length, 1);
});

test("manual link decisions survive re-sync and raise conflicts", () => {
  const { repo } = freshRepo();
  repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('a','instagram_login','ext','user','x','x')")
    .run();
  repo.db
    .prepare("INSERT INTO instagram_media (id, account_id, media_type, timestamp_utc, origin, last_seen_at, created_at) VALUES ('m1','a','IMAGE','2026-01-01T00:00:00Z','own','x','x')")
    .run();
  repo.db
    .prepare("INSERT INTO articles (id, title, created_at, updated_at) VALUES ('ar1','Titel','x','x')")
    .run();

  const first = repo.upsertLink({
    kind: "article_post", articleId: "ar1", mediaId: "m1", status: "proposed",
    evidence: "text", evidenceLevel: 2,
  });
  assert.equal(first.link.status, "proposed");
  repo.decideLink(first.link.id, "confirmed");

  const second = repo.upsertLink({
    kind: "article_post", articleId: "ar1", mediaId: "m1", status: "rejected",
    evidence: "visual", evidenceLevel: 3,
  });
  assert.equal(second.link.status, "confirmed");
  assert.equal(second.conflicted, true);
});

test("a publish job can only be leased by one owner", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
  repo.db
    .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
    .run(draft.id);
  const job = repo.createJob({
    draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: ["h1"],
  });
  assert.equal(repo.acquireJobLease(job.id, "owner-1", 60_000), true);
  assert.equal(repo.acquireJobLease(job.id, "owner-2", 60_000), false);
  assert.equal(repo.acquireJobLease(job.id, "owner-1", 60_000), true);
  repo.releaseJobLease(job.id, "owner-1");
  assert.equal(repo.acquireJobLease(job.id, "owner-2", 60_000), true);
});

test("resumable job states can be leased and renewed only by the owner", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
      .run(draft.id);
    const job = repo.createJob({ draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: ["h1"] });

    repo.updateJob(job.id, { state: "publishing" });
    assert.equal(repo.acquireJobLease(job.id, "owner-1", 60_000), true);
    assert.equal(repo.acquireJobLease(job.id, "owner-2", 60_000), false);
    assert.equal(repo.renewJobLease(job.id, "owner-2", 60_000), false);
    assert.equal(repo.renewJobLease(job.id, "owner-1", 60_000), true);

    repo.releaseJobLease(job.id, "owner-1");
    repo.updateJob(job.id, { state: "failed" });
    assert.equal(repo.acquireJobLease(job.id, "owner-2", 60_000), true);
    repo.releaseJobLease(job.id, "owner-2");
    repo.updateJob(job.id, { state: "published" });
    assert.equal(repo.acquireJobLease(job.id, "owner-3", 60_000), false);
  } finally {
    close();
  }
});

test("step flags are claimed once with dotted object and array paths", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
      .run(draft.id);
    const job = repo.createJob({ draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: ["h1"] });

    assert.equal(repo.claimStepFlag(job.id, "publishAttempts.cont_1"), true);
    assert.equal(repo.claimStepFlag(job.id, "publishAttempts.cont_1"), false);
    assert.equal(repo.claimStepFlag(job.id, "containers.pages.0.publishAttempted"), true);
    const steps = JSON.parse(repo.getJob(job.id).stepsJson) as {
      publishAttempts: Record<string, boolean>;
      containers: { pages: { publishAttempted?: boolean }[] };
    };
    assert.equal(steps.publishAttempts["cont_1"], true);
    assert.equal(steps.containers.pages[0]?.publishAttempted, true);
    assert.throws(() => repo.claimStepFlag(job.id, "__proto__.polluted"), /invalid step flag path/);
  } finally {
    close();
  }
});

test("markJobMissed only accepts due states and detaches the approval", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
      .run(draft.id);
    const job = repo.createJob({
      draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: ["h1"],
    });
    const scheduled = repo.createJob({
      draftId: draft.id, approvalId: "ap1", approvedRevision: 1, mediaHashes: ["h1"],
    });
    repo.updateJob(scheduled.id, { state: "scheduled" });

    assert.equal(repo.acquireJobLease(job.id, "owner-1", 60_000), true);
    const message = "missed run: scheduled 2026-01-10T11:00:00.000Z, late by 150 min; needs fresh human decision";
    const missed = repo.markJobMissed(job.id, message);
    assert.equal(missed.state, "missed");
    assert.equal(missed.approvalId, null);
    assert.equal(missed.leaseOwner, null);
    assert.equal(missed.leaseUntil, null);
    assert.match(missed.error ?? "", /missed run: scheduled 2026-01-10T11:00:00\.000Z/u);
    assert.match(missed.error ?? "", /approval detached; a new human approval is required/u);
    assert.ok(repo.listChanges(draft.id, 0).events.some((event) => event.kind === "job.missed"));
    assert.equal(repo.markJobMissed(scheduled.id, message).state, "missed");

    assert.ok(PUBLISH_JOB_STATES.includes("missed"));
    assert.equal(RESUMABLE_PUBLISH_JOB_STATES.includes("missed" as never), false);
    assert.equal(PLANNED_PUBLISH_JOB_STATES.includes("missed" as never), false);

    const overview = operatorOverview(repo);
    const entry = overview.attention.find((item) => item.id === job.id);
    assert.ok(entry !== undefined);
    assert.equal(entry.state, "missed");
    assert.equal(entry.draftId, draft.id);
    assert.equal(entry.error, missed.error);
    assert.equal(entry.updatedAt, missed.updatedAt);
    assert.equal(JSON.stringify(overview).includes(missed.error ?? ""), true);
    assert.equal(overview.jobs.some((item) => item.id === job.id), false); // jobs semantics unchanged

    // A running job is not "missed": refuse instead of silently rewriting it.
    repo.updateJob(job.id, { state: "publishing" });
    assert.throws(
      () => repo.markJobMissed(job.id, "again"),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(repo.getJob(job.id).state, "publishing");
  } finally {
    close();
  }
});

test("change cursor detects a stale cursor", () => {
  const { repo } = freshRepo();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
  const changes = repo.listChanges(draft.id, 0);
  assert.equal(changes.staleCursor, false);
  assert.ok(changes.events.length > 0);
  assert.equal(changes.nextCursor, changes.events.at(-1)?.seq);
});

test("backup, restore and erase are consistent", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-"));
  try {
    const dbPath = join(dir, "planer.sqlite");
    const db = openDatabase(dbPath);
    const repo = new Repository(db);
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    const backupPath = join(dir, "backup.sqlite");
    backupDatabase(db, backupPath);

    const restored = openDatabase(backupPath);
    assert.equal(new Repository(restored).getDraft(draft.id).id, draft.id);
    restored.close();

    eraseDatabase(db);
    assert.equal(repo.listDrafts().length, 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publish target create/get roundtrip", () => {
  const { repo, close } = freshRepo();
  try {
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.db
      .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap1', ?, 1, '[]', 'green', 'sig', 'human', 'x')")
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
    assert.throws(() => repo.createPublishTarget(base), /UNIQUE/u);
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
      /FOREIGN KEY/u,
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
      ...base, draftId: draftA.id, platform: "facebook_page", targetExternalId: "page-1", state: "failed",
    });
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
      needsReconcile: true,
      leaseOwner: "worker-1",
      leaseUntil: "2026-12-17T10:05:00.000Z",
    });
    assert.equal(publishing.state, "publishing");
    assert.equal(publishing.containerId, "cont-1");
    assert.equal(publishing.postId, null);
    assert.equal(publishing.attempts, 1);
    assert.equal(publishing.needsReconcile, true);
    assert.equal(publishing.leaseOwner, "worker-1");
    assert.equal(publishing.leaseUntil, "2026-12-17T10:05:00.000Z");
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
    repo.setPublishTargetState(published.id, "published");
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
