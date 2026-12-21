import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { newPrefixedId } from "../core/ids.ts";
import { CLASSIFICATION_RANK, type EligibilityDecision, type EligibilityPlugin, type Classification } from "../policy/contract.ts";
import type { Repository } from "../store/repository.ts";
import { inspectJpeg, sanitizeJpeg } from "./jpeg.ts";
import { inspectUploadDerivative, sha256Hex } from "./upload-derivative.ts";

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
  /**
   * Name used for policy checks and the private register. Defaults to the
   * basename of sourcePath; an upload passes the sanitized client name while
   * sourcePath stays a server-generated temporary path.
   */
  originalName?: string;
  /**
   * Registered source path for later revalidation. Defaults to sourcePath;
   * `null` records that there is no revalidatable source (an upload has no
   * source volume path - the archived derivative is the only copy).
   */
  relativePath?: string | null;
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

// `path:st_dev` is not a hardware UUID: a reformatted disk can reuse st_dev
// and a remount at another path is rejected (conservative). The stored content
// hash is the backstop against reading different bytes.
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

  // Bytes are read lazily: a red filename (or an unproven provenance) is
  // decided before any content is read, hashed, decoded or thumbnailed.
  let bytes: Buffer<ArrayBufferLike> | null = null;
  let readFailure: "source_unreadable" | "source_changed_during_read" | null = null;
  const readChecked = (): Buffer<ArrayBufferLike> => {
    if (bytes !== null) return bytes;
    if (readFailure !== null) throw new Error(readFailure);
    let data: Buffer<ArrayBufferLike>;
    try {
      data = readFile(request.sourcePath);
    } catch {
      readFailure = "source_unreadable";
      throw new Error(readFailure);
    }
    let after: FileIdentity;
    try {
      after = statFile(request.sourcePath);
    } catch {
      readFailure = "source_unreadable";
      throw new Error(readFailure);
    }
    if (!sameIdentity(before, after) || before.size !== data.length) {
      // The file changed between check and copy: never trust either version.
      readFailure = "source_changed_during_read";
      throw new Error(readFailure);
    }
    bytes = data;
    return data;
  };

  const decision = options.plugin.evaluate({
    assetId: "pending",
    filename: request.originalName ?? basename(request.sourcePath),
    metadataLabels: () => inspectJpeg(readChecked()).xmpLabels,
    provenanceKnown: true,
  });
  // The plugin maps an unreadable metadata callback to `unknown`; keep the
  // precise host-side reason instead of that generic one.
  if (readFailure !== null) {
    return { status: "held", classification: "unknown", reasonCode: readFailure };
  }

  if (decision.classification === "red") {
    return { status: "blocked", classification: "red", reasonCode: decision.reasonCode };
  }
  if (decision.classification === "unknown") {
    return { status: "held", classification: "unknown", reasonCode: decision.reasonCode };
  }

  const data = readChecked();
  let sanitized;
  try {
    sanitized = sanitizeJpeg(data);
  } catch {
    return { status: "held", classification: "unknown", reasonCode: "jpeg_malformed" };
  }

  const assetId = newPrefixedId("as");
  const originalHash = createHash("sha256").update(data).digest("hex");
  const derivativeHash = createHash("sha256").update(sanitized.data).digest("hex");
  // An upload has no source to re-read later: its only copy is the sanitized
  // derivative, so the stored hash must describe exactly those bytes. Volume
  // assets keep the source hash to detect changed source bytes.
  const contentHash = request.relativePath === null ? derivativeHash : originalHash;
  const assetDir = join(options.mediaDir, assetId);
  const derivativePath = join(assetDir, `${derivativeHash}.jpg`);

  try {
    mkdirSync(assetDir, { recursive: true, mode: 0o700 });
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
      relativePath: request.relativePath === undefined ? request.sourcePath : request.relativePath,
      originalName: request.originalName ?? basename(request.sourcePath),
      contentHash,
      mime: "image/jpeg",
      width: sanitized.info.width,
      height: sanitized.info.height,
      orientation: sanitized.info.orientation,
      provenance: request.provenance ?? "export",
      classification: decision.classification,
      classificationReason: decision.reasonCode,
      classificationVersion: decision.policyVersion,
    });
  } catch (error) {
    // Any failure after the derivative was written - volume registration or
    // asset insert - must not leave an orphaned asset directory behind.
    rmSync(assetDir, { recursive: true, force: true });
    throw error;
  }

  const outcome: IngestOutcome = {
    status: "accepted",
    classification: decision.classification,
    reasonCode: decision.reasonCode,
    assetId,
    derivativePath,
  };
  return outcome;
}

export interface RevalidateRequest {
  assetId: string;
  /** Root of the volume the asset is expected to live on, as mounted now. */
  volumeRoot: string;
}

export interface RevalidateOutcome {
  assetId: string;
  status: "unchanged" | "reclassified" | "held";
  classification: Classification;
  reasonCode: string;
  /** True only when the sanitized derivative was removed (a red decision). */
  derivativeRevoked: boolean;
}

/**
 * Whether a revalidation outcome may proceed to publish. Red and unknown
 * always block, whatever the status says; otherwise an unchanged asset is
 * fine and a green reclassification (e.g. a new policy version) is safe.
 */
export function revalidationAllowsPublish(outcome: RevalidateOutcome): boolean {
  if (outcome.classification === "red" || outcome.classification === "unknown") return false;
  return outcome.status === "unchanged" || outcome.classification === "green";
}

/**
 * Re-check one registered asset against its source (#6, I15). The caller runs
 * this before an export or publish; automatic revalidation in the publish path
 * is #33. The stored volume identity must still match the mounted volume and
 * the stored path must resolve inside it, so an ejected or swapped disk cannot
 * be used. A red decision revokes the derivative, an unknown decision marks the
 * asset; both block every draft that uses it.
 */
export function revalidateAsset(options: IngestOptions, request: RevalidateRequest): RevalidateOutcome {
  const asset = options.repo.getAsset(request.assetId);
  const statFile = options.statFile ?? defaultStat;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path));

  const record = (classification: Classification, reasonCode: string, version: string | null, contentHash: string | null): void => {
    options.repo.registerAsset({
      id: asset.id,
      sourceVolumeId: asset.sourceVolumeId,
      relativePath: asset.relativePath,
      originalName: asset.originalName,
      contentHash,
      classification,
      classificationReason: reasonCode,
      classificationVersion: version,
    });
  };
  // A hold keeps the derivative on disk: the unknown classification alone
  // blocks preview, export and publish, and a later successful revalidation
  // can recover without a re-ingest. A plugin-level red/unknown decision goes
  // through the branch below instead and does revoke on red.
  const hold = (reasonCode: string): RevalidateOutcome => {
    record("unknown", reasonCode, asset.classificationVersion, asset.contentHash);
    return { assetId: asset.id, status: "held", classification: "unknown", reasonCode, derivativeRevoked: false };
  };

  const volume = asset.sourceVolumeId === null ? null : options.repo.getVolume(asset.sourceVolumeId);
  if (volume === null) return hold("source_volume_unknown");
  if (asset.relativePath === null && volume.identity.startsWith("upload:")) {
    // An upload has no source path to re-read: the archived sanitized copy is
    // the only copy, and its hash was stored at ingest. Check that file only -
    // never a client path and never the synthetic volume root.
    const inspected = inspectUploadDerivative(options.mediaDir, asset.id);
    if (inspected.kind === "ambiguous") {
      // Export serves the first `.jpg`; a second one could mask a manipulated
      // file behind an intact decoy.
      return hold("derivative_changed");
    }
    if (inspected.kind === "unreadable") return hold("derivative_unreadable");
    if (asset.contentHash === null) return hold("derivative_unreadable");
    if (sha256Hex(inspected.bytes) !== asset.contentHash) return hold("derivative_changed");
    if (asset.classification === "red") {
      // An intact derivative never clears a red decision: report it as
      // blocking, not as an unchanged success a scheduler could accept.
      return {
        assetId: asset.id,
        status: "held",
        classification: "red",
        reasonCode: asset.classificationReason ?? "classified_red",
        derivativeRevoked: false,
      };
    }
    if (asset.classification !== "unknown") {
      // An accepted upload must not stay accepted after the policy got
      // stricter: re-check the stored original name against the current
      // plugin. Only a red result acts here - applying the full decision
      // would hold unmarked uploads under the default hold although their
      // bytes never changed.
      let current: EligibilityDecision | null = null;
      try {
        current = options.plugin.evaluate({
          assetId: asset.id,
          filename: asset.originalName ?? "upload.jpg",
          metadataLabels: () => inspectJpeg(inspected.bytes).xmpLabels,
          provenanceKnown: true,
        });
      } catch {
        current = null;
      }
      if (current === null) return hold("policy_unavailable");
      if (current.classification === "red") {
        record("red", current.reasonCode, current.policyVersion, asset.contentHash);
        return {
          assetId: asset.id,
          status: "reclassified",
          classification: "red",
          reasonCode: current.reasonCode,
          derivativeRevoked: false,
        };
      }
      // Not red: the accepted state stays (a hold or yellow must not downgrade
      // it), but the current policy version is stored. The approval gate
      // compares the stored asset version with the current plugin version, so
      // without this refresh every draft with the upload would stay
      // `stale_policy` forever.
      const sameClass = current.classification === asset.classification;
      const reason = sameClass ? current.reasonCode : (asset.classificationReason ?? "derivative_unchanged");
      if (asset.classificationVersion !== current.policyVersion || asset.classificationReason !== reason) {
        record(asset.classification, reason, current.policyVersion, asset.contentHash);
      }
      return {
        assetId: asset.id,
        status: "unchanged",
        classification: asset.classification,
        reasonCode: reason,
        derivativeRevoked: false,
      };
    }

    // The bytes are exactly the ones the asset was registered with, but the
    // asset is held. Recover the last real decision for these bytes; the
    // plugin runs anyway so a now-forbidden filename can never be restored as
    // green. A plugin failure is a hold, never a pass.
    let decision: EligibilityDecision | null = null;
    try {
      decision = options.plugin.evaluate({
        assetId: asset.id,
        filename: asset.originalName ?? "upload.jpg",
        metadataLabels: () => inspectJpeg(inspected.bytes).xmpLabels,
        provenanceKnown: true,
      });
    } catch {
      decision = null;
    }
    if (decision === null) return hold("policy_unavailable");
    if (decision.classification === "red") {
      record("red", decision.reasonCode, decision.policyVersion, asset.contentHash);
      return {
        assetId: asset.id,
        status: "reclassified",
        classification: "red",
        reasonCode: decision.reasonCode,
        derivativeRevoked: false,
      };
    }
    const previous = options.repo.latestClassifiedAssetVersion(asset.id, asset.contentHash);
    // Recovery may never weaken the current plugin decision: a historical
    // version is restored only when it is strictly stricter. On a tie or a
    // weaker history the current decision wins, so reason and policy version
    // always describe the classification that was actually set.
    if (previous !== null && CLASSIFICATION_RANK[previous.classification] > CLASSIFICATION_RANK[decision.classification]) {
      // A legacy history row may carry no reason. "derivative_unchanged"
      // would describe the bytes, not the restored decision, so say what
      // actually happened.
      const reason = previous.reason ?? "history_restored";
      record(previous.classification, reason, previous.classificationVersion, asset.contentHash);
      return {
        assetId: asset.id,
        status: "reclassified",
        classification: previous.classification,
        reasonCode: reason,
        derivativeRevoked: false,
      };
    }
    if (decision.classification === "unknown") return hold(decision.reasonCode);
    record(decision.classification, decision.reasonCode, decision.policyVersion, asset.contentHash);
    return {
      assetId: asset.id,
      status: "reclassified",
      classification: decision.classification,
      reasonCode: decision.reasonCode,
      derivativeRevoked: false,
    };
  }
  let identity: string;
  try {
    identity = (options.volumeIdentity ?? defaultVolumeIdentity)(request.volumeRoot);
  } catch {
    return hold("volume_unavailable");
  }
  if (identity !== volume.identity) return hold("volume_mismatch");
  if (asset.relativePath === null) return hold("source_unreadable");
  // The identity proves the mounted root, not that the stored path is on it:
  // a symlink must not redirect the read elsewhere. (realpath does not detect
  // a bind mount nested inside the root; the content hash is the backstop.)
  const placement = checkInside(request.volumeRoot, asset.relativePath);
  if (placement === "unreadable") return hold("source_unreadable");
  if (placement === "outside") return hold("source_outside_volume");

  let before: FileIdentity;
  try {
    before = statFile(asset.relativePath);
  } catch {
    return hold("source_unreadable");
  }
  let data: Buffer<ArrayBufferLike>;
  try {
    data = readFile(asset.relativePath);
  } catch {
    return hold("source_unreadable");
  }
  let after: FileIdentity;
  try {
    after = statFile(asset.relativePath);
  } catch {
    return hold("source_unreadable");
  }
  if (!sameIdentity(before, after) || before.size !== data.length) {
    return hold("source_changed_during_read");
  }

  const contentHash = createHash("sha256").update(data).digest("hex");
  const decision = options.plugin.evaluate({
    assetId: asset.id,
    filename: basename(asset.relativePath),
    metadataLabels: () => inspectJpeg(data).xmpLabels,
    provenanceKnown: true,
  });

  if (decision.classification === "red" || decision.classification === "unknown") {
    // Keep the old content hash: the new bytes are never bound to the asset.
    record(decision.classification, decision.reasonCode, decision.policyVersion, asset.contentHash);
    const revoked = revokeDerivatives(options.mediaDir, asset.id);
    return {
      assetId: asset.id,
      status: decision.classification === "red" ? "reclassified" : "held",
      classification: decision.classification,
      reasonCode: decision.reasonCode,
      derivativeRevoked: revoked,
    };
  }

  if (asset.contentHash !== null && asset.contentHash !== contentHash) {
    // Different bytes under the old asset id: never re-bind silently.
    return hold("source_changed");
  }

  // A previously red asset may have lost its derivative; the verified source
  // bytes can rebuild the sanitized copy without a re-ingest.
  if (!ensureDerivative(options.mediaDir, asset.id, data)) return hold("derivative_unavailable");

  if (asset.classification === decision.classification && asset.classificationVersion === decision.policyVersion) {
    return {
      assetId: asset.id,
      status: "unchanged",
      classification: decision.classification,
      reasonCode: decision.reasonCode,
      derivativeRevoked: false,
    };
  }
  record(decision.classification, decision.reasonCode, decision.policyVersion, contentHash);
  return {
    assetId: asset.id,
    status: "reclassified",
    classification: decision.classification,
    reasonCode: decision.reasonCode,
    derivativeRevoked: false,
  };
}

/** Remove only the derivative directory of a generated asset id; false if skipped. */
function revokeDerivatives(mediaDir: string, assetId: string): boolean {
  const root = resolve(mediaDir);
  const dir = resolve(root, assetId);
  if (!/^as_[A-Za-z0-9_-]+$/u.test(assetId) || !dir.startsWith(`${root}${sep}`)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Rebuild a missing sanitized derivative from already verified source bytes. */
function ensureDerivative(mediaDir: string, assetId: string, data: Buffer<ArrayBufferLike>): boolean {
  const root = resolve(mediaDir);
  const dir = resolve(root, assetId);
  if (!/^as_[A-Za-z0-9_-]+$/u.test(assetId) || !dir.startsWith(`${root}${sep}`)) return false;
  if (existsSync(dir) && readdirSync(dir).some((entry) => entry.endsWith(".jpg"))) return true;
  try {
    const sanitized = sanitizeJpeg(data);
    const hash = createHash("sha256").update(sanitized.data).digest("hex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${hash}.jpg`);
    writeFileSync(file, sanitized.data, { mode: 0o600 });
    chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** Does the resolved source file really live under the resolved root? */
function checkInside(volumeRoot: string, sourcePath: string): "inside" | "outside" | "unreadable" {
  let root: string;
  let file: string;
  try {
    root = realpathSync(resolve(volumeRoot));
    file = realpathSync(resolve(sourcePath));
  } catch {
    return "unreadable";
  }
  return file === root || file.startsWith(`${root}${sep}`) ? "inside" : "outside";
}

/**
 * Agent-facing projection of an asset: neutral ID only. No original name,
 * path, source volume or private classification reason.
 */
export function publicAssetView(repo: Repository, assetId: string): { assetId: string; previewAvailable: boolean } {
  const asset = repo.getAsset(assetId);
  return { assetId: asset.id, previewAvailable: asset.classification === "green" || asset.classification === "yellow" };
}
