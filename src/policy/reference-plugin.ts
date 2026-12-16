import {
  strictest,
  type AssetCandidate,
  type Classification,
  type EligibilityDecision,
  type EligibilityPlugin,
  type ExportProfile,
} from "./contract.ts";
import { isRedName, isYellowName, normalizeFilename } from "./filename.ts";

/**
 * Reference eligibility plugin: filename rules first, then embedded label
 * mapping from a locally confirmed export profile. Real deployments may
 * replace this with a private checker/mount; the contract stays the same.
 *
 * The plugin only ever reports reason codes, never filenames or labels, so
 * its result can be logged safely.
 */
export class ReferenceProtectPlugin implements EligibilityPlugin {
  readonly id = "reference-protect";
  readonly version: string;
  private readonly profile: ExportProfile;

  constructor(profile: ExportProfile) {
    this.profile = profile;
    this.version = `1:${profile.id}@${profile.version}`;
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

    // 1. Filename red wins and stops everything before metadata is touched.
    if (isRedName(asset.filename)) return decide("red", "filename_red");

    // 2. Without proven provenance no asset may progress.
    if (!asset.provenanceKnown) return decide("unknown", "provenance_unknown");

    // 3. Without a confirmed export profile, red and unmarked may be
    //    indistinguishable, so nothing may become green.
    if (!this.profile.confirmed) return decide("unknown", "export_profile_unconfirmed");

    // 4. Read embedded labels only now, in the trusted layer.
    let labels: string[];
    try {
      labels = asset.metadataLabels();
    } catch {
      return decide("unknown", "metadata_unreadable");
    }

    const red = new Set(this.profile.redLabels.map(normalizeFilename));
    const yellow = new Set(this.profile.yellowLabels.map(normalizeFilename));

    let result: Classification = "green";
    let reason = "no_block_marker";
    for (const label of labels) {
      const normalized = normalizeFilename(label);
      if (red.has(normalized)) {
        result = strictest(result, "red");
        reason = "metadata_red";
      } else if (yellow.has(normalized)) {
        result = strictest(result, "yellow");
        if (reason === "no_block_marker") reason = "metadata_yellow";
      }
    }

    // A yellow filename is treated like a yellow label as a cautious default.
    if (isYellowName(asset.filename)) {
      result = strictest(result, "yellow");
      if (reason === "no_block_marker") reason = "filename_yellow";
    }

    if (labels.length === 0 && result === "green") {
      return decide("green", "no_labels");
    }
    return decide(result, reason);
  }
}
