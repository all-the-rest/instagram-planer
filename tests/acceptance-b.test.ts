/** Acceptance B: archive, provenance, coverage and ideas (synthetic fixtures). */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { computeCoverage } from "../src/archive/coverage.ts";
import { generateIdeas, ideaArticlesFromArchive } from "../src/archive/ideas.ts";
import { runMatching } from "../src/archive/matching.ts";
import { syncInstagram } from "../src/archive/sync.ts";
import { mergeByAlias, type SourceArticle } from "../src/sources/contract.ts";
import { freshRepo } from "./harness/fixtures.ts";
import { createMetaGraphMock, httpGraphError } from "./harness/meta-graph-mock.ts";

const now = () => new Date("2026-01-12T00:00:00Z");

test("B: a 17-photo article has one post, five confirmed carousel uses and twelve candidates", async () => {
  const { repo, close } = freshRepo();
  try {
    repo.upsertArticle({
      id: "ar_17", title: "Jubilaeum", canonicalUrl: "https://example.test/jubilaeum",
      eventDate: "2026-01-10", publicationState: "published",
    });
    const feed = Array.from({ length: 12 }, (_, index) => ({
      id: `f${index + 1}`, media_type: "IMAGE", timestamp: "2026-01-11T00:00:00Z", media_product_type: "FEED",
    }));
    const carousel = {
      id: "car", media_type: "CAROUSEL_ALBUM", timestamp: "2026-01-11T01:00:00Z",
      caption: "https://example.test/jubilaeum", media_product_type: "CAROUSEL",
    };
    const graph = createMetaGraphMock({
      pages: { "/ig-1/media": [{ data: [...feed, carousel] }] },
      children: { car: ["c1", "c2", "c3", "c4", "c5"] },
    });
    const summary = await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "full", now });
    assert.equal(summary.carouselChildren, 5);
    assert.equal(summary.mediaSeen, 18); // 12 feed photos + 1 carousel post + 5 children

    runMatching(repo);
    const posts = repo.listLinks({ kind: "article_post" });
    assert.equal(posts.length, 1, "children and loose photos must not become posts");
    repo.decideLink(posts[0]?.id ?? "", "confirmed");
    for (let index = 0; index < 5; index++) {
      repo.registerAsset({ id: `as_${index}`, classification: "green", contentHash: `h${index}` });
      repo.upsertLink({
        kind: "photo_media", assetId: `as_${index}`, mediaId: `c${index + 1}`,
        status: "confirmed", evidence: "own_publish", evidenceLevel: 1,
      });
    }
    const row = computeCoverage(repo)[0];
    assert.equal(row?.state, "feed_published");
    assert.equal(row?.linkedPostCount, 1);
    assert.equal(row?.linkedPhotoCount, 5);
    assert.equal(
      repo.listMedia().filter((media) => media["parent_id"] === null && media["id"] !== "car").length,
      12,
    );
  } finally {
    close();
  }
});

test("B: a late retrospective is matched by URL and keeps its real timestamp", () => {
  const { repo, close } = freshRepo();
  try {
    repo.upsertArticle({
      id: "ar_late", title: "Rueckblick", slugs: ["rueckblick"],
      canonicalUrl: "https://example.test/rueckblick", eventDate: "2025-11-20", publicationState: "published",
    });
    repo.upsertMedia({
      id: "late_1", accountId: "acc", mediaType: "IMAGE", productType: "FEED",
      caption: "https://example.test/rueckblick", timestampUtc: "2026-10-01T10:00:00Z", origin: "own",
    });
    runMatching(repo);
    const link = repo.listLinks({ kind: "article_post" })[0];
    assert.equal(link?.status, "proposed");
    assert.equal(link?.evidenceLevel, 2);
    repo.decideLink(link?.id ?? "", "confirmed");
    const row = computeCoverage(repo)[0];
    assert.equal(row?.state, "feed_published");
    assert.equal(row?.lastInstagramUse, "2026-10-01T10:00:00Z");
    assert.equal(row?.reasons.some((reason) => /never posted/u.test(reason)), false);
  } finally {
    close();
  }
});

test("B: reel, collaboration, current-only story and mere tags keep distinct provenance", async () => {
  const { repo, close } = freshRepo();
  try {
    const graph = createMetaGraphMock({ pages: { "/ig-1/media": [{ data: [] }] } });
    const summary = await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "full", now });
    assert.ok(summary.warnings.some((warning) => /24h/u.test(warning)));
    repo.upsertArticle({ id: "ar_x", title: "Event", publicationState: "published" });
    repo.upsertMedia({
      id: "reel_1", accountId: "acc", mediaType: "VIDEO", productType: "REEL",
      timestampUtc: "2026-01-11T00:00:00Z", origin: "own",
    });
    repo.upsertMedia({
      id: "col_1", accountId: "acc", mediaType: "IMAGE", productType: "FEED",
      timestampUtc: "2026-01-11T00:00:00Z", origin: "collaboration",
    });
    repo.upsertMedia({
      id: "tag_1", accountId: "acc", mediaType: "IMAGE", productType: "FEED",
      timestampUtc: "2026-01-11T00:00:00Z", origin: "manual",
    });
    for (const mediaId of ["reel_1", "col_1", "tag_1"]) {
      repo.upsertLink({
        kind: "article_post", articleId: "ar_x", mediaId, status: "confirmed",
        evidence: "manual", evidenceLevel: 1, manual: true,
      });
    }
    repo.registerAsset({ id: "as_tag", classification: "green", contentHash: "tag" });
    repo.upsertLink({
      kind: "photo_media", assetId: "as_tag", mediaId: "tag_1", status: "recheck",
      evidence: "visual", evidenceLevel: 4, provenanceNote: "mere tag; no confirmed use",
    });

    const ownFeed = computeCoverage(repo)[0];
    assert.equal(ownFeed?.state, "story_reel_or_collab");
    assert.equal(ownFeed?.covered, false);
    assert.equal(ownFeed?.linkedPhotoCount, 0);
    assert.equal(computeCoverage(repo, { definition: "any_presence" })[0]?.covered, true);
    assert.equal(computeCoverage(repo, { definition: "including_collaborations" })[0]?.covered, true);
  } finally {
    close();
  }
});

test("B: a missing video link and a partial import lower quality without inventing a hit", async () => {
  const { repo, close } = freshRepo();
  try {
    repo.upsertArticle({ id: "ar_video", title: "Video", publicationState: "published" });
    const graph = createMetaGraphMock({
      pages: { "/ig-1/media": [{ data: [{ id: "vid_1", media_type: "VIDEO", timestamp: "2026-01-11T00:00:00Z" }] }] },
      failGet: { "/ig-1/collaborative_media": httpGraphError(403, "permission denied") },
    });
    const summary = await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "full", now });
    assert.ok(summary.warnings.some((warning) => /collaborations unavailable/u.test(warning)));
    assert.equal(repo.getMedia("vid_1")?.["permalink"], null);
    const row = computeCoverage(repo)[0];
    assert.equal(row?.state, "no_hit_in_checked_range");
    assert.equal(row?.dataQuality, "partial");
    assert.ok(row?.reasons.some((reason) => /no match in the checked range/u.test(reason)));
  } finally {
    close();
  }
});

test("B: a rejected link survives re-import and an article move keeps the decision", async () => {
  const { repo, close } = freshRepo();
  try {
    repo.upsertArticle({
      id: "ar_old", title: "Alt", path: "/old", canonicalUrl: "https://example.test/old",
      publicationState: "published",
    });
    repo.upsertMedia({
      id: "m1", accountId: "acc", mediaType: "IMAGE", timestampUtc: "2026-01-01T00:00:00Z", origin: "own",
    });
    const created = repo.upsertLink({
      kind: "article_post", articleId: "ar_old", mediaId: "m1", status: "proposed",
      evidence: "text", evidenceLevel: 3,
    });
    repo.decideLink(created.link.id, "rejected");

    const graph = createMetaGraphMock({
      pages: {
        "/ig-1/media": [{
          data: [{
            id: "m1", media_type: "IMAGE", timestamp: "2026-01-02T00:00:00Z",
            caption: "https://example.test/old",
          }],
        }],
      },
    });
    await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "full", now });
    const afterSync = repo.listLinks({ kind: "article_post" });
    assert.equal(afterSync.length, 1);
    assert.equal(afterSync[0]?.status, "rejected");
    assert.equal(afterSync[0]?.manual, true);

    const result = runMatching(repo);
    assert.ok(result.conflicts >= 1);
    assert.equal(repo.listLinks({ kind: "article_post" })[0]?.status, "rejected");

    const source = (id: string, path: string, aliases: string[]): SourceArticle => ({
      articleId: id, path, aliases, slugs: [], title: id, publicationState: "published", tags: [],
      galleries: [], descriptions: {},
    });
    const merged = mergeByAlias([
      source("ar_old", "/old", []),
      source("ar_new", "/new", ["/old"]),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.articleId, "ar_new");
    assert.equal(repo.listLinks({ kind: "article_post" })[0]?.status, "rejected");
  } finally {
    close();
  }
});

test("B: an anniversary idea hides a planned duplicate and a blocked series", () => {
  const { repo, close } = freshRepo();
  try {
    for (const id of ["ar_due", "ar_planned", "ar_blocked"]) {
      repo.upsertArticle({ id, title: id, eventDate: "2025-11-18", publicationState: "published" });
    }
    const draft = repo.createDraft({ format: "feed", sourceKind: "article", sourceRef: "ar_planned" });
    repo.db.prepare(
      "INSERT INTO approvals (id, draft_id, revision, media_hashes_json, policy_state, signature, signer, created_at) VALUES ('ap', ?, 1, '[]', 'green', 's', 'human', 'x')",
    ).run(draft.id);
    repo.createJob({ draftId: draft.id, approvalId: "ap", approvedRevision: 1, mediaHashes: [] });
    repo.setFormatAvailability("ar_blocked", "feed", "blocked", { note: "Rechte offen" });

    const ideas = generateIdeas(ideaArticlesFromArchive(repo), { today: new Date("2026-11-10T12:00:00Z") });
    assert.deepEqual(ideas.map((idea) => idea.articleId), ["ar_due"]);
    assert.match(ideas[0]?.whyNow ?? "", /anniversary/u);
  } finally {
    close();
  }
});

test("B: sync after an own publish keeps the confirmed link and adds no duplicate", async () => {
  const { repo, close } = freshRepo();
  try {
    repo.upsertArticle({ id: "ar_pub", title: "Published", publicationState: "published" });
    repo.upsertMedia({
      id: "media_1", accountId: "acc", mediaType: "IMAGE", productType: "FEED",
      timestampUtc: "2026-01-10T12:30:00Z", origin: "own",
    });
    repo.upsertLink({
      kind: "article_post", articleId: "ar_pub", mediaId: "media_1", status: "confirmed",
      evidence: "own_publish", evidenceLevel: 1,
    });
    const graph = createMetaGraphMock({
      pages: {
        "/ig-1/media": [{
          data: [{
            id: "media_1", media_type: "IMAGE", timestamp: "2026-01-10T12:30:00Z", media_product_type: "FEED",
          }],
        }],
      },
    });
    const first = await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "full", now });
    assert.equal(first.mediaNew, 0);
    await syncInstagram({ repo, graph, accountId: "acc", igUserId: "ig-1", mode: "incremental", now });
    assert.equal(repo.countMedia(), 1);
    const link = repo.listLinks({ kind: "article_post" })[0];
    assert.equal(link?.status, "confirmed");
    assert.equal(link?.evidence, "own_publish");
    assert.equal(repo.getMedia("media_1")?.["origin"], "own");
  } finally {
    close();
  }
});
