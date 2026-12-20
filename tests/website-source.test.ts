import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import {
  assertPublicTarget,
  fetchWebsiteFeed,
  isAllowedByRobots,
  normalizeCanonicalUrl,
  parseWebsiteFeed,
} from "../src/sources/website.ts";
import {
  articleIdForPost,
  listSourceSnapshots,
  syncWebsiteFeed,
} from "../src/sources/website-sync.ts";
import { updateOpenDraftProposal } from "../src/proposals/proposals.ts";

const RSS = `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
<channel><title>Mein Blog</title>
<item>
  <title>Herbst &amp; Licht</title>
  <link>https://example.test/herbst/</link>
  <guid isPermaLink="false">post-1</guid>
  <description><![CDATA[<p>Ein <b>Text</b>.</p><img src="https://example.test/a.jpg">]]></description>
  <pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate>
  <media:content url="https://example.test/b.jpg"/>
</item>
<item>
  <title>Doppelt</title>
  <link>https://example.test/herbst</link>
  <guid>post-1-duplicate</guid>
</item>
</channel></rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom-Feed</title>
<entry>
  <id>tag:example.test,2026:2</id>
  <title>Zweiter Beitrag</title>
  <link rel="alternate" href="https://example.test/zwei"/>
  <link rel="enclosure" href="https://example.test/c.jpg"/>
  <content type="html">&lt;p&gt;Hallo &amp; willkommen&lt;/p&gt;</content>
  <updated>2026-12-19T08:30:00Z</updated>
</entry>
</feed>`;

function jsonResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/rss+xml" }, ...init });
}

test("RSS and Atom posts normalize to stable ids, text and referenced media", () => {
  const rss = parseWebsiteFeed(RSS, "https://example.test/feed.xml");
  assert.equal(rss.title, "Mein Blog");
  assert.equal(rss.posts.length, 1, "same canonical URL is de-duplicated");
  const first = rss.posts[0];
  assert.ok(first);
  assert.equal(first.externalId, "https://example.test/herbst", "canonical URL is the stable id");
  assert.equal(first.title, "Herbst & Licht");
  assert.match(first.text, /Ein Text\./u);
  assert.deepEqual([...first.mediaUrls].sort(), ["https://example.test/a.jpg", "https://example.test/b.jpg"]);
  assert.equal(first.publishedAt, "2026-12-18T10:00:00.000Z");

  const atom = parseWebsiteFeed(ATOM, "https://example.test/atom.xml");
  assert.equal(atom.title, "Atom-Feed");
  assert.equal(atom.posts.length, 1);
  const second = atom.posts[0];
  assert.ok(second);
  assert.equal(second.externalId, "https://example.test/zwei");
  assert.equal(second.guid, "tag:example.test,2026:2");
  assert.match(second.text, /Hallo & willkommen/u);
  assert.deepEqual(second.mediaUrls, ["https://example.test/c.jpg"]);
  assert.equal(second.updatedAt, "2026-12-19T08:30:00.000Z");
});

test("canonical URLs and robots rules are evaluated conservatively", () => {
  assert.equal(
    normalizeCanonicalUrl("HTTPS://Example.TEST:443/herbst/?a=1#frag"),
    "https://example.test/herbst?a=1",
  );
  assert.equal(normalizeCanonicalUrl("javascript:alert(1)"), null);
  const robots = "User-agent: *\nDisallow: /privat\n\nUser-agent: igplan\nDisallow: /feed\nAllow: /feed/offen\n";
  assert.equal(isAllowedByRobots(robots, "/feed", "igplan/0.1"), false);
  assert.equal(isAllowedByRobots(robots, "/feed/offen", "igplan/0.1"), true);
  assert.equal(isAllowedByRobots(robots, "/privat/x", "igplan/0.1"), true, "the specific group replaces *");
  assert.equal(isAllowedByRobots(robots, "/beliebig", "igplan/0.1"), true);
});

test("fetch respects robots, size caps, content type and reachability", async () => {
  const seen: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /feed\n", { status: 200 });
    return jsonResponse(RSS);
  };
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn }),
    (error: unknown) => error instanceof AppError && error.code === "policy",
  );

  const allowAll: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt") ? new Response("", { status: 404 }) : jsonResponse(RSS);
  const feed = await fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: allowAll });
  assert.equal(feed.posts.length, 1);
  assert.ok(seen.length >= 1);

  const oversized: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt")
      ? new Response("", { status: 404 })
      : jsonResponse(RSS, { headers: { "content-type": "application/rss+xml", "content-length": "999999" } });
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: oversized, maxBytes: 100 }),
    (error: unknown) => error instanceof AppError && error.code === "validation",
  );

  const wrongType: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt")
      ? new Response("", { status: 404 })
      : jsonResponse("<html>nein</html>", { headers: { "content-type": "text/html" } });
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: wrongType }),
    (error: unknown) => error instanceof AppError && error.code === "validation",
  );

  const notFeed: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt")
      ? new Response("", { status: 404 })
      : jsonResponse("<xml><nichts/></xml>");
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: notFeed }),
    (error: unknown) => error instanceof AppError && error.code === "validation",
  );

  const down: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt") ? new Response("", { status: 404 }) : new Response("", { status: 503 });
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: down }),
    (error: unknown) => error instanceof AppError && error.code === "unavailable",
  );
});

function seededRepo(): Repository {
  const repo = new Repository(openDatabase(":memory:"));
  const account = repo.upsertAccount({
    id: "acct_web", loginMethod: "instagram_login", externalAccountId: "ig_web", username: "web_test",
  });
  repo.upsertMedia({
    id: "media_1", accountId: account.id, mediaType: "IMAGE", timestampUtc: "2026-12-01T10:00:00Z", origin: "own",
  });
  repo.registerAsset({ id: "as_web_a", classification: "green", contentHash: "ha" });
  repo.registerAsset({ id: "as_web_b", classification: "green", contentHash: "hb" });
  repo.upsertLink({
    kind: "photo_media", assetId: "as_web_a", mediaId: "media_1",
    status: "confirmed", evidence: "own_publish", evidenceLevel: 1,
  });
  repo.upsertLink({
    kind: "photo_media", assetId: "as_web_b", mediaId: "media_1",
    status: "confirmed", evidence: "own_publish", evidenceLevel: 1,
  });
  const post = parseWebsiteFeed(RSS).posts[0];
  assert.ok(post);
  const articleId = articleIdForPost(post);
  repo.upsertArticle({ id: articleId, canonicalUrl: post.canonicalUrl, title: post.title, publicationState: "published" });
  repo.upsertLink({
    kind: "article_post", articleId, mediaId: "media_1",
    status: "confirmed", evidence: "manual", evidenceLevel: 1, manual: true,
  });
  return repo;
}

test("a first fetch proposes once; re-fetch is unchanged; an edit updates the same proposal", () => {
  const repo = seededRepo();
  const feed = parseWebsiteFeed(RSS);

  const first = syncWebsiteFeed(repo, feed);
  assert.equal(first.created, 1);
  assert.equal(first.proposalIds.length, 1);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM source_snapshots").get()?.["n"]), 1);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 1);
  const proposalId = first.proposalIds[0];
  assert.ok(proposalId);
  assert.equal(listSourceSnapshots(repo)[0]?.proposalId, proposalId);

  const second = syncWebsiteFeed(repo, feed);
  assert.equal(second.created, 0);
  assert.equal(second.unchanged, 1);
  assert.equal(second.proposalIds.length, 0, "an unchanged post is never proposed twice");
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 1);

  const edited = parseWebsiteFeed(RSS.replace("Herbst &amp; Licht", "Herbstlicht neu"));
  const third = syncWebsiteFeed(repo, edited);
  assert.equal(third.updated, 1);
  assert.equal(third.created, 0);
  assert.deepEqual(third.proposalIds, [proposalId]);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM source_snapshots").get()?.["n"]), 1);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 1);
  const proposal = repo.db.prepare("SELECT caption FROM draft_proposals WHERE id = ?").get(proposalId);
  assert.equal(proposal?.["caption"], "Herbstlicht neu");
  assert.equal(listSourceSnapshots(repo)[0]?.state, "changed");

  repo.db.close();
});

test("media and links inside CDATA are still found", () => {
  const feed = parseWebsiteFeed(`<rss><channel><item>
    <title>CDATA-Medien</title>
    <link>https://example.test/post/</link>
    <description><![CDATA[<img src="https://example.test/bild.jpg">]]></description>
    <enclosure url="https://example.test/audio.jpg"/>
  </item></channel></rss>`);
  assert.deepEqual(feed.posts[0]?.mediaUrls, [
    "https://example.test/audio.jpg",
    "https://example.test/bild.jpg",
  ]);
});

test("a post without local media is stored as a snapshot with a warning, never as a media-less proposal", () => {
  const repo = new Repository(openDatabase(":memory:"));
  const feed = parseWebsiteFeed(ATOM);
  const result = syncWebsiteFeed(repo, feed);
  assert.equal(result.created, 1);
  assert.equal(result.proposalIds.length, 0);
  assert.match(result.warnings.join("\n"), /no local media/u);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM source_snapshots").get()?.["n"]), 1);
  assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 0);
  repo.db.close();
});

test("an open proposal is never updated to empty, red or handle-bearing content", () => {
  const repo = seededRepo();
  const first = syncWebsiteFeed(repo, parseWebsiteFeed(RSS));
  const proposalId = first.proposalIds[0];
  assert.ok(proposalId);
  // The same rules as creation apply: an empty list and a red asset are refused.
  assert.throws(() => updateOpenDraftProposal(repo, proposalId, { format: "feed", assetIds: [], caption: "leer" }));
  repo.registerAsset({ id: "as_web_red", classification: "red", contentHash: "hr" });
  assert.throws(() => updateOpenDraftProposal(repo, proposalId, {
    format: "feed", assetIds: ["as_web_red"], caption: "rot",
  }));
  const row = repo.db.prepare("SELECT asset_ids_json FROM draft_proposals WHERE id = ?").get(proposalId);
  assert.equal(JSON.parse(String(row?.["asset_ids_json"])).length, 2, "the proposal keeps its valid content");
  repo.db.close();
});

test("non-public feed targets and redirects are refused", async () => {
  for (const url of [
    "http://127.0.0.1/feed", "http://[::1]/feed", "http://[::ffff:127.0.0.1]/feed",
    "http://[64:ff9b::a9fe:a9fe]/feed", "http://169.254.169.254/", "http://localhost/feed",
    "https://user:secret@example.test/feed",
  ]) {
    assert.throws(() => assertPublicTarget(new URL(url)), AppError, url);
  }
  assert.doesNotThrow(() => assertPublicTarget(new URL("https://example.test/feed")));

  const redirector: typeof fetch = async (input) =>
    String(input).endsWith("/robots.txt")
      ? new Response("", { status: 404 })
      : new Response("", { status: 302, headers: { location: "http://127.0.0.1/feed" } });
  await assert.rejects(
    fetchWebsiteFeed({ url: "https://example.test/feed.xml", fetchFn: redirector }),
    (error: unknown) => error instanceof AppError && error.code === "policy",
  );
});

test("hostile feed input stays linear", () => {
  // Unclosed CDATA, items, scripts and title tags used to rescan to the end for
  // every opener (quadratic). 300 KB must parse in milliseconds, not minutes.
  const hostile = `<rss><channel>${"<![CDATA[".repeat(30_000)}${"<item>".repeat(20_000)}${"<script>".repeat(20_000)}</channel></rss>`;
  const started = performance.now();
  const feed = parseWebsiteFeed(hostile);
  const elapsed = performance.now() - started;
  assert.equal(feed.posts.length, 0);
  assert.ok(elapsed < 5_000, `parsing took ${Math.round(elapsed)} ms`);

  // Repeated unclosed <title> in the channel and in an item: each tag lookup
  // must stop at the next close tag instead of rescanning the whole input.
  const titles = `<rss><channel>${"<title>".repeat(25_000)}</channel><channel><item>${"<title>".repeat(25_000)}</item></channel></rss>`;
  const startedTitles = performance.now();
  parseWebsiteFeed(titles);
  const elapsedTitles = performance.now() - startedTitles;
  assert.ok(elapsedTitles < 5_000, `title parsing took ${Math.round(elapsedTitles)} ms`);

  // Hostile text content and attribute soup: a `<` or `<link ` without a
  // closing `>` must not make the markup/media scan rescan to the end.
  const hostileText = `<rss><channel><item><title><![CDATA[${"<".repeat(120_000)}]]></title>` +
    `<description>${"<link ".repeat(20_000)}${"<img src='".repeat(10_000)}</description></item></channel></rss>`;
  const startedText = performance.now();
  parseWebsiteFeed(hostileText);
  const elapsedText = performance.now() - startedText;
  assert.ok(elapsedText < 5_000, `text parsing took ${Math.round(elapsedText)} ms`);
});
