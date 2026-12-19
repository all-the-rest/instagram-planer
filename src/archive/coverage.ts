import { PLANNED_PUBLISH_JOB_STATES, type Repository } from "../store/repository.ts";

/**
 * Archive coverage per article. Answer "which series already has a post,
 * which is open, what is uncertain?" with separate dimensions instead of one
 * misleading status.
 */

export type CoverageState =
  | "feed_published"
  | "story_reel_or_collab"
  | "planned"
  | "draft_exists"
  | "check_mapping"
  | "no_hit_in_checked_range"
  | "coverage_unclear"
  | "postponed_or_excluded";

export type CoverageDefinition = "own_feed" | "any_presence" | "including_collaborations";

export interface CoverageRow {
  articleId: string;
  title: string;
  eventDate: string | null;
  state: CoverageState;
  /** Whether the selected definition counts this article as covered. */
  covered: boolean;
  dataQuality: "ok" | "partial" | "unclear";
  linkedPostCount: number;
  linkedPhotoCount: number;
  /** Confirmed photos of this article that no confirmed post uses yet. */
  unusedPhotoCount: number;
  lastInstagramUse: string | null;
  plannedJobs: number;
  drafts: number;
  mainAction: string;
  reasons: string[];
}

const MAIN_ACTION: Record<CoverageState, string> = {
  feed_published: "Beitrag öffnen oder ungenutzte Fotos prüfen",
  story_reel_or_collab: "entscheiden, ob noch ein eigener Feed-Beitrag gewünscht ist",
  planned: "Termin ansehen, ändern oder stoppen",
  draft_exists: "gespeicherten Entwurf fortsetzen",
  check_mapping: "Vergleich öffnen",
  no_hit_in_checked_range: "Vorschlag anlegen",
  coverage_unclear: "Daten vervollständigen oder bewusst entscheiden",
  postponed_or_excluded: "nur über den passenden Filter",
};

export function computeCoverage(
  repo: Repository,
  options: { definition?: CoverageDefinition } = {},
): CoverageRow[] {
  const definition = options.definition ?? "own_feed";
  const articles = repo.listArticles();
  const links = repo.listLinks();
  const mediaRows = repo.listMedia();
  const mediaById = new Map(mediaRows.map((row) => [String(row["id"]), row]));
  const drafts = repo.listDrafts();
  const jobs = repo.listJobs();
  const sync = repo.getSyncState("instagram");
  const syncStatus = sync?.["status"] ? String(sync["status"]) : "never";
  const syncWarnings = sync?.["warnings_json"] ? (JSON.parse(String(sync["warnings_json"])) as string[]) : [];
  const lastSuccess = sync?.["last_success_at"] ? String(sync["last_success_at"]) : null;

  return articles.map((article) => {
    const articleLinks = links.filter((link) => link.kind === "article_post" && link.articleId === article.id);
    const confirmed = articleLinks.filter((link) => link.status === "confirmed");
    // A photo belongs to this article only through one of its confirmed posts;
    // counting every confirmed photo link would badge every series. Carousel
    // children hang off the post by parent_id, so include them too.
    const articleMediaIds = new Set(confirmed.map((link) => link.mediaId).filter((id): id is string => id !== null));
    for (const row of mediaRows) {
      const parent = row["parent_id"];
      if (parent != null && articleMediaIds.has(String(parent))) articleMediaIds.add(String(row["id"]));
    }
    const open = articleLinks.filter((link) => link.status === "proposed" || link.status === "recheck");

    const mediaFor = (ids: string[]): Record<string, unknown>[] =>
      ids.map((id) => mediaById.get(id)).filter((row): row is Record<string, unknown> => Boolean(row));
    const confirmedMedia = mediaFor(confirmed.map((link) => link.mediaId ?? ""));
    const isFeed = (row: Record<string, unknown>): boolean =>
      row["parent_id"] == null && row["product_type"] !== "STORY" && row["product_type"] !== "REEL";
    const feedPublished = confirmedMedia.some(
      (row) =>
        isFeed(row) &&
        (row["origin"] === "own" || (definition === "including_collaborations" && row["origin"] === "collaboration")),
    );
    const anyPresence = confirmedMedia.length > 0;

    const articleDrafts = drafts.filter((draft) => draft.sourceRef === article.id);
    const draftIds = new Set(articleDrafts.map((draft) => draft.id));
    const planned = jobs.filter(
      (job) => draftIds.has(job.draftId) && (PLANNED_PUBLISH_JOB_STATES as readonly string[]).includes(job.state),
    ).length;

    const availability = repo.listFormatAvailability(article.id);
    const postponed = availability.some((entry) => ["omitted", "deferred", "blocked", "rights_open"].includes(entry.state));

    const covered = definition === "any_presence" ? anyPresence : feedPublished;
    const reasons: string[] = [];
    let state: CoverageState;
    if (postponed) {
      state = "postponed_or_excluded";
      reasons.push(...availability.map((entry) => `${entry.format}: ${entry.state}`));
    } else if (feedPublished) {
      state = "feed_published";
    } else if (anyPresence) {
      state = "story_reel_or_collab";
      reasons.push("history exists only for other formats or as collaboration");
    } else if (planned > 0) {
      state = "planned";
    } else if (articleDrafts.length > 0) {
      state = "draft_exists";
    } else if (open.length > 0) {
      state = "check_mapping";
      reasons.push(`${open.length} open link suggestion(s)`);
    } else if (syncStatus === "never" || syncStatus === "running" || !lastSuccess) {
      state = "coverage_unclear";
      reasons.push("Instagram archive has not been synchronized completely");
    } else {
      state = "no_hit_in_checked_range";
      reasons.push("no match in the checked range (not: never posted)");
    }

    let dataQuality: CoverageRow["dataQuality"] = "ok";
    if (syncStatus === "never" || syncStatus === "running" || syncWarnings.length > 0) dataQuality = "partial";
    if (syncStatus === "error") dataQuality = "unclear";
    if (article.publicationState === "unknown") {
      dataQuality = "unclear";
      reasons.push("article publication state unknown");
    }

    const lastUse = confirmedMedia
      .map((row) => String(row["timestamp_utc"]))
      .sort()
      .at(-1) ?? null;

    return {
      articleId: article.id,
      title: article.title,
      eventDate: article.eventDate,
      state,
      covered,
      dataQuality,
      linkedPostCount: articleLinks.filter((link) => link.status === "confirmed").length,
      linkedPhotoCount: links.filter((link) => link.kind === "photo_media" && link.status === "confirmed" &&
        link.mediaId !== null && articleMediaIds.has(link.mediaId)).length,
      // Photos that belong to this article (directly or through a used post)
      // but whose media is not one of its confirmed posts are still available.
      unusedPhotoCount: links.filter((link) => link.kind === "photo_media" && link.status === "confirmed" &&
        (link.articleId === article.id || (link.mediaId !== null && articleMediaIds.has(link.mediaId))) &&
        (link.mediaId === null || !articleMediaIds.has(link.mediaId))).length,
      lastInstagramUse: lastUse,
      plannedJobs: planned,
      drafts: articleDrafts.length,
      mainAction: MAIN_ACTION[state],
      reasons,
    };
  });
}
