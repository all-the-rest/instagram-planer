import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Classification, EligibilityDecision } from "./contract.ts";

/**
 * Publish gate: the structural decision whether a post may be published.
 * It accepts only eligibility decisions from the trusted checker and a
 * human confirmation record; an agent-supplied `allowed` boolean does not
 * exist in this input type and is therefore ignored by construction.
 */

export interface PersonTag {
  handle: string;
  role: "mention" | "image_tag" | "collaborator";
  assetId?: string;
}

export interface PostView {
  draftId: string;
  revision: number;
  caption: string;
  altTexts: string[];
  personTags: PersonTag[];
}

/**
 * Confirmation that a depicted person is not named in a yellow post.
 * Created only by the private host-side UI/process, bound to the exact draft
 * revision and the policy version of every yellow asset.
 */
export interface YellowConfirmation {
  confirmedAt: string;
  confirmedBy: "human";
  draftId: string;
  revision: number;
  /** assetId -> policy version (classification version) at confirmation time. */
  assetVersions: Record<string, string>;
  statement: "no_depicted_person_named";
}

/** Optional second opinion; never replaces the manual confirmation. */
export interface NameLeakAdvisor {
  check(post: PostView): { suspectedNameLeak: boolean; reasons: string[] };
}

export interface GateBlocker {
  code: string;
  assetId?: string;
  message: string;
}

export interface GateResult {
  allowed: boolean;
  state: Classification | "mixed";
  blockers: GateBlocker[];
  needsManualConfirmation: boolean;
  warnings: string[];
}

export interface GateInput {
  decisions: EligibilityDecision[];
  post: PostView;
  /** assetId -> policy version that was approved/expected; detects staleness. */
  expectedVersions?: Record<string, string>;
  yellowConfirmation?: YellowConfirmation | undefined;
  advisor?: NameLeakAdvisor | undefined;
}

/**
 * Conservative yellow-rule handle detector: any @ / ＠ followed by 1-30
 * username characters, regardless of surrounding text (also `Danke@team`
 * or a single-character `@a`). Email-like strings count too on yellow:
 * false positives are preferred over a leaked name in a sensitive post.
 */
export const HANDLE_PATTERN = /[@＠][A-Za-z0-9._]{1,30}/u;

export function containsHandle(value: string): boolean {
  return HANDLE_PATTERN.test(value);
}

/**
 * Shared yellow-rule check for human text writes: draft creation, caption
 * patches and alt-text patches. Classification comes from the trusted checker;
 * callers cannot pass an agent-supplied allowance.
 */
export function assertYellowHandleAllowed(
  yellow: boolean,
  fields: readonly { value: string; field: string }[],
): void {
  if (!yellow) return;
  for (const { value, field } of fields) {
    if (containsHandle(value)) {
      throw new AppError(ERROR_CODES.policy, `yellow post must not mention a handle in ${field}`, { field });
    }
  }
}

export function evaluatePublishGate(input: GateInput): GateResult {
  const blockers: GateBlocker[] = [];
  const warnings: string[] = [];
  const { decisions, post } = input;

  if (decisions.length === 0) {
    return {
      allowed: false,
      state: "unknown",
      blockers: [{ code: "no_assets", message: "no eligibility decisions for this post" }],
      needsManualConfirmation: false,
      warnings,
    };
  }

  // Stale decisions are as dangerous as missing ones.
  if (input.expectedVersions) {
    for (const decision of decisions) {
      const expected = input.expectedVersions[decision.assetId];
      if (expected !== undefined && expected !== decision.policyVersion) {
        blockers.push({
          code: "stale_policy",
          assetId: decision.assetId,
          message: "eligibility decision is older than the approved version",
        });
      }
    }
  }

  for (const decision of decisions) {
    if (decision.classification === "red") {
      blockers.push({
        code: "asset_red",
        assetId: decision.assetId,
        message: "asset is blocked (red)",
      });
    } else if (decision.classification === "unknown") {
      blockers.push({
        code: "asset_unknown",
        assetId: decision.assetId,
        message: "asset needs private clarification (unknown)",
      });
    }
  }

  const yellow = decisions.filter((d) => d.classification === "yellow");
  const needsManualConfirmation = yellow.length > 0;
  if (yellow.length > 0) {
    const confirmation = input.yellowConfirmation;
    if (!confirmation) {
      blockers.push({
        code: "yellow_confirmation_required",
        message: "yellow assets require explicit manual confirmation",
      });
    } else if (confirmation.draftId !== post.draftId || confirmation.revision !== post.revision) {
      blockers.push({
        code: "yellow_confirmation_stale",
        message: "confirmation does not match this draft revision",
      });
    } else {
      for (const decision of yellow) {
        if (confirmation.assetVersions[decision.assetId] !== decision.policyVersion) {
          blockers.push({
            code: "yellow_confirmation_stale",
            assetId: decision.assetId,
            message: "confirmation does not match the current asset version",
          });
        }
      }
    }

    // The yellow rule applies to the whole post: no person linkage at all.
    if (post.personTags.length > 0) {
      blockers.push({
        code: "yellow_identifying_person",
        message: "yellow post must not tag, mention or co-author a person",
      });
    }
    if (containsHandle(post.caption)) {
      blockers.push({
        code: "yellow_identifying_handle",
        message: "yellow post caption contains a handle",
      });
    }

    const advisorResult = input.advisor?.check(post);
    if (advisorResult) {
      if (advisorResult.suspectedNameLeak) {
        blockers.push({
          code: "yellow_advisor_flag",
          message: `advisory name check suspects a name leak (${advisorResult.reasons.join(", ")})`,
        });
      } else {
        warnings.push("advisory name check found no name leak; manual confirmation is still required");
      }
    }
  }

  const classes = new Set(decisions.map((d) => d.classification));
  const state: GateResult["state"] = classes.size === 1 ? ([...classes][0] as Classification) : "mixed";
  const allowed = blockers.length === 0 && (!needsManualConfirmation || input.yellowConfirmation !== undefined);

  return { allowed, state, blockers, needsManualConfirmation, warnings };
}
