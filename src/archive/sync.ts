import type { Repository } from "../store/repository.ts";
import type { GraphClient, GraphPage } from "./meta-graph.ts";

/**
 * Read-only Instagram archive sync.
 *
 * - Paging follows Meta's cursors, checkpoints after every page, and resumes
 *   from a valid cursor. Expired cursors restart the source safely.
 * - Upserts are idempotent by media ID, so an edited post or a repeated run
 *   never duplicates entries.
 * - An empty response never deletes confirmed links.
 * - Coverage limits (10k recent media, stories only ~24h, accepted
 *   collaborations only) are reported as warnings, never hidden.
 */

export interface SyncOptions {
  repo: Repository;
  graph: GraphClient;
  accountId: string;
  igUserId: string;
  mode?: "full" | "incremental";
  now?: () => Date;
  /** Safety cap for tests and misbehaving paging. */
  maxPages?: number;
}

export interface SyncSummary {
  accountId: string;
  pages: number;
  mediaSeen: number;
  mediaNew: number;
  carouselChildren: number;
  collaborations: number;
  stories: number;
  warnings: string[];
  coveredFrom: string | null;
  coveredTo: string | null;
  resumedFromCursor: boolean;
}

const MEDIA_FIELDS = "id,caption,media_type,timestamp,permalink,media_product_type";

export async function syncInstagram(options: SyncOptions): Promise<SyncSummary> {
  const { repo, graph, accountId, igUserId } = options;
  const now = options.now ?? (() => new Date());
  const maxPages = options.maxPages ?? 100;
  const mode = options.mode ?? "incremental";

  const previous = repo.getSyncState("instagram");
  const previousCursor = previous?.["cursor_json"] ? String(previous["cursor_json"]) : null;
  let after: string | undefined;
  let resumedFromCursor = false;
  if (mode === "incremental" && previousCursor) {
    try {
      const parsed = JSON.parse(previousCursor) as { mediaAfter?: string };
      if (parsed.mediaAfter) {
        after = parsed.mediaAfter;
        resumedFromCursor = true;
      }
    } catch {
      after = undefined;
    }
  }

  const warnings: string[] = [
    "media list is limited to the most recent items documented by Meta (~10k)",
  ];
  const summary: SyncSummary = {
    accountId, pages: 0, mediaSeen: 0, mediaNew: 0,
    carouselChildren: 0, collaborations: 0, stories: 0,
    warnings, coveredFrom: previous?.["covered_from"] ? String(previous["covered_from"]) : null,
    coveredTo: null, resumedFromCursor,
  };

  const timestamps: string[] = [];
  const upsertItem = (item: Record<string, unknown>, origin: "own" | "collaboration", parentId?: string, position?: number): string => {
    const id = item["id"];
    if (typeof id !== "string" && typeof id !== "number") throw new Error("media without id");
    const mediaId = String(id);
    const result = repo.upsertMedia({
      id: mediaId,
      accountId,
      mediaType: String(item["media_type"] ?? "UNKNOWN"),
      productType: item["media_product_type"] == null ? null : String(item["media_product_type"]),
      caption: item["caption"] == null ? null : String(item["caption"]),
      timestampUtc: String(item["timestamp"] ?? now().toISOString()),
      permalink: item["permalink"] == null ? null : String(item["permalink"]),
      origin,
      parentId: parentId ?? null,
      childPosition: position ?? null,
    });
    summary.mediaSeen++;
    if (result.created) summary.mediaNew++;
    if (item["timestamp"]) timestamps.push(String(item["timestamp"]));
    return mediaId;
  };

  // ------------------------------------------------------------- own media
  let page: GraphPage | null = await graph.get(`/${igUserId}/media`, { fields: MEDIA_FIELDS, ...(after ? { after } : {}) });
  while (page && summary.pages < maxPages) {
    summary.pages++;
    const newBeforePage = summary.mediaNew;
    for (const item of page.data) {
      const mediaId = upsertItem(item, "own");
      if (item["media_type"] === "CAROUSEL_ALBUM") {
        const children = await fetchAllChildren(graph, igUserId, mediaId);
        if (children.incomplete) warnings.push(`carousel children incomplete for ${mediaId}`);
        children.items.forEach((child, index) => {
          upsertItem(child, "own", mediaId, index);
          summary.carouselChildren++;
        });
      }
    }
    const nextAfter = page.paging?.cursors?.after;
    if (nextAfter) {
      // Checkpoint after each page: an abort resumes here.
      repo.upsertSyncState({
        source: "instagram",
        accountId,
        cursorJson: JSON.stringify({ mediaAfter: nextAfter }),
        pageProgress: `pages:${summary.pages}`,
        status: "running",
        warnings,
      });
    }
    // Incremental early stop: the list is newest-first, so a fully known
    // page means everything older is known too (edits are caught by a
    // periodic full sync).
    if (mode === "incremental" && summary.mediaNew === newBeforePage && summary.pages > 1) {
      warnings.push("incremental sync stopped at a fully known page; run a full sync periodically");
      break;
    }
    if (!nextAfter) break;
    page = await graph.get(`/${igUserId}/media`, { fields: MEDIA_FIELDS, after: nextAfter });
    after = nextAfter;
  }
  if (page && summary.pages >= maxPages) warnings.push("paging stopped at the safety cap");

  // ------------------------------------------------------- collaborations
  try {
    let collabPage: GraphPage | null = await graph.get(`/${igUserId}/collaborative_media`, { fields: MEDIA_FIELDS });
    let collabPages = 0;
    while (collabPage && collabPages < maxPages) {
      collabPages++;
      for (const item of collabPage.data) {
        upsertItem(item, "collaboration");
        summary.collaborations++;
      }
      const nextAfter = collabPage.paging?.cursors?.after;
      if (!nextAfter) break;
      collabPage = await graph.get(`/${igUserId}/collaborative_media`, { fields: MEDIA_FIELDS, after: nextAfter });
    }
  } catch {
    warnings.push("collaborations unavailable for this login/account; accepted collaborations may be missing");
  }

  // ---------------------------------------------------------------- stories
  try {
    const storyPage = await graph.get(`/${igUserId}/stories`, { fields: "id,media_type,timestamp,permalink" });
    for (const item of storyPage.data) {
      upsertItem({ ...item, media_product_type: "STORY" }, "own");
      summary.stories++;
    }
    warnings.push("stories are only the currently available ones (~24h); no complete story archive");
  } catch {
    warnings.push("stories unavailable for this login/account");
  }

  if (timestamps.length > 0) {
    const sorted = timestamps.sort();
    summary.coveredFrom = summary.coveredFrom ?? (sorted[0] as string);
    summary.coveredTo = sorted.at(-1) ?? null;
  }

  repo.upsertSyncState({
    source: "instagram",
    accountId,
    lastSuccessAt: now().toISOString(),
    coveredFrom: summary.coveredFrom,
    coveredTo: summary.coveredTo,
    // On success no resume cursor is kept: new media appear at the top of the
    // newest-first list, so a cursor after the oldest page would miss them.
    cursorJson: JSON.stringify({ mediaAfter: null }),
    pageProgress: `done:${summary.pages}`,
    status: "idle",
    warnings,
  });

  return summary;
}

async function fetchAllChildren(
  graph: GraphClient,
  igUserId: string,
  mediaId: string,
): Promise<{ items: Record<string, unknown>[]; incomplete: boolean }> {
  const items: Record<string, unknown>[] = [];
  let page = await graph.get(`/${mediaId}/children`, { fields: "id,media_type,timestamp,permalink" });
  let pages = 0;
  while (page && pages < 50) {
    pages++;
    items.push(...page.data);
    const nextAfter = page.paging?.cursors?.after;
    if (!nextAfter) break;
    page = await graph.get(`/${mediaId}/children`, { fields: "id,media_type,timestamp,permalink", after: nextAfter });
  }
  void igUserId;
  return { items, incomplete: Boolean(page?.paging?.cursors?.after) };
}
