import type { Repository } from "../store/repository.ts";

/**
 * Private host-side views. These are rendered only in the trusted Mac
 * context (CLI/TUI or privileged window), never in the agent browser, API
 * responses, logs or chat.
 */

export interface PrivateAssetRow {
  assetId: string;
  originalName: string | null;
  sourcePath: string | null;
  classification: string;
  reason: string | null;
  provenance: string;
  createdAt: string;
}

export function listPrivateAssets(repo: Repository): PrivateAssetRow[] {
  const rows = repo.db
    .prepare(
      `SELECT id, original_name, relative_path, classification, classification_reason, provenance, created_at
       FROM assets ORDER BY created_at ASC`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    assetId: String(row["id"]),
    originalName: row["original_name"] == null ? null : String(row["original_name"]),
    sourcePath: row["relative_path"] == null ? null : String(row["relative_path"]),
    classification: String(row["classification"]),
    reason: row["classification_reason"] == null ? null : String(row["classification_reason"]),
    provenance: String(row["provenance"]),
    createdAt: String(row["created_at"]),
  }));
}

/** Counts and reasons only: safe for a private diagnosis summary. */
export function diagnoseAssets(repo: Repository): { classification: string; reason: string; count: number }[] {
  const rows = repo.db
    .prepare(
      `SELECT classification, COALESCE(classification_reason, '-') AS reason, COUNT(*) AS count
       FROM assets GROUP BY classification, reason ORDER BY classification, reason`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    classification: String(row["classification"]),
    reason: String(row["reason"]),
    count: Number(row["count"]),
  }));
}
