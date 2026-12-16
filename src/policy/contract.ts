/**
 * Eligibility plugin contract.
 *
 * The decision whether an asset may be previewed, sent to a model or
 * published is made in the trusted host layer. Personal filter mounts,
 * metadata checkers or export-profile validators implement this contract
 * outside the core (or as a reference plugin here). Agent-supplied booleans
 * are never part of the input.
 */
export const CLASSIFICATIONS = ["red", "yellow", "green", "unknown"] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

/** Strictness order: red wins over everything, unknown is a hold. */
export const CLASSIFICATION_RANK: Record<Classification, number> = {
  red: 3,
  unknown: 2,
  yellow: 1,
  green: 0,
};

export function strictest(a: Classification, b: Classification): Classification {
  return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b;
}

export interface AssetCandidate {
  /** Opaque asset ID; never a filename. */
  assetId: string;
  /** Private original filename. Host-side only, never projected to the agent. */
  filename: string;
  /**
   * Lazy embedded metadata access. Only the trusted checker may call it, and
   * never for an asset already blocked by filename.
   */
  metadataLabels: () => string[];
  /** Whether the source volume/path is proven to belong to the asset. */
  provenanceKnown: boolean;
}

export interface ExportProfile {
  id: string;
  version: string;
  /** Text values of the embedded label that mean red/yellow. */
  redLabels: string[];
  yellowLabels: string[];
  /**
   * True only after the local private profile test proved red, yellow and
   * unmarked exports are distinguishable. An unconfirmed profile can never
   * yield green.
   */
  confirmed: boolean;
}

export interface EligibilityDecision {
  assetId: string;
  classification: Classification;
  reasonCode: string;
  /** Plugin + profile version, so a stale decision is detectable. */
  policyVersion: string;
  pluginId: string;
}

export interface EligibilityPlugin {
  readonly id: string;
  readonly version: string;
  evaluate(asset: AssetCandidate): EligibilityDecision;
}
