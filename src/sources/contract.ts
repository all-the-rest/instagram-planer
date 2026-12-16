/**
 * Read-only content-source adapter contract.
 *
 * A site-specific adapter (kept outside this public core) reads finished
 * articles, galleries and verified descriptions. The core never modifies the
 * source site and never blocks its build. Adapter output still contains
 * private filenames/paths; `toAgentView` is the only projection the agent may
 * see, and it uses opaque asset IDs.
 */

export interface SourceImageRef {
  /** Path relative to the configured source root. Private. */
  relativePath: string;
  /** Original filename. Private. */
  filename: string;
}

export interface SourceGallery {
  position: number;
  images: SourceImageRef[];
}

export type SourcePublicationState = "draft" | "finished" | "published" | "unknown";

export interface SourceArticle {
  /** Stable local article ID, owned by the adapter. */
  articleId: string;
  slugs: string[];
  path?: string;
  canonicalUrl?: string;
  title: string;
  /** When the depicted event happened (if evidenced). */
  eventDate?: string;
  /** When the article was actually published (if evidenced). */
  publishedAt?: string;
  /** When the source file/entry last changed. */
  sourceUpdatedAt?: string;
  /**
   * `published` requires evidence (deploy manifest, live check or explicit
   * human flag); an existing MDX file alone is not proof.
   */
  publicationState: SourcePublicationState;
  publicationEvidence?: string;
  category?: string;
  tags: string[];
  cover?: SourceImageRef;
  galleries: SourceGallery[];
  /** Verified, already checked descriptions keyed by relative path. */
  descriptions: Record<string, string>;
  /** Known former paths/slugs, merged into this article. */
  aliases?: string[];
}

export interface ContentSourceAdapter {
  readonly id: string;
  listArticles(): SourceArticle[] | Promise<SourceArticle[]>;
}

/** Sanitized article projection for the agent: no names, no paths. */
export interface AgentArticleView {
  articleId: string;
  title: string;
  canonicalUrl?: string;
  eventDate?: string;
  publishedAt?: string;
  publicationState: SourcePublicationState;
  category?: string;
  tags: string[];
  coverAssetId: string | null;
  galleries: { position: number; assetIds: string[] }[];
  descriptions: Record<string, string>;
  unresolvedImages: number;
}

export function toAgentView(
  article: SourceArticle,
  resolveAssetId: (relativePath: string) => string | null,
): AgentArticleView {
  let unresolved = 0;
  const resolve = (ref: SourceImageRef): string | null => {
    const id = resolveAssetId(ref.relativePath);
    if (id === null) unresolved++;
    return id;
  };

  const descriptions: Record<string, string> = {};
  for (const [relativePath, text] of Object.entries(article.descriptions)) {
    const id = resolveAssetId(relativePath);
    if (id !== null) descriptions[id] = text;
  }

  const view: AgentArticleView = {
    articleId: article.articleId,
    title: article.title,
    publicationState: article.publicationState,
    tags: [...article.tags],
    coverAssetId: article.cover ? resolve(article.cover) : null,
    galleries: article.galleries.map((gallery) => ({
      position: gallery.position,
      assetIds: gallery.images.map((image) => resolve(image)).filter((id): id is string => id !== null),
    })),
    descriptions,
    unresolvedImages: unresolved,
  };
  if (article.canonicalUrl) view.canonicalUrl = article.canonicalUrl;
  if (article.eventDate) view.eventDate = article.eventDate;
  if (article.publishedAt) view.publishedAt = article.publishedAt;
  if (article.category) view.category = article.category;
  return view;
}

/**
 * Merge articles whose path appears in another article's aliases (moved
 * article). The surviving article keeps its own fields; galleries and
 * descriptions are combined, aliases unioned.
 */
export function mergeByAlias(articles: SourceArticle[]): SourceArticle[] {
  const byAlias = new Map<string, SourceArticle>();
  for (const article of articles) {
    for (const alias of article.aliases ?? []) byAlias.set(alias, article);
  }
  const merged: SourceArticle[] = [];
  const seen = new Set<string>();
  for (const article of articles) {
    const target = article.path ? byAlias.get(article.path) : undefined;
    if (target && target.articleId !== article.articleId) {
      target.galleries = [...target.galleries, ...article.galleries].map((g, index) => ({ ...g, position: index }));
      target.descriptions = { ...article.descriptions, ...target.descriptions };
      target.aliases = [...new Set([...(target.aliases ?? []), ...(article.aliases ?? []), ...(article.path ? [article.path] : [])])];
      continue;
    }
    if (!seen.has(article.articleId)) {
      seen.add(article.articleId);
      merged.push(article);
    }
  }
  return merged;
}
