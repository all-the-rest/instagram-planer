import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergeByAlias, toAgentView, type SourceArticle } from "../src/sources/contract.ts";
import { FixtureContentSourceAdapter } from "../src/sources/fixture-adapter.ts";

function article(overrides: Partial<SourceArticle> = {}): SourceArticle {
  return {
    articleId: "ar_1",
    slugs: ["spielbericht"],
    title: "Spielbericht",
    publicationState: "published",
    tags: ["sport"],
    galleries: [
      { position: 0, images: [{ relativePath: "img/01.jpg", filename: "01.jpg" }, { relativePath: "img/02.jpg", filename: "02.jpg" }] },
    ],
    cover: { relativePath: "img/02.jpg", filename: "02.jpg" },
    descriptions: { "img/01.jpg": "Torjubel" },
    ...overrides,
  };
}

test("fixture adapter reads articles from json files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-src-"));
  try {
    writeFileSync(join(dir, "a.json"), JSON.stringify(article()));
    writeFileSync(join(dir, "b.json"), JSON.stringify(article({ articleId: "ar_2", title: "Zweiter" })));
    const adapter = new FixtureContentSourceAdapter(dir);
    const articles = await adapter.listArticles();
    assert.equal(articles.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent view contains opaque asset ids only, never filenames or paths", () => {
  const ids = new Map([
    ["img/01.jpg", "as_01"],
    ["img/02.jpg", "as_02"],
  ]);
  const view = toAgentView(article(), (path) => ids.get(path) ?? null);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("01.jpg"), false);
  assert.equal(serialized.includes("img/"), false);
  assert.equal(view.coverAssetId, "as_02");
  assert.deepEqual(view.galleries[0]?.assetIds, ["as_01", "as_02"]);
  assert.deepEqual(view.descriptions, { as_01: "Torjubel" });
  assert.equal(view.unresolvedImages, 0);
});

test("cover in gallery is reported once as cover but stays in the gallery order", () => {
  const view = toAgentView(article(), (path) => (path === "img/02.jpg" ? "as_02" : "as_01"));
  assert.equal(view.coverAssetId, "as_02");
  assert.deepEqual(view.galleries[0]?.assetIds, ["as_01", "as_02"]);
});

test("draft and published states stay distinguishable with evidence", () => {
  const draft = article({ publicationState: "draft" });
  const published = article({ publicationState: "published", publicationEvidence: "deploy-manifest" });
  assert.equal(toAgentView(draft, () => "as_1").publicationState, "draft");
  assert.equal(published.publicationEvidence, "deploy-manifest");
});

test("missing review list or unresolved images are counted, not hidden", () => {
  const withoutCover: SourceArticle = {
    articleId: "ar_x",
    slugs: [],
    title: "Ohne Cover",
    publicationState: "unknown",
    tags: [],
    galleries: [{ position: 0, images: [{ relativePath: "img/99.jpg", filename: "99.jpg" }] }],
    descriptions: {},
  };
  const view = toAgentView(withoutCover, () => null);
  assert.equal(view.unresolvedImages, 1);
  assert.deepEqual(view.galleries[0]?.assetIds, []);
  assert.equal(view.coverAssetId, null);
});

test("moved article paths are merged via aliases", () => {
  const oldArticle = article({ articleId: "ar_old", path: "/old/path", aliases: [] });
  const newArticle = article({ articleId: "ar_new", path: "/new/path", aliases: ["/old/path"] });
  const merged = mergeByAlias([oldArticle, newArticle]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.articleId, "ar_new");
  assert.equal(merged[0]?.galleries.length, 2);
  assert.ok(merged[0]?.aliases?.includes("/old/path"));
});
