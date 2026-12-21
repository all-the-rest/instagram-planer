import {
  strictest,
  type AssetCandidate,
  type Classification,
  type EligibilityDecision,
  type EligibilityPlugin,
} from "./contract.ts";
import { hasNameMarker, normalizeFilename } from "./filename.ts";
import {
  eligibilityVersion,
  loadClassificationSettings,
  type PhotoClassificationConfig,
} from "./classification.ts";
import type { Repository } from "../store/repository.ts";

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
    this.forbiddenLabels = new Set(config.forbidden.lightroomLabel.map((label) => normalizeFilename(label.trim())));
    this.anonymousLabels = new Set(config.anonymous.lightroomLabel.map((label) => normalizeFilename(label.trim())));
    this.version = eligibilityVersion(config, holdUnlabeled);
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
      // XMP writers leave stray whitespace around the colour name; the marker
      // sets are normalized the same way, so "Red " still matches "Red".
      const normalized = normalizeFilename(label.trim());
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

/**
 * The reference plugin built from the stored settings. Callers that need the
 * current policy version (approval staleness) ask the plugin, never a
 * separately formatted string.
 */
export function referencePluginFor(repo: Repository): ReferenceProtectPlugin {
  const settings = loadClassificationSettings(repo);
  return new ReferenceProtectPlugin(settings.config, settings.holdUnlabeled);
}

/**
 * Long-running variant for `serve`: the classification settings are read
 * again for every decision, so `classification set`/`hold-unlabeled` from
 * another terminal applies to the next upload without a restart. One
 * `evaluate` call still uses exactly one snapshot (it builds one plugin), so a
 * decision never mixes two configs.
 */
export class ReloadingReferenceProtectPlugin implements EligibilityPlugin {
  readonly id = "reference-protect";
  private readonly repo: Repository;

  constructor(repo: Repository) {
    this.repo = repo;
  }

  private current(): ReferenceProtectPlugin {
    return referencePluginFor(this.repo);
  }

  get version(): string {
    return this.current().version;
  }

  evaluate(asset: AssetCandidate): EligibilityDecision {
    return this.current().evaluate(asset);
  }
}
