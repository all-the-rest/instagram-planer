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
  assert.deepEqual(rows.map((r) => Number(r["version"])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  // V2 adds payload_json to pre-existing approvals; on a fresh DB V1 already
  // has the column and the guarded V2 migration must not duplicate it.
  const columns = db.prepare("PRAGMA table_info('approvals')").all() as { name: string }[];
  assert.equal(columns.filter((column) => column.name === "payload_json").length, 1);
  // V11: the upload retry lookup needs an index on content_hash, but identical
  // bytes may legitimately be registered from different sources, so it must
  // not be unique.
  const indexes = db.prepare("PRAGMA index_list('assets')").all() as { name: string; unique: number }[];
  const contentHashIndex = indexes.find((index) => index.name === "assets_content_hash_idx");
  assert.ok(contentHashIndex, "the V11 content hash index exists");
  assert.equal(Number(contentHashIndex.unique), 0, "the content hash index is not unique");
  const indexColumns = db.prepare("PRAGMA index_info('assets_content_hash_idx')").all() as { name: string }[];
  assert.deepEqual(indexColumns.map((column) => column.name), ["content_hash"]);
  db.close();
});

test("a legacy V1 approvals table gains the nullable payload column", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  db.exec("CREATE TABLE approvals (id TEXT PRIMARY KEY, draft_id TEXT, revision INTEGER, signature TEXT)");
  // A real V1 database has the base tables; the fixture keeps only what the
  // later migrations touch: approvals (V2), asset_versions (V9 alter) and
  // assets (V11 index).
  db.exec("CREATE TABLE asset_versions (asset_id TEXT, version INTEGER, content_hash TEXT, classification TEXT, reason TEXT, created_at TEXT)");
  db.exec("CREATE TABLE assets (id TEXT PRIMARY KEY, content_hash TEXT)");
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', 'x')").run();
  assert.equal(migrate(db), 12); // V2..V13; V12 is recorded but skipped by skipIfColumn because fresh V10 already has `kind`
  const columns = db.prepare("PRAGMA table_info('approvals')").all() as { name: string }[];
  assert.equal(columns.filter((column) => column.name === "payload_json").length, 1);
  assert.equal(migrate(db), 0);
  db.close();
});

test("a pre-V12 agent_tokens table gains kind with a bearer default", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  db.exec("CREATE TABLE agent_tokens (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, capabilities_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, expires_at TEXT, last_used_at TEXT, revoked_at TEXT)");
  db.prepare("INSERT INTO agent_tokens (id, token_hash, name, created_at) VALUES ('agt_legacy', 'hash', 'legacy', 'x')").run();
  for (let version = 1; version <= 11; version++) {
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, 'prior', 'x')").run(version);
  }
  assert.equal(migrate(db), 2); // V12 (kind) + V13 (ui_sessions)
  const columns = db.prepare("PRAGMA table_info('agent_tokens')").all() as { name: string; dflt_value: string | null; notnull: number }[];
  const kind = columns.find((column) => column.name === "kind");
  assert.ok(kind);
  assert.equal(kind.notnull, 1);
  assert.equal(kind.dflt_value, "'bearer'");
  assert.equal((db.prepare("SELECT kind FROM agent_tokens WHERE id = 'agt_legacy'").get() as { kind: string }).kind, "bearer");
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

    assert.equal(repo.acquireJobLease(job.id, "worker", 60_000), true);
    assert.equal(repo.claimStepFlag(job.id, "publishAttempts.cont_1", "other"), false, "the owner is the fence");
    assert.equal(repo.claimStepFlag(job.id, "publishAttempts.cont_1", "worker"), true);
    assert.equal(repo.claimStepFlag(job.id, "publishAttempts.cont_1", "worker"), false);
    assert.equal(repo.claimStepFlag(job.id, "containers.pages.0.publishAttempted", "worker"), true);
    const steps = JSON.parse(repo.getJob(job.id).stepsJson) as {
      publishAttempts: Record<string, boolean>;
      containers: { pages: { publishAttempted?: boolean }[] };
    };
    assert.equal(steps.publishAttempts["cont_1"], true);
    assert.equal(steps.containers.pages[0]?.publishAttempted, true);
    assert.equal(repo.updateJobProgress(job.id, "other", "{}"), false, "lost ownership is never written");
    assert.equal(repo.updateJobProgress(job.id, "worker", JSON.stringify({ precheck: "ok" })), true);
    assert.equal(JSON.parse(repo.getJob(job.id).stepsJson).precheck, "ok");
    assert.throws(() => repo.claimStepFlag(job.id, "__proto__.polluted", "worker"), /invalid step flag path/);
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

test("the store never imports the publish layer", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../src/store/", import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
    const text = readFileSync(new URL(file, dir), "utf8");
    assert.doesNotMatch(text, /from "\.\.\/publish\//, `${file} must not import from publish/`);
  }
});
