import { createHash } from "node:crypto";
import { newPrefixedId } from "../core/ids.ts";
import { createDraftProposal, updateOpenDraftProposal } from "../proposals/proposals.ts";
import type { Repository } from "../store/repository.ts";
import type { WebsiteFeed, WebsitePost } from "./website.ts";

/**
 * Store website posts as source snapshots and feed them into the #55 proposal
 * inbox. One snapshot per external post: a re-fetch updates instead of
 * duplicating, and one post produces at most one proposal. A post without
 * locally available media only gets a snapshot and a warning - a proposal
 * without images could never become a real draft.
 */

export const WEBSITE_SOURCE = "website";
/** Not a capability token: the trusted server-side source sync creates these. */
export const WEBSITE_PROPOSAL_ORIGIN = "source:website";

export interface WebsiteSyncResult {
  source: string;
  posts: number;
  created: number;
  updated: number;
  unchanged: number;
  proposalIds: string[];
  warnings: string[];
}

export interface SourceSnapshot {
  id: string;
  source: string;
  externalId: string;
  canonicalUrl: string | null;
  title: string;
  text: string;
  mediaUrls: string[];
  contentHash: string;
  state: "new" | "unchanged" | "changed";
  proposalId: string | null;
  /** Status of the linked proposal (open, confirming, confirmed, rejected). */
  proposalStatus: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;

function now(): string {
  return new Date().toISOString();
}

function snapshotFrom(row: Row): SourceSnapshot {
  return {
    id: String(row["id"]),
    source: String(row["source"]),
    externalId: String(row["external_id"]),
    canonicalUrl: row["canonical_url"] === null || row["canonical_url"] === undefined ? null : String(row["canonical_url"]),
    title: String(row["title"]),
    text: String(row["text"]),
    mediaUrls: JSON.parse(String(row["media_urls_json"])) as string[],
    contentHash: String(row["content_hash"]),
    state: String(row["state"]) as SourceSnapshot["state"],
    proposalId: row["proposal_id"] === null || row["proposal_id"] === undefined ? null : String(row["proposal_id"]),
    proposalStatus: row["proposal_status"] === null || row["proposal_status"] === undefined ? null : String(row["proposal_status"]),
    firstSeenAt: String(row["first_seen_at"]),
    lastSeenAt: String(row["last_seen_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Stable local article ID: opaque, no slug or path from the website. */
export function articleIdForPost(post: WebsitePost): string {
  return `web_${hash(post.externalId).slice(0, 24)}`;
}

export function postContentHash(post: WebsitePost): string {
  return hash([post.title, post.text, ...post.mediaUrls].join("\n"));
}

/**
 * Local assets of an article: confirmed article->media links, then confirmed
 * photo->media links for the same media IDs. No private names leave the DB.
 */
export function assetsForArticle(repo: Repository, articleId: string): string[] {
  const mediaIds = new Set(
    repo.listLinks({ kind: "article_post", status: "confirmed", articleId })
      .map((link) => link.mediaId)
      .filter((id): id is string => id !== null),
  );
  if (mediaIds.size === 0) return [];
  const assets = new Set<string>();
  for (const link of repo.listLinks({ kind: "photo_media", status: "confirmed" })) {
    if (link.mediaId !== null && mediaIds.has(link.mediaId) && link.assetId !== null) assets.add(link.assetId);
  }
  return [...assets].sort();
}

function ensureProposal(repo: Repository, post: WebsitePost, articleId: string, warnings: string[]): string | null {
  const assetIds = assetsForArticle(repo, articleId);
  if (assetIds.length === 0) {
    warnings.push(`no local media for ${articleId}; snapshot stored without a proposal`);
    return null;
  }
  try {
    const proposal = createDraftProposal(repo, {
      agentId: WEBSITE_PROPOSAL_ORIGIN,
      format: assetIds.length > 1 ? "carousel" : "feed",
      assetIds,
      caption: post.title,
      sourceRef: articleId,
      // The external id is a URL and may exceed the key limit; a hash keeps
      // the key stable and short.
      idempotencyKey: `${WEBSITE_SOURCE}:${hash(post.externalId).slice(0, 40)}`,
      enforceLimits: false,
    });
    if (proposal.status !== "open" && proposal.status !== "confirming") {
      warnings.push(`proposal for ${articleId} is already ${proposal.status}; no new one is created`);
      return null;
    }
    return proposal.id;
  } catch (error) {
    warnings.push(`proposal for ${articleId} was not created: ${error instanceof Error ? error.message : "unknown error"}`);
    return null;
  }
}

/** Record one feed. Idempotent: unchanged posts never create a second proposal. */
export function syncWebsiteFeed(repo: Repository, feed: WebsiteFeed, source = WEBSITE_SOURCE): WebsiteSyncResult {
  const result: WebsiteSyncResult = {
    source, posts: feed.posts.length, created: 0, updated: 0, unchanged: 0, proposalIds: [], warnings: [],
  };
  for (const post of feed.posts) {
    const articleId = articleIdForPost(post);
    const contentHash = postContentHash(post);
    repo.transaction(() => {
      repo.upsertArticle({
        id: articleId,
        canonicalUrl: post.canonicalUrl,
        title: post.title,
        publishedAt: post.publishedAt,
        sourceUpdatedAt: post.updatedAt,
        publicationState: "published",
        publicationEvidence: "website feed entry",
      });
      const existing = repo.db
        .prepare("SELECT * FROM source_snapshots WHERE source = ? AND external_id = ?")
        .get(source, post.externalId);
      const timestamp = now();
      if (!existing) {
        const proposalId = ensureProposal(repo, post, articleId, result.warnings);
        if (proposalId) result.proposalIds.push(proposalId);
        repo.db.prepare(
          `INSERT INTO source_snapshots (id, source, external_id, canonical_url, title, text, media_urls_json,
             content_hash, state, proposal_id, first_seen_at, last_seen_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
        ).run(
          newPrefixedId("sn"), source, post.externalId, post.canonicalUrl, post.title, post.text,
          JSON.stringify(post.mediaUrls), contentHash, proposalId, timestamp, timestamp, timestamp,
        );
        result.created++;
        return;
      }
      const snapshot = snapshotFrom(existing);
      if (snapshot.contentHash === contentHash) {
        // Media may have arrived since the first fetch (ingest/upload): the
        // snapshot gets its proposal on a later unchanged fetch, not never.
        let proposalId = snapshot.proposalId;
        if (proposalId === null) {
          proposalId = ensureProposal(repo, post, articleId, result.warnings);
          if (proposalId !== null) result.proposalIds.push(proposalId);
        }
        repo.db.prepare("UPDATE source_snapshots SET state = 'unchanged', proposal_id = ?, last_seen_at = ? WHERE id = ?")
          .run(proposalId, timestamp, snapshot.id);
        result.unchanged++;
        return;
      }
      // Edited post: update the same row and the same still-open proposal.
      let proposalId = snapshot.proposalId;
      if (proposalId === null) {
        proposalId = ensureProposal(repo, post, articleId, result.warnings);
        if (proposalId !== null) result.proposalIds.push(proposalId);
      } else {
        const proposal = repo.db.prepare("SELECT status FROM draft_proposals WHERE id = ?").get(proposalId);
        const status = proposal ? String(proposal["status"]) : "";
        if (status === "open" || status === "confirming") {
          const assetIds = assetsForArticle(repo, articleId);
          try {
            // Revalidated exactly like a new proposal: never write an empty,
            // red or handle-bearing row for a human to confirm.
            updateOpenDraftProposal(repo, proposalId, {
              format: assetIds.length > 1 ? "carousel" : "feed",
              assetIds,
              caption: post.title,
            });
            result.proposalIds.push(proposalId);
          } catch (error) {
            repo.db.prepare("UPDATE draft_proposals SET status = 'rejected', decided_at = ?, updated_at = ? WHERE id = ?")
              .run(timestamp, timestamp, proposalId);
            result.warnings.push(
              `post ${articleId} changed into an invalid proposal and was rejected: ${error instanceof Error ? error.message : "unknown error"}`,
            );
          }
        } else {
          result.warnings.push(`post ${articleId} changed after its proposal was ${status}; no duplicate proposal created`);
        }
      }
      repo.db.prepare(
        `UPDATE source_snapshots SET canonical_url = ?, title = ?, text = ?, media_urls_json = ?,
           content_hash = ?, proposal_id = ?, state = 'changed', last_seen_at = ?, updated_at = ? WHERE id = ?`,
      ).run(post.canonicalUrl, post.title, post.text, JSON.stringify(post.mediaUrls), contentHash, proposalId, timestamp, timestamp, snapshot.id);
      result.updated++;
    });
  }
  return result;
}

export function listSourceSnapshots(repo: Repository, source = WEBSITE_SOURCE): SourceSnapshot[] {
  const rows = repo.db
    .prepare(
      `SELECT s.*, p.status AS proposal_status FROM source_snapshots s
         LEFT JOIN draft_proposals p ON p.id = s.proposal_id
        WHERE s.source = ? ORDER BY s.first_seen_at ASC`,
    )
    .all(source) as Row[];
  return rows.map(snapshotFrom);
}
