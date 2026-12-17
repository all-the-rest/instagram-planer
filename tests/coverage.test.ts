import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { computeCoverage } from "../src/archive/coverage.ts";

function freshRepo(): Repository {
  const db = openDatabase(":memory:");
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')",
  ).run();
  return new Repository(db);
}

function article(repo: Repository, id = "ar_1"): void {
  repo.upsertArticle({ id, title: `Titel ${id}`, slugs: [id], eventDate: "2025-11-20", publicationState: "published" });
}

function media(repo: Repository, id: string, productType: string, origin = "own"): void {
  repo.upsertMedia({
    id, accountId: "acc", mediaType: "IMAGE", productType,
    timestampUtc: "2025-11-22T10:00:00Z", origin: origin as "own" | "collaboration",
  });
}

function link(repo: Repository, mediaId: string, status: "confirmed" | "proposed" = "confirmed"): void {
  repo.upsertLink({
    kind: "article_post", articleId: "ar_1", mediaId, status,
    evidence: status === "confirmed" ? "manual" : "text", evidenceLevel: status === "confirmed" ? 1 : 2,
    manual: status === "confirmed",
  });
}

function synced(repo: Repository, warnings: string[] = []): void {
  repo.upsertSyncState({ source: "instagram", lastSuccessAt: "2026-01-01T00:00:00Z", status: "idle", warnings });
}

test("confirmed own feed post is feed_published", () => {
  const repo = freshRepo();
  article(repo);
  media(repo, "m1", "FEED");
  link(repo, "m1");
  synced(repo);
  const row = computeCoverage(repo)[0];
  assert.equal(row?.state, "feed_published");
  assert.equal(row?.covered, true);
  assert.equal(row?.lastInstagramUse, "2025-11-22T10:00:00Z");
});

test("story-only presence is story_reel_or_collab and not covered by own_feed", () => {
  const repo = freshRepo();
  article(repo);
  media(repo, "s1", "STORY");
  link(repo, "s1");
  synced(repo);
  const ownFeed = computeCoverage(repo, { definition: "own_feed" })[0];
  assert.equal(ownFeed?.state, "story_reel_or_collab");
  assert.equal(ownFeed?.covered, false);
  const anyPresence = computeCoverage(repo, { definition: "any_presence" })[0];
  assert.equal(anyPresence?.covered, true);
});

test("collaboration counts only when the definition includes it", () => {
  const repo = freshRepo();
  article(repo);
  media(repo, "c1", "FEED", "collaboration");
  link(repo, "c1");
  synced(repo);
  assert.equal(computeCoverage(repo, { definition: "own_feed" })[0]?.covered, false);
  assert.equal(computeCoverage(repo, { definition: "including_collaborations" })[0]?.covered, true);
});

test("planned and draft states come from drafts and approved jobs", () => {
  const repo = freshRepo();
  article(repo);
  synced(repo);
  const draft = repo.createDraft({ format: "feed", sourceKind: "article", sourceRef: "ar_1" });
  assert.equal(computeCoverage(repo)[0]?.state, "draft_exists");

  repo.db
    .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap', ?, 1, '[]', 'green', 's', 'human', 'x')")
    .run(draft.id);
  repo.createJob({ draftId: draft.id, approvalId: "ap", approvedRevision: 1, mediaHashes: [] });
  const row = computeCoverage(repo)[0];
  assert.equal(row?.state, "planned");
  assert.equal(row?.plannedJobs, 1);
});

test("a publishing job still counts as planned", () => {
  const repo = freshRepo();
  article(repo);
  synced(repo);
  const draft = repo.createDraft({ format: "feed", sourceKind: "article", sourceRef: "ar_1" });
  repo.db
    .prepare("INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap', ?, 1, '[]', 'green', 's', 'human', 'x')")
    .run(draft.id);
  const job = repo.createJob({ draftId: draft.id, approvalId: "ap", approvedRevision: 1, mediaHashes: [] });
  repo.updateJob(job.id, { state: "publishing" });
  const row = computeCoverage(repo)[0];
  assert.equal(row?.state, "planned");
  assert.equal(row?.plannedJobs, 1);
});

test("open mapping suggestion is check_mapping", () => {
  const repo = freshRepo();
  article(repo);
  media(repo, "m1", "FEED");
  link(repo, "m1", "proposed");
  synced(repo);
  assert.equal(computeCoverage(repo)[0]?.state, "check_mapping");
});

test("no sync means coverage_unclear, not no_hit", () => {
  const repo = freshRepo();
  article(repo);
  const row = computeCoverage(repo)[0];
  assert.equal(row?.state, "coverage_unclear");
  assert.equal(row?.dataQuality, "partial");
});

test("synced without hits is no_hit_in_checked_range, partial warnings reduce quality", () => {
  const repo = freshRepo();
  article(repo);
  synced(repo);
  assert.equal(computeCoverage(repo)[0]?.state, "no_hit_in_checked_range");
  assert.equal(computeCoverage(repo)[0]?.dataQuality, "ok");

  synced(repo, ["stories are only the currently available ones"]);
  const row = computeCoverage(repo)[0];
  assert.equal(row?.dataQuality, "partial");
  assert.match(row?.reasons.join(" ") ?? "", /no match in the checked range/);
});

test("postponed or excluded series appear only with that state", () => {
  const repo = freshRepo();
  article(repo);
  synced(repo);
  repo.setFormatAvailability("ar_1", "feed", "deferred", { untilDate: "2026-03-01", note: "Rechte offen" });
  const row = computeCoverage(repo)[0];
  assert.equal(row?.state, "postponed_or_excluded");
});
