import { strict as assert } from "node:assert";
import { test } from "node:test";
import { operatorOverview } from "../src/approval/stop-all.ts";
import { compareDelivery, deliveryEntries, type DeliveryEntry } from "../src/approval/delivery.ts";
import { startAppServer } from "../src/app/server.ts";
import { repoFixture } from "./harness/fixtures.ts";

const TOKEN = "profile-session-token";

function insertJob(
  repo: ReturnType<typeof repoFixture>["repo"],
  id: string,
  draftId: string,
  state: string,
  options: { scheduledUtc?: string | null; publishedAt?: string | null; error?: string | null } = {},
): void {
  repo.db
    .prepare(
      `INSERT INTO publish_jobs (id, draft_id, approval_id, account_id, state, scheduled_utc, approved_revision,
         media_hashes_json, published_at, error, created_at, updated_at)
       VALUES (?, ?, NULL, 'acc', ?, ?, 1, '[]', ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    )
    .run(id, draftId, state, options.scheduledUtc ?? null, options.publishedAt ?? null, options.error ?? null);
}

test("delivery projection includes planned, failed and published entries without raw errors", () => {
  const f = repoFixture();
  try {
    const draft = f.repo.getDraft(f.draftId);
    insertJob(f.repo, "pj_planned", f.draftId, "approved", { scheduledUtc: "2099-01-02T10:00:00.000Z" });
    insertJob(f.repo, "pj_failed", f.draftId, "failed", {
      scheduledUtc: "2099-01-03T10:00:00.000Z",
      error: "PRIVATE /Users/someone/secret.jpg token=abc",
    });
    insertJob(f.repo, "pj_published", f.draftId, "published", {
      scheduledUtc: "2026-12-01T10:00:00.000Z",
      publishedAt: "2026-12-01T10:05:00.000Z",
      error: "raw failure text that must not surface",
    });
    const target = f.repo.createPublishTarget({
      draftId: f.draftId,
      platform: "instagram",
      accountId: "acc",
      targetExternalId: "ig-1",
      approvedRevision: draft.revision,
      state: "approved",
      dueAt: "2099-01-04T10:00:00.000Z",
    });
    f.repo.setPublishTargetState(target.id, "published", {
      publishedAt: "2026-12-02T11:00:00.000Z",
      postId: "17999999999999999",
      permalink: "https://www.instagram.com/p/abc/",
      lastError: "another raw error",
    });
    f.repo.upsertMedia({
      id: "17900000000000001",
      accountId: "acc",
      mediaType: "IMAGE",
      caption: "Archiv-Beitrag",
      timestampUtc: "2026-11-30T09:00:00.000Z",
      permalink: "https://www.instagram.com/p/arch/",
      origin: "own",
    });

    const overview = operatorOverview(f.repo);
    const entry = overview.delivery.find((item) => item.draftId === f.draftId);
    assert.ok(entry !== undefined);
    // The published target wins over the planned/failed job rows.
    assert.equal(entry.state, "published");
    assert.equal(entry.publishedAt, "2026-12-02T11:00:00.000Z");
    assert.equal(entry.thumbnailAssetId, f.assetIds[0]);
    assert.equal(entry.kind, "post");
    // The stored target permalink is exposed; the raw error text is not.
    assert.equal(entry.permalink, "https://www.instagram.com/p/abc/");
    assert.deepEqual(entry.contactAssetIds, f.assetIds.slice(0, 4));
    assert.equal(entry.imageCount, f.assetIds.length);

    const archive = overview.delivery.find((item) => item.mediaId === "17900000000000001");
    assert.ok(archive !== undefined);
    assert.equal(archive.draftId, null);
    assert.equal(archive.state, "published");
    assert.equal(archive.format, "feed");
    assert.equal(archive.thumbnailAssetId, null);
    assert.equal(archive.permalink, "https://www.instagram.com/p/arch/");

    const json = JSON.stringify(overview.delivery);
    for (const forbidden of ["secret.jpg", "token=abc", "raw failure text", "another raw error"]) {
      assert.equal(json.includes(forbidden), false, forbidden);
    }
    // Only the stored public permalinks may be URLs in the projection: strip
    // them and no other URL may remain anywhere in the JSON.
    const permalinks = overview.delivery.flatMap((item) => (item.permalink ? [item.permalink] : []));
    assert.deepEqual([...permalinks].sort(), [
      "https://www.instagram.com/p/abc/",
      "https://www.instagram.com/p/arch/",
    ]);
    const withoutPermalinks = permalinks.reduce((text, permalink) => text.split(permalink).join(""), json);
    assert.doesNotMatch(withoutPermalinks, /https?:\/\//u);
    // Read-only: nothing was transitioned or added by the projection.
    assert.equal(f.repo.getJob("pj_published").state, "published");
    assert.equal(f.repo.getJob("pj_failed").state, "failed");
    assert.equal(f.repo.listJobs().length, 3);
  } finally {
    f.close();
  }
});

test("delivery projection keeps a story a story and orders delivered before planned", () => {
  const f = repoFixture({ format: "story" });
  try {
    insertJob(f.repo, "pj_old", f.draftId, "published", {
      scheduledUtc: "2026-11-01T10:00:00.000Z",
      publishedAt: "2026-11-01T10:01:00.000Z",
    });
    // A plain draft without schedule or job is not part of the delivery preview.
    const plain = f.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "nur Entwurf" });
    const entries = deliveryEntries(f.repo);
    const story = entries.find((item) => item.draftId === f.draftId);
    assert.ok(story !== undefined);
    assert.equal(story.kind, "story");
    assert.equal(story.state, "published");
    assert.equal(story.publishedAt, "2026-11-01T10:01:00.000Z");
    assert.equal(entries.some((item) => item.draftId === plain.id), false);

    // A legacy published status without a job row is still shown as published.
    f.repo.updateDraft(plain.id, plain.revision, { status: "published" });
    const legacy = deliveryEntries(f.repo).find((item) => item.draftId === plain.id);
    assert.ok(legacy !== undefined);
    assert.equal(legacy.state, "published");

    const sample = (state: DeliveryEntry["state"], at: string): DeliveryEntry => ({
      draftId: "d", kind: "post", format: "feed", accountId: "acc", state,
      scheduledUtc: at, dueAt: null, publishedAt: null, thumbnailAssetId: null, mediaId: null, title: "t",
      permalink: null, seriesRef: null, contactAssetIds: [], imageCount: 1,
    });
    const sorted = [
      sample("scheduled", "2099-01-01T10:00:00.000Z"),
      sample("published", "2026-01-01T10:00:00.000Z"),
      sample("published", "2026-02-01T10:00:00.000Z"),
      sample("failed", "2026-03-01T10:00:00.000Z"),
    ].sort(compareDelivery);
    assert.deepEqual(sorted.map((item) => item.scheduledUtc), [
      "2026-02-01T10:00:00.000Z",
      "2026-01-01T10:00:00.000Z",
      "2026-03-01T10:00:00.000Z",
      "2099-01-01T10:00:00.000Z",
    ]);
  } finally {
    f.close();
  }
});

test("archive entries are per account, deduplicated and only timed entries are terminable", () => {
  const f = repoFixture();
  try {
    // Approved without a schedule is "geplant", not "terminiert".
    const plain = f.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "ohne Zeit" });
    f.repo.updateDraft(plain.id, plain.revision, { status: "approved" });
    const planned = deliveryEntries(f.repo).find((item) => item.draftId === plain.id);
    assert.ok(planned !== undefined);
    assert.equal(planned.state, "planned");
    assert.equal(planned.scheduledUtc, null);

    f.repo.upsertAccount({ id: "acc2", loginMethod: "instagram_login", externalAccountId: "ig-2", username: "zwei" });
    const media = (id: string, accountId: string, at: string) => f.repo.upsertMedia({
      id, accountId, mediaType: "IMAGE", timestampUtc: at, origin: "own",
    });
    media("1001", "acc", "2026-01-01T00:00:00.000Z");
    media("1002", "acc", "2026-02-01T00:00:00.000Z");
    media("2001", "acc2", "2025-12-01T00:00:00.000Z");
    // 1002 is already represented by the draft's published target: no second tile.
    const target = f.repo.createPublishTarget({
      draftId: f.draftId, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: f.repo.getDraft(f.draftId).revision, state: "approved",
      dueAt: "2026-03-01T10:00:00.000Z",
    });
    f.repo.setPublishTargetState(target.id, "published", {
      publishedAt: "2026-03-01T10:05:00.000Z", postId: "1002",
    });

    // One archive item per account: the limit applies after filtering, so the
    // second account is not cut away by the first account's history.
    const limited = deliveryEntries(f.repo, { archiveLimit: 1 })
      .filter((item) => item.mediaId !== null)
      .map((item) => item.mediaId)
      .sort();
    assert.deepEqual(limited, ["1001", "2001"]);

    // A draft without an account inherits the archive account of its published
    // media, so the deduplicated tile does not vanish under that account filter.
    const orphan = f.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "ohne Konto" });
    const orphanTarget = f.repo.createPublishTarget({
      draftId: orphan.id, platform: "instagram", accountId: "acc2", targetExternalId: "ig-2",
      approvedRevision: orphan.revision, state: "approved", dueAt: "2026-04-01T10:00:00.000Z",
    });
    f.repo.setPublishTargetState(orphanTarget.id, "published", {
      publishedAt: "2026-04-01T10:05:00.000Z", postId: "3001",
    });
    media("3001", "acc2", "2026-04-01T10:05:00.000Z");
    const after = deliveryEntries(f.repo);
    assert.equal(after.find((item) => item.draftId === orphan.id)?.accountId, "acc2");
    assert.equal(after.some((item) => item.mediaId === "3001"), false);
  } finally {
    f.close();
  }
});

test("delivery projection extends with existing stored references and carousel children", () => {
  const f = repoFixture({ format: "carousel" });
  try {
    // Children of one carousel come from the same single listMedia pass.
    f.repo.upsertMedia({
      id: "parent", accountId: "acc", mediaType: "CAROUSEL_ALBUM", caption: "Serie",
      timestampUtc: "2026-05-01T10:00:00.000Z", origin: "own",
    });
    for (let index = 0; index < 5; index++) {
      f.repo.upsertMedia({
        id: "child-" + index, accountId: "acc", mediaType: "IMAGE",
        timestampUtc: "2026-05-01T10:00:0" + index + ".000Z", origin: "own",
        parentId: "parent", childPosition: index,
      });
    }
    const parent = deliveryEntries(f.repo).find((item) => item.mediaId === "parent");
    assert.ok(parent !== undefined);
    assert.equal(parent.imageCount, 5);
    // The stored Graph type maps onto the draft format vocabulary.
    assert.equal(parent.format, "carousel");
    f.repo.upsertMedia({
      id: "reel-1", accountId: "acc", mediaType: "VIDEO", productType: "REEL",
      timestampUtc: "2026-05-02T10:00:00.000Z", origin: "own",
    });
    assert.equal(deliveryEntries(f.repo).find((item) => item.mediaId === "reel-1")?.format, "reel");

    // Series reference comes from the draft source; a private path never leaks.
    const series = f.repo.createDraft({ format: "feed", sourceKind: "article", sourceRef: "art_1", caption: "Serie" });
    insertJob(f.repo, "pj_series", series.id, "approved", { scheduledUtc: "2099-02-01T10:00:00.000Z" });
    const privateDraft = f.repo.createDraft({ format: "feed", sourceKind: "folder", sourceRef: "/Users/someone/secret", caption: "Privat" });
    insertJob(f.repo, "pj_private", privateDraft.id, "approved", { scheduledUtc: "2099-02-02T10:00:00.000Z" });
    const entries = deliveryEntries(f.repo);
    assert.equal(entries.find((item) => item.draftId === series.id)?.seriesRef, "art_1");
    assert.equal(entries.find((item) => item.draftId === privateDraft.id)?.seriesRef, null);

    // A non-http permalink is dropped instead of becoming an href.
    f.repo.upsertMedia({
      id: "bad-link", accountId: "acc", mediaType: "IMAGE",
      timestampUtc: "2026-06-01T10:00:00.000Z", permalink: "javascript:alert(1)", origin: "own",
    });
    assert.equal(deliveryEntries(f.repo).find((item) => item.mediaId === "bad-link")?.permalink, null);
  } finally {
    f.close();
  }
});

test("the schedule PATCH stays the only write path; no approve/publish/stop-all routes exist", async () => {
  const f = repoFixture();
  const running = await startAppServer({ config: f.config, repo: f.repo, sessionToken: TOKEN });
  try {
    const auth = { "content-type": "application/json", "x-session-token": TOKEN };
    for (const endpoint of [
      { method: "POST", path: `/api/v1/drafts/${f.draftId}/approve` },
      { method: "POST", path: `/api/v1/drafts/${f.draftId}/publish` },
      { method: "POST", path: `/api/v1/drafts/${f.draftId}/schedule` },
      { method: "POST", path: "/api/v1/stop-all" },
    ]) {
      const response = await fetch(`${running.url}${endpoint.path}`, {
        method: endpoint.method,
        headers: auth,
        body: JSON.stringify({ scheduleLocal: "2099-01-01T10:00" }),
      });
      assert.equal(response.status, 404, `${endpoint.method} ${endpoint.path}`);
    }

    const revision = f.repo.getDraft(f.draftId).revision;
    const patched = await fetch(`${running.url}/api/v1/drafts/${f.draftId}`, {
      method: "PATCH",
      headers: { ...auth, "if-match": `"${revision}"` },
      body: JSON.stringify({ scheduleLocal: "2099-01-02T18:30" }),
    });
    assert.equal(patched.status, 200);
    assert.equal(f.repo.getDraft(f.draftId).scheduleLocal, "2099-01-02T18:30");
    assert.ok(f.repo.getDraft(f.draftId).scheduleUtc);

    // The same PATCH without a revision is refused: no blind overwrite.
    const stale = await fetch(`${running.url}/api/v1/drafts/${f.draftId}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ scheduleLocal: "2099-01-03T18:30" }),
    });
    assert.equal(stale.status, 400);
  } finally {
    await running.close();
    f.close();
  }
});
