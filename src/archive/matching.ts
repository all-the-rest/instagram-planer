import type { Repository } from "../store/repository.ts";

/**
 * Article <-> post matching with explicit evidence levels.
 *
 * Two questions stay separate: does a series already have a post (article
 * level), and which concrete photos were used (photo level). A post matching
 * an article does NOT prove every photo was used.
 */

export interface ArticleRecord {
  id: string;
  title: string;
  slugs: string[];
  canonicalUrl: string | null;
  eventDate: string | null;
  tags: string[];
}

export interface MediaRecord {
  id: string;
  caption: string;
  timestampUtc: string;
  mediaType: string;
  origin: string;
  parentId: string | null;
}

export interface MatchEvaluation {
  level: 1 | 2 | 3 | 4;
  evidence: "own_publish" | "manual" | "text" | "visual";
  reason: string;
  /** Only an unambiguous URL hit may be linked automatically. */
  autoLink: boolean;
}

const STOPWORDS = new Set([
  "der", "die", "das", "und", "mit", "von", "für", "aus", "ein", "eine", "einen",
  "the", "and", "with", "from", "this", "that", "insta", "instagram", "foto", "fotos",
  "photo", "photos", "beitrag", "post",
]);

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize("NFKC")
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length >= 4 && !STOPWORDS.has(token)),
  );
}

function daysBetween(a: string, b: string): number {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 86_400_000;
}

/**
 * Pure evaluation of one article/post pair.
 * Level 1 is handled by existing links in `runMatching`; this covers 2-4.
 */
export function evaluateTextMatch(article: ArticleRecord, media: MediaRecord): MatchEvaluation | null {
  if (media.parentId !== null) return null; // carousel children are not posts
  const caption = media.caption;

  // Level 2: canonical article URL (or a full slug path) in the caption.
  const urls = [article.canonicalUrl, ...article.slugs.map((slug) => `/${slug.replace(/^\/+|\/+$/g, "")}/`)].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const urlHit = urls.find((url) => caption.includes(url));
  if (urlHit) {
    return {
      level: 2,
      evidence: "text",
      reason: "article URL appears in the caption",
      autoLink: true,
    };
  }

  // Level 3: distinctive token overlap, with time window as a helper only.
  const articleTokens = tokens(`${article.title} ${article.tags.join(" ")}`);
  const captionTokens = tokens(caption);
  const shared = [...articleTokens].filter((token) => captionTokens.has(token));
  const nearEvent = article.eventDate ? daysBetween(article.eventDate, media.timestampUtc) <= 90 : false;

  if (shared.length >= 3 || (shared.length === 2 && nearEvent)) {
    return {
      level: 3,
      evidence: "text",
      reason: `shared distinctive terms: ${shared.slice(0, 5).join(", ")}${nearEvent ? " (event date near post)" : ""}`,
      autoLink: false,
    };
  }

  // Level 4: one weak signal (hashtag, common team, month, profile link) is not a hit.
  return null;
}

export interface MatchRunResult {
  created: number;
  conflicts: number;
  byLevel: Record<1 | 2 | 3, number>;
  ambiguousUrls: number;
}

/**
 * Persist suggestions for all article/post pairs. Manual decisions are never
 * overwritten; contradictions are reported as conflicts instead.
 */
export function runMatching(repo: Repository): MatchRunResult {
  const articles = repo.listArticles();
  const mediaRows = repo.listMedia();
  const media: MediaRecord[] = mediaRows.map((row) => ({
    id: String(row["id"]),
    caption: row["caption"] == null ? "" : String(row["caption"]),
    timestampUtc: String(row["timestamp_utc"]),
    mediaType: String(row["media_type"]),
    origin: String(row["origin"]),
    parentId: row["parent_id"] == null ? null : String(row["parent_id"]),
  }));

  const result: MatchRunResult = { created: 0, conflicts: 0, byLevel: { 1: 0, 2: 0, 3: 0 }, ambiguousUrls: 0 };

  // Level 1: existing own-publish or manual links count as confirmed evidence.
  for (const link of repo.listLinks({ kind: "article_post" })) {
    if (link.status === "confirmed" || link.evidence === "own_publish" || link.manual) result.byLevel[1]++;
  }

  for (const article of articles) {
    for (const item of media) {
      const evaluation = evaluateTextMatch(article, item);
      if (!evaluation) continue;
      // An unambiguous URL hit: only link when exactly one article matches.
      let autoLink = evaluation.autoLink;
      if (autoLink) {
        const matchingArticles = articles.filter((other) => {
          const otherEval = evaluateTextMatch(other, item);
          return otherEval?.level === 2;
        });
        if (matchingArticles.length > 1) {
          autoLink = false;
          result.ambiguousUrls++;
        }
      }
      const status = autoLink ? "proposed" : evaluation.level === 3 ? "recheck" : "recheck";
      const { conflicted } = repo.upsertLink({
        kind: "article_post",
        articleId: article.id,
        mediaId: item.id,
        status,
        evidence: evaluation.evidence,
        evidenceLevel: evaluation.level,
        provenanceNote: evaluation.reason,
      });
      if (conflicted) result.conflicts++;
      else result.created++;
      if (evaluation.level === 2) result.byLevel[2]++;
      else if (evaluation.level === 3) result.byLevel[3]++;
    }
  }
  return result;
}
