import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Repository } from "../store/repository.ts";

/**
 * Host-side inspection of the archived derivative of an uploaded asset (#70).
 *
 * An upload has no source to re-read: the sanitized copy under
 * `<mediaDir>/<assetId>/` is the only copy. Every read here is deliberately
 * narrow: the asset id must be a generated id, the asset directory itself must
 * resolve to exactly that place (no symlink redirection), and the one JPEG is
 * opened without following a final symlink and read through the same fd that
 * was checked with fstat. A decoy second `.jpg` makes the directory ambiguous:
 * the export path serves the first directory entry, so accepting any matching
 * entry could mask a manipulated file behind an intact copy.
 */

const ASSET_ID = /^as_[A-Za-z0-9_-]+$/u;

export type UploadDerivative =
  | { kind: "ok"; bytes: Buffer<ArrayBufferLike> }
  | { kind: "ambiguous" }
  | { kind: "unreadable" };

export function sha256Hex(bytes: Buffer<ArrayBufferLike> | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read the single archived `.jpg` of an upload asset, or say why not. */
export function inspectUploadDerivative(mediaDir: string, assetId: string): UploadDerivative {
  const root = resolve(mediaDir);
  const dir = resolve(root, assetId);
  if (!ASSET_ID.test(assetId) || !dir.startsWith(`${root}${sep}`)) return { kind: "unreadable" };

  let realRoot: string;
  let realDir: string;
  try {
    const entry = lstatSync(dir);
    // The asset directory itself must be a real directory, not a symlink.
    if (entry.isSymbolicLink() || !entry.isDirectory()) return { kind: "unreadable" };
    realRoot = realpathSync(root);
    realDir = realpathSync(dir);
  } catch {
    return { kind: "unreadable" };
  }
  // Tolerates a symlinked ancestor of mediaDir (e.g. /var -> /private/var),
  // but no symlink between the media root and the asset directory.
  if (realDir !== join(realRoot, assetId)) return { kind: "unreadable" };

  let entries: string[];
  try {
    entries = readdirSync(realDir).filter((entry) => entry.endsWith(".jpg"));
  } catch {
    return { kind: "unreadable" };
  }
  if (entries.length === 0) return { kind: "unreadable" };
  if (entries.length > 1) return { kind: "ambiguous" };

  let fd: number;
  try {
    fd = openSync(join(realDir, entries[0] as string), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return { kind: "unreadable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return { kind: "unreadable" };
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    // A file that shrank between fstat and read is not trusted.
    if (offset !== bytes.length) return { kind: "unreadable" };
    return { kind: "ok", bytes };
  } catch {
    return { kind: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

export interface RepairUploadsSummary {
  checked: number;
  repaired: number;
  unchanged: number;
  skipped: number;
}

/**
 * One-time trust-on-first-use repair for uploads registered before the stored
 * hash described the sanitized derivative (#70). For every upload asset with
 * exactly one readable `.jpg`, the hash is recomputed from that archived copy
 * and stored. This trusts the archive: it cannot tell a legacy original hash
 * from a genuinely manipulated derivative, so the operator must run it
 * deliberately for legacy stock, never to clear an unexplained hold.
 *
 * The summary contains numbers only - no asset ids, names or paths.
 */
export function repairUploads(options: {
  repo: Repository;
  mediaDir: string;
  dryRun?: boolean;
}): RepairUploadsSummary {
  const assets = options.repo.listUploadAssets();
  const summary: RepairUploadsSummary = { checked: assets.length, repaired: 0, unchanged: 0, skipped: 0 };
  for (const asset of assets) {
    const inspected = inspectUploadDerivative(options.mediaDir, asset.id);
    if (inspected.kind !== "ok") {
      summary.skipped += 1;
      continue;
    }
    const contentHash = sha256Hex(inspected.bytes);
    if (contentHash === asset.contentHash) {
      summary.unchanged += 1;
      continue;
    }
    if (options.dryRun !== true) {
      options.repo.registerAsset({
        id: asset.id,
        sourceVolumeId: asset.sourceVolumeId,
        relativePath: null,
        originalName: asset.originalName,
        contentHash,
        classification: asset.classification,
        classificationReason: asset.classificationReason,
        classificationVersion: asset.classificationVersion,
      });
    }
    summary.repaired += 1;
  }
  return summary;
}
