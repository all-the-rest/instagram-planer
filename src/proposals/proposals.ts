import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import { localToUtc } from "../core/time.ts";
import { startDraft } from "../editor/workspace.ts";
import { assertYellowHandleAllowed } from "../policy/gate.ts";
import type { Draft, Repository } from "../store/repository.ts";

/**
 * Agent-prepared draft proposals (#55).
 *
 * A proposal is not a draft: it cannot be approved, scheduled or published,
 * and no publish job can reference it. Only a human confirmation in the UI
 * turns it into a draft. Approval and publishing stay terminal Mac actions.
 */

export const PROPOSAL_FORMATS = ["feed", "carousel", "story", "reel"] as const;
export type ProposalFormat = (typeof PROPOSAL_FORMATS)[number];
export type ProposalStatus = "open" | "confirming" | "confirmed" | "rejected";

/** Bounded volume: an agent cannot flood the operator's inbox. */
export const PROPOSAL_LIMITS = {
  maxOpenPerAgent: 20,
  maxPerMinute: 10,
  /** A listing is bounded: confirmed/rejected proposals are kept forever. */
  maxListed: 200,
} as const;

export interface DraftProposal {
  id: string;
  /** SHA-256 of the capability token; the token itself is never stored. */
  agentId: string;
  format: ProposalFormat;
  accountId: string | null;
  sourceKind: string;
  sourceRef: string | null;
  caption: string;
  scheduleLocal: string | null;
  scheduleUtc: string | null;
  timezone: string;
  assetIds: string[];
  status: ProposalStatus;
  idempotencyKey: string | null;
  draftId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

type Row = Record<string, unknown>;

function now(): string {
  return new Date().toISOString();
}

function str(row: Row, key: string): string {
  return String(row[key]);
}

function optStr(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function proposalFrom(row: Row): DraftProposal {
  return {
    id: str(row, "id"),
    agentId: str(row, "agent_id"),
    format: str(row, "format") as ProposalFormat,
    accountId: optStr(row, "account_id"),
    sourceKind: str(row, "source_kind"),
    sourceRef: optStr(row, "source_ref"),
    caption: str(row, "caption"),
    scheduleLocal: optStr(row, "schedule_local"),
    scheduleUtc: optStr(row, "schedule_utc"),
    timezone: str(row, "timezone"),
    assetIds: JSON.parse(str(row, "asset_ids_json")) as string[],
    status: str(row, "status") as ProposalStatus,
    idempotencyKey: optStr(row, "idempotency_key"),
    draftId: optStr(row, "draft_id"),
    createdAt: str(row, "created_at"),
    decidedAt: optStr(row, "decided_at"),
  };
}

/** Stable, non-secret attribution for a capability token. */
export function agentIdForToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface CreateProposalInput {
  agentId: string;
  format: string;
  assetIds: string[];
  caption?: string;
  accountId?: string | null;
  sourceRef?: string | null;
  scheduleLocal?: string | null;
  idempotencyKey?: string | null;
  /**
   * Agent callers keep the volume limits. The trusted source sync (#56) sets
   * this to false: it is server-side code, not a capability token, and a feed
   * with many new posts must not be throttled halfway.
   */
  enforceLimits?: boolean;
}

/**
 * Content rules shared by creation and in-place updates (#56): the assets must
 * exist and be usable, and a yellow post must not name a public handle.
 */
function validateProposalContent(repo: Repository, assetIds: string[], caption: string): void {
  const assets = assetIds.map((id) => repo.getAsset(id));
  const blocked = assets.filter((asset) => asset.classification === "red" || asset.classification === "unknown");
  if (blocked.length > 0) {
    throw new AppError(ERROR_CODES.policy, "red or unknown assets cannot be proposed", {
      assetIds: blocked.map((asset) => asset.id),
    });
  }
  assertYellowHandleAllowed(assets.some((asset) => asset.classification === "yellow"), [
    { value: caption, field: "caption" },
  ]);
}

function assertAssetIdShape(assetIds: string[]): void {
  if (assetIds.length === 0 || !assetIds.every((id) => typeof id === "string" && id.trim() !== "")) {
    throw new AppError(ERROR_CODES.validation, "assetIds must be a non-empty list of asset IDs");
  }
  if (new Set(assetIds).size !== assetIds.length) {
    throw new AppError(ERROR_CODES.validation, "assetIds must not contain duplicates");
  }
}


export function createDraftProposal(repo: Repository, input: CreateProposalInput): DraftProposal {
  if (!(PROPOSAL_FORMATS as readonly string[]).includes(input.format)) {
    throw new AppError(ERROR_CODES.validation, `unknown format: ${input.format}`);
  }
  const format = input.format as ProposalFormat;
  assertAssetIdShape(input.assetIds);
  if (input.idempotencyKey != null && input.idempotencyKey.length > 200) {
    throw new AppError(ERROR_CODES.validation, "idempotencyKey is too long");
  }
  // An empty key is no key: otherwise every later empty-key request would
  // replay the first proposal.
  const idempotencyKey = input.idempotencyKey === undefined || input.idempotencyKey === null || input.idempotencyKey === ""
    ? null
    : input.idempotencyKey;

  return repo.transaction(() => {
    if (idempotencyKey !== null) {
      const existing = repo.db
        .prepare("SELECT * FROM draft_proposals WHERE agent_id = ? AND idempotency_key = ?")
        .get(input.agentId, idempotencyKey);
      if (existing) return proposalFrom(existing);
    }

    const open = repo.db
      .prepare("SELECT COUNT(*) AS n FROM draft_proposals WHERE agent_id = ? AND status IN ('open','confirming')")
      .get(input.agentId);
    if (input.enforceLimits !== false && Number(open?.["n"] ?? 0) >= PROPOSAL_LIMITS.maxOpenPerAgent) {
      throw new AppError(ERROR_CODES.policy, "too many open draft proposals for this token", {
        maxOpen: PROPOSAL_LIMITS.maxOpenPerAgent,
      });
    }
    const since = new Date(Date.now() - 60_000).toISOString();
    const recent = repo.db
      .prepare("SELECT COUNT(*) AS n FROM draft_proposals WHERE agent_id = ? AND created_at >= ?")
      .get(input.agentId, since);
    if (input.enforceLimits !== false && Number(recent?.["n"] ?? 0) >= PROPOSAL_LIMITS.maxPerMinute) {
      throw new AppError(ERROR_CODES.policy, "draft proposal rate limit reached", {
        maxPerMinute: PROPOSAL_LIMITS.maxPerMinute,
      });
    }

    const caption = input.caption ?? "";
    validateProposalContent(repo, input.assetIds, caption);

    const accountId = input.accountId ?? null;
    if (accountId !== null) repo.getAccount(accountId);
    const sourceRef = input.sourceRef ?? null;
    if (sourceRef !== null && !repo.hasArticle(sourceRef)) {
      throw new AppError(ERROR_CODES.notFound, "series not found");
    }

    const timezone = "Europe/Vienna";
    let scheduleLocal: string | null = null;
    let scheduleUtc: string | null = null;
    if (input.scheduleLocal != null && input.scheduleLocal !== "") {
      let converted: ReturnType<typeof localToUtc>;
      try {
        converted = localToUtc(input.scheduleLocal, timezone);
      } catch {
        throw new AppError(ERROR_CODES.validation, "scheduleLocal must be YYYY-MM-DDTHH:mm");
      }
      if (converted.issue === "nonexistent") {
        throw new AppError(ERROR_CODES.validation, "local time does not exist (DST gap)");
      }
      if (converted.issue === "ambiguous") {
        throw new AppError(ERROR_CODES.validation, "local time is ambiguous (DST fold)", {
          candidates: converted.candidates.map((candidate) => candidate.toISOString()),
        });
      }
      scheduleLocal = input.scheduleLocal;
      scheduleUtc = converted.utc?.toISOString() ?? null;
    }

    const id = newPrefixedId("pp");
    const timestamp = now();
    repo.db
      .prepare(
        `INSERT INTO draft_proposals (id, agent_id, format, account_id, source_kind, source_ref, caption,
           schedule_local, schedule_utc, timezone, asset_ids_json, status, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        id,
        input.agentId,
        format,
        accountId,
        sourceRef === null ? "manual" : "article",
        sourceRef,
        caption,
        scheduleLocal,
        scheduleUtc,
        timezone,
        JSON.stringify(input.assetIds),
        idempotencyKey,
        timestamp,
        timestamp,
      );
    return getDraftProposal(repo, id);
  });
}

export function getDraftProposal(repo: Repository, id: string): DraftProposal {
  const row = repo.db.prepare("SELECT * FROM draft_proposals WHERE id = ?").get(id);
  if (!row) throw new AppError(ERROR_CODES.notFound, `draft proposal not found: ${id}`);
  return proposalFrom(row);
}

export interface UpdateProposalInput {
  format: string;
  assetIds: string[];
  caption: string;
}

/**
 * Update a still-open proposal in place after its source changed (#56). Runs
 * the same content rules as creation; a decided proposal is never rewritten.
 */
export function updateOpenDraftProposal(repo: Repository, id: string, input: UpdateProposalInput): DraftProposal {
  if (!(PROPOSAL_FORMATS as readonly string[]).includes(input.format)) {
    throw new AppError(ERROR_CODES.validation, `unknown format: ${input.format}`);
  }
  assertAssetIdShape(input.assetIds);
  return repo.transaction(() => {
    const proposal = getDraftProposal(repo, id);
    if (proposal.status !== "open" && proposal.status !== "confirming") {
      throw new AppError(ERROR_CODES.policy, `proposal is already ${proposal.status}`);
    }
    validateProposalContent(repo, input.assetIds, input.caption);
    repo.db
      .prepare("UPDATE draft_proposals SET format = ?, caption = ?, asset_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(input.format, input.caption, JSON.stringify(input.assetIds), now(), id);
    return getDraftProposal(repo, id);
  });
}

export function listDraftProposals(repo: Repository, status?: ProposalStatus): DraftProposal[] {
  const rows = status
    ? repo.db.prepare("SELECT * FROM draft_proposals WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(status, PROPOSAL_LIMITS.maxListed)
    : repo.db.prepare("SELECT * FROM draft_proposals ORDER BY created_at DESC LIMIT ?").all(PROPOSAL_LIMITS.maxListed);
  return (rows as Row[]).map(proposalFrom);
}

/**
 * Human-only: turn an open proposal into a real draft. The whole promotion is
 * one transaction (the claim, the policy re-check, the draft, its schedule and
 * the final status), so a crash or a failed write can never leave a
 * half-created draft or a proposal stuck in `confirming`. Policy is re-checked
 * here because an asset may have been reclassified after the proposal was
 * written.
 */
export function confirmDraftProposal(repo: Repository, id: string): Draft {
  return repo.transaction(() => {
    const proposal = getDraftProposal(repo, id);
    if (proposal.status !== "open") {
      throw new AppError(ERROR_CODES.conflict, `draft proposal is ${proposal.status}`);
    }
    const claim = repo.db
      .prepare("UPDATE draft_proposals SET status = 'confirming', updated_at = ? WHERE id = ? AND status = 'open'")
      .run(now(), id);
    if (Number(claim.changes) !== 1) {
      throw new AppError(ERROR_CODES.conflict, "draft proposal was already decided");
    }
    const assets = proposal.assetIds.map((assetId) => repo.getAsset(assetId));
    const blocked = assets.filter((asset) => asset.classification === "red" || asset.classification === "unknown");
    if (blocked.length > 0) {
      throw new AppError(ERROR_CODES.policy, "red or unknown assets cannot start a draft", {
        assetIds: blocked.map((asset) => asset.id),
      });
    }
    assertYellowHandleAllowed(assets.some((asset) => asset.classification === "yellow"), [
      { value: proposal.caption, field: "caption" },
    ]);
    let draft = startDraft(repo, {
      format: proposal.format,
      assetIds: proposal.assetIds,
      sourceKind: proposal.sourceKind,
      ...(proposal.sourceRef === null ? {} : { sourceRef: proposal.sourceRef }),
      caption: proposal.caption,
      ...(proposal.accountId === null ? {} : { accountId: proposal.accountId }),
      revision: 0,
    });
    if (proposal.scheduleLocal !== null && proposal.scheduleUtc !== null) {
      draft = repo.updateDraft(draft.id, draft.revision, {
        scheduleLocal: proposal.scheduleLocal,
        scheduleUtc: proposal.scheduleUtc,
      });
    }
    repo.db
      .prepare("UPDATE draft_proposals SET status = 'confirmed', draft_id = ?, decided_at = ?, updated_at = ? WHERE id = ?")
      .run(draft.id, now(), now(), id);
    return draft;
  });
}

/** Human-only: discard a proposal without creating a draft. */
export function rejectDraftProposal(repo: Repository, id: string): DraftProposal {
  const proposal = getDraftProposal(repo, id);
  if (proposal.status !== "open") {
    throw new AppError(ERROR_CODES.conflict, `draft proposal is ${proposal.status}`);
  }
  const result = repo.db
    .prepare("UPDATE draft_proposals SET status = 'rejected', decided_at = ?, updated_at = ? WHERE id = ? AND status = 'open'")
    .run(now(), now(), id);
  if (Number(result.changes) !== 1) {
    throw new AppError(ERROR_CODES.conflict, "draft proposal was already decided");
  }
  return getDraftProposal(repo, id);
}
