import {
  strictest,
  type AssetCandidate,
  type Classification,
  type EligibilityDecision,
  type EligibilityPlugin,
} from "./contract.ts";
import { hasNameMarker, normalizeFilename } from "./filename.ts";
import {
  classificationVersion,
  type PhotoClassificationConfig,
} from "./classification.ts";

/**
 * Reference eligibility plugin: filename rules first, then embedded label
 * mapping from the classification configuration stored in SQLite. Real
 * deployments may replace this with a private checker/mount; the contract
 * stays the same.
 *
 * The plugin only ever reports reason codes, never filenames or labels, so
 * its result can be logged safely.
 */
export class ReferenceProtectPlugin implements EligibilityPlugin {
  readonly id = "reference-protect";
  readonly version: string;
  private readonly config: PhotoClassificationConfig;
  private readonly holdUnlabeled: boolean;
  private readonly forbiddenLabels: Set<string>;
  private readonly anonymousLabels: Set<string>;

  constructor(config: PhotoClassificationConfig, holdUnlabeled: boolean) {
    this.config = config;
    this.holdUnlabeled = holdUnlabeled;
    this.forbiddenLabels = new Set(config.forbidden.lightroomLabel.map(normalizeFilename));
    this.anonymousLabels = new Set(config.anonymous.lightroomLabel.map(normalizeFilename));
    this.version = `2:${classificationVersion(config)}@${holdUnlabeled ? "hold" : "open"}`;
  }

  evaluate(asset: AssetCandidate): EligibilityDecision {
    const base = {
      assetId: asset.assetId,
      policyVersion: this.version,
      pluginId: this.id,
    } as const;

    const decide = (classification: Classification, reasonCode: string): EligibilityDecision => ({
      ...base,
      classification,
      reasonCode,
    });

    // 1. Filename forbidden wins and stops everything before metadata is touched (I1).
    if (this.config.forbidden.filename.some((marker) => hasNameMarker(asset.filename, marker))) {
      return decide("red", "filename_forbidden");
    }

    // 2. Without proven provenance no asset may progress.
    if (!asset.provenanceKnown) return decide("unknown", "provenance_unknown");

    // 3. Read embedded labels only now, in the trusted layer.
    let labels: string[];
    try {
      labels = asset.metadataLabels();
    } catch {
      return decide("unknown", "metadata_unreadable");
    }

    let result: Classification = "green";
    let reason = "no_labels";
    for (const label of labels) {
      const normalized = normalizeFilename(label);
      if (this.forbiddenLabels.has(normalized)) {
        // Red wins over everything, whatever a later label says (I2).
        result = "red";
        reason = "metadata_forbidden";
      } else if (this.anonymousLabels.has(normalized) && result !== "red") {
        result = strictest(result, "yellow");
        if (reason === "no_labels") reason = "metadata_anonymous";
      }
    }

    // A yellow filename is treated like a yellow label as a cautious default.
    const anonymousName = this.config.anonymous.filename.some((marker) => hasNameMarker(asset.filename, marker));
    if (anonymousName && result !== "red") {
      result = strictest(result, "yellow");
      if (reason === "no_labels") reason = "filename_anonymous";
    }

    // Without a mapped marker nothing may become green while the hold is on (I3).
    if (result === "green") {
      return this.holdUnlabeled ? decide("unknown", "unlabeled_held") : decide("green", "no_labels");
    }
    return decide(result, reason);
  }
}
