import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { evaluateTextMatch, runMatching, type ArticleRecord, type MediaRecord } from "../src/archive/matching.ts";

function article(overrides: Partial<ArticleRecord> = {}): ArticleRecord {
  return {
    id: "ar_1",
    title: "Spielbericht SV Beispiel",
    slugs: ["spielbericht-sv-beispiel"],
    canonicalUrl: "https://example.test/spielbericht",
    eventDate: "2025-11-20",
    tags: ["fußball"],
    ...overrides,
  };
}

function media(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    id: "m1",
    caption: "",
    timestampUtc: "2025-11-22T10:00:00Z",
    mediaType: "IMAGE",
    origin: "own",
    parentId: null,
    ...overrides,
  };
}

function freshRepo(): Repository {
  const db = openDatabase(":memory:");
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')",
  ).run();
  return new Repository(db);
}

test("canonical URL in caption is level 2 and may auto-link when unambiguous", () => {
  const result = evaluateTextMatch(article(), media({ caption: "Neuer Beitrag: https://example.test/spielbericht" }));
  assert.equal(result?.level, 2);
  assert.equal(result?.autoLink, true);
});

test("shared slug path counts as URL evidence too", () => {
  const result = evaluateTextMatch(article({ canonicalUrl: null }), media({ caption: "siehe /spielbericht-sv-beispiel/" }));
  assert.equal(result?.level, 2);
});

test("multiple distinctive terms are level 3 and never auto-link", () => {
  const result = evaluateTextMatch(article(), media({ caption: "Spielbericht vom SV Beispiel – Fußball!" }));
  assert.equal(result?.level, 3);
  assert.equal(result?.autoLink, false);
});

test("two terms need a near event date; a far date is no hit", () => {
  const near = evaluateTextMatch(article(), media({ caption: "Spielbericht SV Beispiel", timestampUtc: "2025-12-01T00:00:00Z" }));
  assert.equal(near?.level, 3);
  const far = evaluateTextMatch(article(), media({ caption: "Spielbericht SV Beispiel", timestampUtc: "2026-06-01T00:00:00Z" }));
  assert.equal(far, null);
});

test("a single weak signal (hashtag/team/month) is not a hit", () => {
  assert.equal(evaluateTextMatch(article(), media({ caption: "#fußball im November" })), null);
});

test("carousel children are never treated as posts", () => {
  assert.equal(evaluateTextMatch(article(), media({ parentId: "m_parent" })), null);
});

test("runMatching persists suggestions and counts evidence levels", () => {
  const repo = freshRepo();
  repo.upsertArticle({ id: "ar_1", title: "Spielbericht SV Beispiel", slugs: ["spielbericht"], canonicalUrl: "https://example.test/spielbericht", eventDate: "2025-11-20", tags: ["fußball"] });
  repo.upsertMedia({ id: "m1", accountId: "acc", mediaType: "IMAGE", caption: "https://example.test/spielbericht", timestampUtc: "2025-11-22T10:00:00Z", origin: "own" });
  repo.upsertMedia({ id: "m2", accountId: "acc", mediaType: "IMAGE", caption: "Spielbericht SV Beispiel Fußball", timestampUtc: "2025-11-23T10:00:00Z", origin: "own" });
  repo.upsertMedia({ id: "m3", accountId: "acc", mediaType: "IMAGE", caption: "#fußball", timestampUtc: "2025-11-24T10:00:00Z", origin: "own" });

  const result = runMatching(repo);
  assert.equal(result.byLevel[2], 1);
  assert.equal(result.byLevel[3], 1);
  const links = repo.listLinks({ kind: "article_post" });
  assert.equal(links.length, 2);
  assert.ok(links.some((l) => l.mediaId === "m1" && l.evidenceLevel === 2));
  assert.ok(links.some((l) => l.mediaId === "m2" && l.status === "recheck"));
  assert.equal(links.some((l) => l.mediaId === "m3"), false);
});

test("ambiguous URL across two articles is not auto-linked", () => {
  const repo = freshRepo();
  repo.upsertArticle({ id: "ar_1", title: "A", slugs: [], canonicalUrl: "https://example.test/shared" });
  repo.upsertArticle({ id: "ar_2", title: "B", slugs: [], canonicalUrl: "https://example.test/shared" });
  repo.upsertMedia({ id: "m1", accountId: "acc", mediaType: "IMAGE", caption: "https://example.test/shared", timestampUtc: "2025-11-22T10:00:00Z", origin: "own" });
  const result = runMatching(repo);
  assert.equal(result.ambiguousUrls, 2);
  assert.ok(repo.listLinks({ kind: "article_post" }).every((l) => l.status === "recheck"));
});

test("manual confirmed decision survives re-matching and contradictions are reported", () => {
  const repo = freshRepo();
  repo.upsertArticle({ id: "ar_1", title: "Titel", slugs: [], canonicalUrl: "https://example.test/a" });
  repo.upsertMedia({ id: "m1", accountId: "acc", mediaType: "IMAGE", caption: "https://example.test/a", timestampUtc: "2025-11-22T10:00:00Z", origin: "own" });

  const first = repo.upsertLink({ kind: "article_post", articleId: "ar_1", mediaId: "m1", status: "proposed", evidence: "text", evidenceLevel: 3 });
  repo.decideLink(first.link.id, "rejected");

  const result = runMatching(repo);
  assert.equal(result.conflicts, 1);
  const link = repo.listLinks({ kind: "article_post" })[0];
  assert.equal(link?.status, "rejected");
  assert.equal(link?.manual, true);
});

test("existing own-publish link counts as level 1 evidence", () => {
  const repo = freshRepo();
  repo.upsertArticle({ id: "ar_1", title: "Titel", slugs: [] });
  repo.upsertMedia({ id: "m1", accountId: "acc", mediaType: "IMAGE", timestampUtc: "2025-11-22T10:00:00Z", origin: "own" });
  repo.upsertLink({ kind: "article_post", articleId: "ar_1", mediaId: "m1", status: "confirmed", evidence: "own_publish", evidenceLevel: 1 });
  const result = runMatching(repo);
  assert.ok(result.byLevel[1] >= 1);
});
