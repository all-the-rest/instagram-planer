/**
 * Legal/editorial rights gate, deliberately separate from the colour
 * classification in `contract.ts`/`gate.ts`. A green asset can still have no
 * usage rights; unclear rights hold the asset locally for every use case.
 *
 * The decision rows come from the trusted host repository. External scripts /
 * mounts may only create `proposed` rows; only a human confirmation makes a
 * decision effective (`effectiveRights` reads CONFIRMED rows only).
 */

export type UseCase = "instagram" | "ai" | "export";

export type RightsStatus = "unknown" | "cleared" | "restricted" | "denied";
export type ExternalProcessing = "unknown" | "allowed" | "denied";

/** The effective, CONFIRMED rights view; never a proposal or rejection. */
export interface RightsView {
  id: string;
  scopeKind: "asset" | "article";
  scopeId: string;
  rights: RightsStatus;
  accreditation: string | null;
  embargoUntil: string | null;
  externalProcessing: ExternalProcessing;
  instagramAllowed: boolean;
  aiAllowed: boolean;
  note: string | null;
}

export interface RightsBlocker {
  code: string;
  assetId?: string;
  message: string;
}

export interface RightsEvaluation {
  allowed: boolean;
  blockers: RightsBlocker[];
  warnings: string[];
  accreditations: string[];
}

export interface EvaluateRightsInput {
  assets: { assetId: string; decision: RightsView | null }[];
  articleDecision?: RightsView | null;
  now: Date;
  use: UseCase;
}

const unique = (values: string[]): string[] => [...new Set(values)];

/**
 * The operator acknowledgement documents that rights were cleared externally.
 * It suppresses `rights_unknown` only: a recorded denial, restriction, embargo
 * or missing use/external flag still blocks both approval and publishing.
 */
export const UNKNOWN_RIGHTS_CODE = "rights_unknown";

export function acknowledgedBlockers(acknowledged: boolean, blockers: RightsBlocker[]): RightsBlocker[] {
  // This is the ONLY code an acknowledgement may suppress.
  return acknowledged ? blockers.filter((blocker) => blocker.code !== UNKNOWN_RIGHTS_CODE) : blockers;
}

/**
 * Strict evaluation: the external-processing permission is required for every
 * external use (Instagram and AI). Local export ignores it and only applies
 * the rights status and embargo rules. An acknowledgement of unverified rights
 * is handled by the caller (approval/pipeline), never here: it may suppress
 * `rights_unknown` only, never a denied/restricted/embargo/flag blocker.
 */
export function evaluateRights(input: EvaluateRightsInput): RightsEvaluation {
  const blockers: RightsBlocker[] = [];
  const warnings: string[] = [];
  const accreditations: string[] = [];
  const nowMs = input.now.getTime();

  for (const asset of input.assets) {
    // Asset-level decisions take precedence over the series/article fallback.
    const decision = asset.decision ?? input.articleDecision ?? null;
    if (decision === null) {
      blockers.push({
        code: UNKNOWN_RIGHTS_CODE,
        assetId: asset.assetId,
        message: "usage rights not recorded (hold locally)",
      });
      continue; // no recorded flags to check without a decision
    }
    if (decision.rights === "unknown") {
      blockers.push({
        code: UNKNOWN_RIGHTS_CODE,
        assetId: asset.assetId,
        message: "usage rights not recorded (hold locally)",
      });
      // Deliberately NO `continue`: explicit false/unknown use flags must still
      // be evaluated. Otherwise an acknowledgement could suppress the only
      // blocker and turn a denied instagram/AI flag into a permission.
    }

    const accreditation = decision.accreditation?.trim() ?? "";
    if (accreditation !== "") accreditations.push(accreditation);

    if (decision.rights === "denied" || decision.rights === "restricted") {
      blockers.push({
        code: `rights_${decision.rights}`,
        assetId: asset.assetId,
        message: `usage rights ${decision.rights} for this asset`,
      });
    }

    // The message carries the date only: no shoot location or private detail.
    if (decision.embargoUntil !== null && decision.embargoUntil !== "" &&
        Date.parse(decision.embargoUntil) > nowMs) {
      blockers.push({
        code: "rights_embargo",
        assetId: asset.assetId,
        message: `embargo until ${decision.embargoUntil.slice(0, 10)}`,
      });
    }

    // Instagram is an external service, so Meta upload counts as external
    // processing. `unknown` fails closed, exactly like `denied`.
    if (input.use === "instagram") {
      if (decision.instagramAllowed !== true) {
        blockers.push({
          code: "rights_instagram_not_allowed",
          assetId: asset.assetId,
          message: "instagram use is not allowed for this asset",
        });
      }
      if (decision.externalProcessing !== "allowed") {
        blockers.push({
          code: decision.externalProcessing === "denied"
            ? "rights_external_processing_denied"
            : "rights_external_processing_unknown",
          assetId: asset.assetId,
          message: `external processing is ${decision.externalProcessing} for this asset`,
        });
      }
    } else if (input.use === "ai") {
      if (decision.aiAllowed !== true) {
        blockers.push({
          code: "rights_ai_not_allowed",
          assetId: asset.assetId,
          message: "AI processing is not allowed for this asset",
        });
      }
      if (decision.externalProcessing !== "allowed") {
        blockers.push({
          code: decision.externalProcessing === "denied"
            ? "rights_external_processing_denied"
            : "rights_external_processing_unknown",
          assetId: asset.assetId,
          message: `external processing is ${decision.externalProcessing} for this asset`,
        });
      }
    }
    // `export` writes local files only; externalProcessing and instagram/
    // ai flags are deliberately not required. The external step is a manual
    // posting done later by a human.

    // Where an accreditation was recorded, it is a required credit on an
    // Instagram post — a warning, never a blocker, and never a private detail.
    if (input.use === "instagram" && accreditation !== "") {
      warnings.push("accreditation required if set");
    }
  }

  return {
    allowed: blockers.length === 0,
    blockers,
    warnings: unique(warnings),
    accreditations: unique(accreditations),
  };
}
