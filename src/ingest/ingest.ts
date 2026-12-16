import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { newPrefixedId } from "../core/ids.ts";
import type { EligibilityPlugin } from "../policy/contract.ts";
import type { Repository } from "../store/repository.ts";
import { inspectJpeg, sanitizeJpeg } from "./jpeg.ts";

/**
 * Trusted host-side ingest. Files are checked before anything is copied,
 * decoded or shown; only allowlisted sanitized derivatives reach the working
 * area. Original names and paths stay in the private register.
 */

export interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface IngestOptions {
  repo: Repository;
  plugin: EligibilityPlugin;
  mediaDir: string;
  readFile?: (path: string) => Buffer<ArrayBufferLike>;
  statFile?: (path: string) => FileIdentity;
  volumeIdentity?: (root: string) => string;
}

export interface IngestRequest {
  sourcePath: string;
  volumeRoot: string;
  volumeLabel: string;
  volumeKind?: "internal" | "external" | "other";
  provenance?: "export" | "extra" | "website" | "manual";
}

export interface IngestOutcome {
  status: "accepted" | "held" | "blocked";
  classification: "red" | "yellow" | "green" | "unknown";
  reasonCode: string;
  /** Public opaque ID; only for accepted assets. */
  assetId?: string;
  /** Host-private derivative location; never sent to the agent. */
  derivativePath?: string;
}

const defaultStat = (path: string): FileIdentity => {
  const s = statSync(path);
  return { dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs };
};

const defaultVolumeIdentity = (root: string): string => {
  const s = statSync(root);
  return `${root}:${s.dev}`;
};

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function ingestFile(options: IngestOptions, request: IngestRequest): IngestOutcome {
  const statFile = options.statFile ?? defaultStat;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path));

  let before: FileIdentity;
  try {
    before = statFile(request.sourcePath);
  } catch {
    return { status: "held", classification: "unknown", reasonCode: "source_unreadable" };
  }

  const bytes = readFile(request.sourcePath);

  let after: FileIdentity;
  try {
    after = statFile(request.sourcePath);
  } catch {
    return { status: "held", classification: "unknown", reasonCode: "source_unreadable" };
  }
  if (!sameIdentity(before, after) || before.size !== bytes.length) {
    // The file changed between check and copy: never trust either version.
    return { status: "held", classification: "unknown", reasonCode: "source_changed_during_read" };
  }

  const decision = options.plugin.evaluate({
    assetId: "pending",
    filename: basename(request.sourcePath),
    metadataLabels: () => inspectJpeg(bytes).xmpLabels,
    provenanceKnown: true,
  });

  if (decision.classification === "red") {
    return { status: "blocked", classification: "red", reasonCode: decision.reasonCode };
  }
  if (decision.classification === "unknown") {
    return { status: "held", classification: "unknown", reasonCode: decision.reasonCode };
  }

  let sanitized;
  try {
    sanitized = sanitizeJpeg(bytes);
  } catch {
    return { status: "held", classification: "unknown", reasonCode: "jpeg_malformed" };
  }

  const assetId = newPrefixedId("as");
  const originalHash = createHash("sha256").update(bytes).digest("hex");
  const derivativeHash = createHash("sha256").update(sanitized.data).digest("hex");
  const assetDir = join(options.mediaDir, assetId);
  mkdirSync(assetDir, { recursive: true, mode: 0o700 });
  const derivativePath = join(assetDir, `${derivativeHash}.jpg`);
  writeFileSync(derivativePath, sanitized.data, { mode: 0o600 });
  chmodSync(derivativePath, 0o600);

  const volumeId = options.repo.ensureVolume({
    label: request.volumeLabel,
    identity: (options.volumeIdentity ?? defaultVolumeIdentity)(request.volumeRoot),
    kind: request.volumeKind ?? "other",
  });

  options.repo.registerAsset({
    id: assetId,
    sourceVolumeId: volumeId,
    relativePath: request.sourcePath,
    originalName: basename(request.sourcePath),
    contentHash: originalHash,
    mime: "image/jpeg",
    width: sanitized.info.width,
    height: sanitized.info.height,
    orientation: sanitized.info.orientation,
    provenance: request.provenance ?? "export",
    classification: decision.classification,
    classificationReason: decision.reasonCode,
    classificationVersion: decision.policyVersion,
  });

  const outcome: IngestOutcome = {
    status: "accepted",
    classification: decision.classification,
    reasonCode: decision.reasonCode,
    assetId,
    derivativePath,
  };
  return outcome;
}

/**
 * Agent-facing projection of an asset: neutral ID only. No original name,
 * path, source volume or private classification reason.
 */
export function publicAssetView(repo: Repository, assetId: string): { assetId: string; previewAvailable: boolean } {
  const asset = repo.getAsset(assetId);
  return { assetId: asset.id, previewAvailable: asset.classification === "green" || asset.classification === "yellow" };
}
