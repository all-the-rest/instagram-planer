/**
 * Canonical, signed human approvals. This module is host-only: it never trusts
 * an agent-supplied boolean, re-reads the draft from the database ("flush"),
 * binds the exact publishable state and refuses any later change.
 *
 * The signed JSON has a fixed key order so the exact stored bytes can be
 * verified again by the publish pipeline. Binding is checked separately from
 * the signature: the signature proves who signed those bytes, the binding
 * proves that those bytes still describe the current draft and its media.
 */

import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { newPrefixedId } from "../core/ids.ts";
import { localToUtc } from "../core/time.ts";
import {
  checkDraftOffline, evaluateDraftRights, exportDraft, sanitizedDraftHashes,
} from "../export/offline.ts";
import type { Classification, EligibilityDecision } from "../policy/contract.ts";
import {
  evaluatePublishGate, type PersonTag, type PostView, type YellowConfirmation,
} from "../policy/gate.ts";
import { referencePluginFor } from "../policy/reference-plugin.ts";
import { acknowledgedBlockers } from "../policy/rights.ts";
import type { Approval, Draft, DraftImage, Repository } from "../store/repository.ts";
import { fingerprintOfPublicKey, signerLabel, verifyWithPublicKey } from "./signer.ts";
import { loadApprovalPublicKey, signerLabelsForFingerprint } from "./signer-archive.ts";
import { loadApprovalSigner } from "./signer-factory.ts";

export interface ApprovalPerson {
  handle: string;
  role: string;
  assetId: string | null;
  x: number | null;
  y: number | null;
}

export interface ApprovalYellow {
  statement: "no_depicted_person_named";
  /** assetId -> classification version for EVERY image in the draft. */
  assetVersions: Record<string, string>;
}

export interface ApprovalPayload {
  v: 1;
  draftId: string;
  revision: number;
  accountId: string;
  mediaHashes: string[];
  caption: string;
  altTexts: string[];
  people: ApprovalPerson[];
  format: string;
  scheduleLocal: string | null;
  scheduleUtc: string | null;
  policyState: string;
  yellow: ApprovalYellow | null;
  manualFinish: boolean;
  /**
   * Human declaration that usage rights were cleared outside this tool. Signed
   * with the rest of the payload; suppresses `rights_unknown` ONLY (never a
   * denied/restricted/embargo/flag blocker) at approval and publish time.
   */
  rightsAcknowledged: boolean;
  createdAt: string;
}

/** Payloads signed before the rights acknowledgement existed. */
export type LegacyApprovalPayload = Omit<ApprovalPayload, "rightsAcknowledged">;
export type CanonicalApprovalPayload = ApprovalPayload | LegacyApprovalPayload;

export interface CanonicalPayloadOptions {
  /** Legacy records omit the acknowledgement key entirely; default includes it. */
  includeRightsAck?: boolean;
}

/**
 * Insertion order is the canonical order; JSON.stringify preserves it. The
 * legacy shape differs by one omitted key, never by reordering the others.
 */
export function canonicalPayload(
  input: Omit<ApprovalPayload, "v">,
  options: CanonicalPayloadOptions = {},
): CanonicalApprovalPayload {
  const head = {
    v: 1 as const,
    draftId: input.draftId,
    revision: input.revision,
    accountId: input.accountId,
    mediaHashes: input.mediaHashes,
    caption: input.caption,
    altTexts: input.altTexts,
    people: input.people,
    format: input.format,
    scheduleLocal: input.scheduleLocal,
    scheduleUtc: input.scheduleUtc,
    policyState: input.policyState,
    yellow: input.yellow,
    manualFinish: input.manualFinish,
  };
  if (options.includeRightsAck === false) return { ...head, createdAt: input.createdAt };
  return { ...head, rightsAcknowledged: input.rightsAcknowledged, createdAt: input.createdAt };
}

/** Modern builder used by `createApproval`; kept as the stable public name. */
export function buildPayload(input: Omit<ApprovalPayload, "v">): ApprovalPayload {
  return canonicalPayload(input) as ApprovalPayload;
}

export interface CreateApprovalOptions {
  accountId: string;
  scheduleLocal?: string | null;
  yellowNoNamesConfirmed?: boolean;
  manualFinish?: boolean;
  /** CLI `--rights-unverified`: operator takes responsibility externally. */
  rightsAcknowledged?: boolean;
  /** Operator opt-in (`IGPLAN_APPROVAL_KEYCHAIN=1`): migrate the key into the Keychain. */
  enableKeychain?: boolean;
  now?: () => Date;
}

export interface CreateApprovalResult {
  approvalId: string;
  fingerprint: string;
  /** `kind:fingerprint` of the signer, safe to display. */
  signer: string;
  /** Whether the signer proved the operator's presence (false for the file key). */
  userPresence: boolean;
  jobId: string;
  payload: ApprovalPayload;
}

export interface VerificationResult {
  ok: boolean;
  reasons: string[];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumber(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mainImages(repo: Repository, draftId: string): DraftImage[] {
  return repo.listDraftImages(draftId)
    .filter((image) => image.role === "main")
    .sort((a, b) => a.position - b.position);
}

/** Confirmed public people only, in a stable order independent of insert order. */
function canonicalPeople(repo: Repository, draftId: string): ApprovalPerson[] {
  return repo.listPersonTags(draftId)
    .filter((tag) => tag.confirmed)
    .map((tag) => ({
      handle: tag.handle,
      role: tag.role,
      assetId: tag.assetId,
      x: tag.x,
      y: tag.y,
    }))
    .sort((a, b) =>
      compareText(a.role, b.role) ||
      compareText(a.handle, b.handle) ||
      compareText(a.assetId ?? "", b.assetId ?? "") ||
      compareNumber(a.x ?? -1, b.x ?? -1) ||
      compareNumber(a.y ?? -1, b.y ?? -1));
}

function derivePolicyState(repo: Repository, draft: Draft): Approval["policyState"] {
  const classifications = repo.draftPolicyAssets(draft.id).map((asset) => asset.classification);
  if (classifications.includes("red")) return "red";
  if (classifications.includes("unknown")) return "unknown";
  if (classifications.includes("yellow")) return "yellow";
  if (classifications.length > 0) return "green";
  return draft.policyState;
}

/**
 * assetId -> the version a decision must have to be current. Every asset is
 * compared against the CURRENT eligibility plugin version, never against its
 * own stored value: after `classification set`/`hold-unlabeled`, a matcher
 * upgrade (format prefix) or a legacy decision without a comparable version,
 * the decision is stale (blocked) until `ingest revalidate` re-evaluates it.
 */
function assetVersionsOf(repo: Repository, draftId: string): Record<string, string> {
  const current = referencePluginFor(repo).version;
  const versions: Record<string, string> = {};
  for (const asset of repo.draftPolicyAssets(draftId)) {
    versions[asset.assetId] = current;
  }
  return versions;
}

function gateContext(repo: Repository, draft: Draft, images: DraftImage[]): {
  decisions: EligibilityDecision[];
  post: PostView;
} {
  const decisions: EligibilityDecision[] = repo.draftPolicyAssets(draft.id).map((asset) => {
    let policyVersion = "unknown";
    try {
      policyVersion = repo.getAsset(asset.assetId).classificationVersion ?? "unknown";
    } catch {
      // Unknown assets are rejected by the gate via their classification.
    }
    return {
      assetId: asset.assetId,
      classification: asset.classification as Classification,
      reasonCode: "approved-asset",
      policyVersion,
      pluginId: "trusted-checker",
    };
  });
  const personTags: PersonTag[] = repo.listPersonTags(draft.id)
    .filter((tag) => tag.confirmed)
    .map((tag) => ({
      handle: tag.handle,
      role: tag.role as PersonTag["role"],
      ...(tag.assetId === null ? {} : { assetId: tag.assetId }),
    }));
  return {
    decisions,
    post: {
      draftId: draft.id,
      revision: draft.revision,
      caption: draft.caption,
      altTexts: images.map((image) => image.altText),
      personTags,
    },
  };
}

function confirmationFromPayload(payload: ApprovalPayload): YellowConfirmation | undefined {
  if (payload.yellow === null) return undefined;
  return {
    confirmedAt: payload.createdAt,
    confirmedBy: "human",
    draftId: payload.draftId,
    revision: payload.revision,
    assetVersions: payload.yellow.assetVersions,
    statement: "no_depicted_person_named",
  };
}

function gateBlockerReason(gate: ReturnType<typeof evaluatePublishGate>): string {
  const blocker = gate.blockers[0];
  return blocker === undefined ? "publish gate blocked the post" : `${blocker.code}: ${blocker.message}`;
}

function resolveSchedule(draft: Draft, supplied: string | null | undefined): {
  scheduleLocal: string | null;
  scheduleUtc: string | null;
} {
  if (supplied !== undefined) {
    if (supplied === null || supplied === "") return { scheduleLocal: null, scheduleUtc: null };
    let converted;
    try {
      converted = localToUtc(supplied, draft.timezone);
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
    return { scheduleLocal: supplied, scheduleUtc: converted.utc?.toISOString() ?? null };
  }
  if (draft.scheduleLocal === null || draft.scheduleLocal === "") {
    // No wall-clock schedule means no due instant: a stale UTC value must not
    // be carried into the signed payload (verification re-derives this).
    return { scheduleLocal: null, scheduleUtc: null };
  }
  let converted;
  try {
    converted = localToUtc(draft.scheduleLocal, draft.timezone);
  } catch {
    throw new AppError(ERROR_CODES.validation, "stored scheduleLocal is invalid");
  }
  if (converted.issue !== "ok") {
    throw new AppError(ERROR_CODES.validation, `stored scheduleLocal is ${converted.issue}`);
  }
  return { scheduleLocal: draft.scheduleLocal, scheduleUtc: converted.utc?.toISOString() ?? null };
}

/**
 * Create a signed approval and its job. Any hard offline problem, missing
 * account, missing yellow confirmation or gate blocker refuses the approval;
 * nothing is inserted in that case. `exportDraft` both stages sanitized media
 * and proves the exact bytes whose hashes are bound into the payload.
 */
export function createApproval(
  repo: Repository,
  config: AppConfig,
  draftId: string,
  opts: CreateApprovalOptions,
): CreateApprovalResult {
  if (typeof opts.accountId !== "string" || opts.accountId.trim() === "") {
    throw new AppError(ERROR_CODES.validation, "accountId is required for approval");
  }
  const draft = repo.getDraft(draftId); // flush: the database is the truth
  const acknowledged = opts.rightsAcknowledged === true;
  const offlineOptions = acknowledged ? { skipRightsCheck: true } : {};
  const check = checkDraftOffline(repo, config, draftId, undefined, offlineOptions);
  if (!check.ok) {
    throw new AppError(ERROR_CODES.policy,
      `offline validation failed for draft ${draftId}: ${check.problems[0] ?? "unknown problem"}`,
      { draftId, problems: check.problems });
  }

  const { scheduleLocal, scheduleUtc } = resolveSchedule(draft, opts.scheduleLocal);
  const exported = exportDraft(repo, config, draftId, undefined, offlineOptions);
  const mediaHashes = exported.manifest.files.map((file) => file.sha256);
  const images = mainImages(repo, draftId);
  const policyState = derivePolicyState(repo, draft);
  const versions = assetVersionsOf(repo, draftId);
  const yellowAssets = repo.draftPolicyAssets(draftId).filter((asset) => asset.classification === "yellow");
  const yellow: ApprovalYellow | null = yellowAssets.length > 0
    ? { statement: "no_depicted_person_named", assetVersions: versions }
    : null;
  if (yellow !== null && opts.yellowNoNamesConfirmed !== true) {
    throw new AppError(ERROR_CODES.policy, "manual confirmation required for a yellow post", {
      draftId,
      reason: "no_depicted_person_named",
    });
  }

  const clock = opts.now ?? (() => new Date());
  const createdAt = clock().toISOString();
  const confirmation: YellowConfirmation | undefined = yellow === null ? undefined : {
    confirmedAt: createdAt,
    confirmedBy: "human",
    draftId,
    revision: draft.revision,
    assetVersions: yellow.assetVersions,
    statement: "no_depicted_person_named",
  };
  const { decisions, post } = gateContext(repo, draft, images);
  const gate = evaluatePublishGate({
    decisions,
    post,
    expectedVersions: versions,
    ...(confirmation === undefined ? {} : { yellowConfirmation: confirmation }),
  });
  if (!gate.allowed) {
    throw new AppError(ERROR_CODES.policy, gateBlockerReason(gate), { draftId, blockers: gate.blockers });
  }

  // Instagram publication is external processing: a separate permission from
  // colour and from export. An acknowledgement only covers unknown rights;
  // every recorded blocker still refuses the approval.
  const rights = evaluateDraftRights(repo, draftId, "instagram", clock());
  const rightsBlockers = acknowledgedBlockers(acknowledged, rights.blockers);
  if (rightsBlockers.length > 0) {
    const blocker = rightsBlockers[0];
    throw new AppError(ERROR_CODES.policy,
      `rights gate blocked: ${blocker?.code ?? "rights_unknown"}: ${blocker?.message ?? "usage rights not recorded"}`,
      { draftId, blockers: rightsBlockers });
  }

  const payload = buildPayload({
    draftId,
    revision: draft.revision,
    accountId: opts.accountId,
    mediaHashes,
    caption: draft.caption,
    altTexts: images.map((image) => image.altText),
    people: canonicalPeople(repo, draftId),
    format: draft.format,
    scheduleLocal,
    scheduleUtc,
    policyState,
    yellow,
    manualFinish: opts.manualFinish === true,
    rightsAcknowledged: acknowledged,
    createdAt,
  });
  const payloadJson = JSON.stringify(payload);
  const key = loadApprovalSigner(config, { enableKeychain: opts.enableKeychain === true });
  const signature = key.sign(payloadJson);
  const { approval, job } = repo.transaction(() => {
    const record = repo.addApproval({
      id: newPrefixedId("ap"),
      draftId,
      revision: draft.revision,
      accountId: opts.accountId,
      mediaHashes,
      payloadJson,
      signature,
      signer: key.label,
      policyState,
      scheduleLocal,
      scheduleUtc,
      createdAt,
    });
    // Human approval metadata and the approved schedule are set explicitly
    // WITHOUT a revision bump: they describe this revision, and any later
    // updateDraft() clears them through its normal invalidation path.
    // Keeping the draft's schedule in sync is required so the verifier can
    // re-derive the signed UTC instant from current draft state (M2).
    const updated = repo.db
      .prepare(
        `UPDATE drafts SET approved_revision = ?, approved_at = ?, approval_record_id = ?,
           schedule_local = ?, schedule_utc = ? WHERE id = ? AND revision = ?`,
      )
      .run(draft.revision, createdAt, record.id, scheduleLocal, scheduleUtc, draftId, draft.revision);
    if (Number(updated.changes) !== 1) {
      throw new AppError(ERROR_CODES.conflict, "draft revision is stale", {
        expected: draft.revision,
        current: repo.findDraft(draftId)?.revision ?? null,
      });
    }
    let createdJob = repo.createJob({
      draftId,
      approvalId: record.id,
      approvedRevision: draft.revision,
      mediaHashes,
      accountId: opts.accountId,
      scheduledUtc: scheduleUtc,
    });
    if (scheduleUtc !== null && scheduleUtc > createdAt) {
      createdJob = repo.updateJob(createdJob.id, { state: "scheduled" });
    }
    return { approval: record, job: createdJob };
  });
  return {
    approvalId: approval.id,
    fingerprint: key.fingerprint,
    signer: key.label,
    userPresence: key.capabilities.userPresence,
    jobId: job.id,
    payload,
  };
}

export interface ApprovalPreview {
  originals: { assetId: string; originalName: string; classification: string }[];
  public: {
    format: string;
    caption: string;
    altTexts: { assetId: string; altText: string }[];
    people: ReturnType<Repository["listPersonTags"]>;
    scheduleLocal: string | null;
    scheduleUtc: string | null;
    policyState: Draft["policyState"];
    warnings: string[];
  };
}

/**
 * Private host-terminal preview: original names sit next to the public view.
 * Never served over the loopback HTTP API or shown to agents.
 */
export function approvalPreview(repo: Repository, config: AppConfig, draftId: string): ApprovalPreview {
  const draft = repo.getDraft(draftId);
  const policyAssets = repo.draftPolicyAssets(draftId);
  const images = mainImages(repo, draftId);
  const check = checkDraftOffline(repo, config, draftId);
  const originals = images.map((image) => {
    const asset = repo.getAsset(image.assetId);
    const known = policyAssets.find((item) => item.assetId === image.assetId);
    return {
      assetId: image.assetId,
      originalName: asset.originalName ?? "",
      classification: known?.classification ?? asset.classification,
    };
  });
  return {
    originals,
    public: {
      format: draft.format,
      caption: draft.caption,
      altTexts: images.map((image) => ({ assetId: image.assetId, altText: image.altText })),
      people: repo.listPersonTags(draftId).filter((tag) => tag.confirmed),
      scheduleLocal: draft.scheduleLocal,
      scheduleUtc: draft.scheduleUtc,
      policyState: draft.policyState,
      warnings: check.warnings,
    },
  };
}

interface ParsedPayload {
  payload: ApprovalPayload;
  /** True when the signed bytes predate `rightsAcknowledged`. */
  legacy: boolean;
}

/** Parse a signed payload; callers must verify the signature first. */
export function approvalPayload(approval: Approval): ApprovalPayload {
  const parsed = parsePayload(approval.payloadJson);
  if (parsed === null) throw new AppError(ERROR_CODES.internal, "approval payload is invalid");
  return parsed.payload;
}

function parsePayload(payloadJson: string | null): ParsedPayload | null {
  if (payloadJson === null || payloadJson === "") return null;
  try {
    const value: unknown = JSON.parse(payloadJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const strings = (entry: unknown): boolean =>
      Array.isArray(entry) && entry.every((item) => typeof item === "string");
    const nullableString = (entry: unknown): boolean => entry === null || typeof entry === "string";
    const nullableNumber = (entry: unknown): boolean => entry === null || typeof entry === "number";
    // Legacy approvals predate the acknowledgement: absence is valid and
    // means "not acknowledged", never "invalid payload".
    const hasAck = Object.hasOwn(record, "rightsAcknowledged");
    if (record["v"] !== 1 || typeof record["draftId"] !== "string" ||
        typeof record["revision"] !== "number" || typeof record["accountId"] !== "string" ||
        !strings(record["mediaHashes"]) || !strings(record["altTexts"]) ||
        !nullableString(record["scheduleLocal"]) || !nullableString(record["scheduleUtc"]) ||
        !Array.isArray(record["people"]) || typeof record["caption"] !== "string" ||
        typeof record["format"] !== "string" || typeof record["policyState"] !== "string" ||
        typeof record["manualFinish"] !== "boolean" || (hasAck && typeof record["rightsAcknowledged"] !== "boolean") ||
        typeof record["createdAt"] !== "string") {
      return null;
    }
    for (const person of record["people"] as unknown[]) {
      if (person === null || typeof person !== "object" || Array.isArray(person)) return null;
      const entry = person as Record<string, unknown>;
      if (typeof entry["handle"] !== "string" || typeof entry["role"] !== "string" ||
          !nullableString(entry["assetId"]) || !nullableNumber(entry["x"]) || !nullableNumber(entry["y"])) {
        return null;
      }
    }
    const yellow = record["yellow"];
    if (yellow !== null) {
      if (yellow === undefined || typeof yellow !== "object" || Array.isArray(yellow)) return null;
      const value = yellow as Record<string, unknown>;
      if (value["statement"] !== "no_depicted_person_named" ||
          value["assetVersions"] === null || typeof value["assetVersions"] !== "object" ||
          Array.isArray(value["assetVersions"]) ||
          !Object.values(value["assetVersions"]).every((version) => typeof version === "string")) {
        return null;
      }
    }
    const payload: ApprovalPayload = {
      v: 1,
      draftId: record["draftId"] as string,
      revision: record["revision"] as number,
      accountId: record["accountId"] as string,
      mediaHashes: record["mediaHashes"] as string[],
      caption: record["caption"] as string,
      altTexts: record["altTexts"] as string[],
      people: record["people"] as ApprovalPerson[],
      format: record["format"] as string,
      scheduleLocal: record["scheduleLocal"] as string | null,
      scheduleUtc: record["scheduleUtc"] as string | null,
      policyState: record["policyState"] as string,
      yellow: record["yellow"] as ApprovalYellow | null,
      manualFinish: record["manualFinish"] as boolean,
      rightsAcknowledged: hasAck ? record["rightsAcknowledged"] as boolean : false,
      createdAt: record["createdAt"] as string,
    };
    return { payload, legacy: !hasAck };
  } catch {
    return null;
  }
}

/**
 * Verify the stored bytes and their binding to the current draft. The
 * signature is checked over the exact payload_json string; the binding checks
 * recompute state from the database and sanitized derivative bytes.
 */
export function verifyApproval(
  repo: Repository,
  config: AppConfig,
  approvalId: string,
  publicKeyPem?: string,
): VerificationResult {
  let approval: Approval;
  try {
    approval = repo.getApproval(approvalId);
  } catch {
    return { ok: false, reasons: ["approval record not found"] };
  }
  if (approval.payloadJson === null || approval.payloadJson === "") {
    return { ok: false, reasons: ["approval record has no signed payload"] };
  }
  if (approval.signature === "") return { ok: false, reasons: ["approval record has no signature"] };

  let fingerprint: string;
  if (publicKeyPem !== undefined) {
    try {
      fingerprint = fingerprintOfPublicKey(publicKeyPem);
    } catch {
      return { ok: false, reasons: ["verification key is invalid"] };
    }
    if (!verifyWithPublicKey(approval.payloadJson, approval.signature, publicKeyPem)) {
      return { ok: false, reasons: ["approval signature is invalid"] };
    }
    // Same label rule as the default path: the supplied key may only back a
    // label recorded for it (legacy keys default to local-key). A key that
    // moved between signers keeps all its historical labels.
    const recorded = signerLabelsForFingerprint(config.dataDir, fingerprint);
    const accepted = recorded.length > 0 ? recorded : [signerLabel("local-key", fingerprint)];
    if (!accepted.includes(approval.signer)) {
      return { ok: false, reasons: ["approval signer does not match the verification key"] };
    }
  } else {
    // Public key only: verification never loads the signing secret (an
    // OS-backed signer may require user presence to do so, #31).
    let key;
    try {
      key = loadApprovalPublicKey(config.dataDir, approval.signer);
    } catch {
      return { ok: false, reasons: ["local approval verification key is unavailable"] };
    }
    if (!verifyWithPublicKey(approval.payloadJson, approval.signature, key.publicKeyPem)) {
      return { ok: false, reasons: ["approval signature is invalid"] };
    }
    fingerprint = key.fingerprint;
    // Exact label: the stored kind must be one recorded beside the key, so a
    // relabelled row cannot claim an OS user-presence boundary it never had.
    if (!key.labels.includes(approval.signer)) {
      return { ok: false, reasons: ["approval signer does not match the verification key"] };
    }
  }

  const parsed = parsePayload(approval.payloadJson);
  if (parsed === null) return { ok: false, reasons: ["approval payload is invalid"] };
  const { payload, legacy } = parsed;

  const reasons: string[] = [];
  if (legacy) {
    // The signature already proves these exact bytes were signed. Rebuild the
    // pre-acknowledgement canonical shape from the parsed fields and require an
    // exact byte match: a re-signed field/key-order tamper is still rejected.
    const expectedLegacy = canonicalPayload(payload, { includeRightsAck: false });
    if (JSON.stringify(expectedLegacy) !== approval.payloadJson) {
      reasons.push("legacy approval payload is not canonical");
    }
  }
  if (payload.draftId !== approval.draftId || payload.revision !== approval.revision ||
      payload.accountId !== (approval.accountId ?? "")) {
    reasons.push("approval fields do not match the signed record");
  }
  if (payload.scheduleUtc !== approval.scheduleUtc) reasons.push("schedule changed since approval");

  let draft: Draft;
  try {
    draft = repo.getDraft(payload.draftId);
  } catch {
    return { ok: false, reasons: ["approved draft no longer exists"] };
  }
  // Re-derive the due instant from the CURRENT draft, not just from the
  // approval row: a direct DB edit of schedule_local (no revision bump) must
  // invalidate the signature's binding just like an ordinary UI edit.
  const currentLocal = draft.scheduleLocal === null || draft.scheduleLocal === "" ? null : draft.scheduleLocal;
  let derivedUtc: string | null | undefined = null;
  if (currentLocal !== null) {
    try {
      const converted = localToUtc(currentLocal, draft.timezone);
      derivedUtc = converted.issue === "ok" ? converted.utc?.toISOString() ?? null : undefined;
    } catch {
      derivedUtc = undefined; // ambiguous/nonexistent/invalid local time fails closed
    }
  }
  if (currentLocal !== payload.scheduleLocal || derivedUtc !== payload.scheduleUtc) {
    reasons.push("schedule changed since approval");
  }
  if (draft.revision !== payload.revision) reasons.push("draft changed since approval");
  if (draft.caption !== payload.caption) reasons.push("caption changed since approval");
  if (draft.format !== payload.format) reasons.push("format changed since approval");

  const images = mainImages(repo, draft.id);
  const altTexts = images.map((image) => image.altText);
  if (JSON.stringify(altTexts) !== JSON.stringify(payload.altTexts)) {
    reasons.push("alt text changed since approval");
  }
  if (JSON.stringify(canonicalPeople(repo, draft.id)) !== JSON.stringify(payload.people)) {
    reasons.push("person tags changed since approval");
  }

  if (approval.mediaHashes.length === 0 || payload.mediaHashes.length === 0) {
    reasons.push("approval does not bind all media");
  } else if (JSON.stringify(approval.mediaHashes) !== JSON.stringify(payload.mediaHashes)) {
    reasons.push("media changed since approval");
  }
  try {
    const freshHashes = sanitizedDraftHashes(repo, config, draft.id);
    if (JSON.stringify(freshHashes) !== JSON.stringify(payload.mediaHashes)) {
      reasons.push("media changed since approval");
    }
  } catch (error) {
    reasons.push(`media could not be revalidated: ${error instanceof Error ? error.message : "unknown error"}`);
  }

  const policyState = derivePolicyState(repo, draft);
  if (approval.policyState !== payload.policyState || payload.policyState !== policyState) {
    reasons.push("policy state changed since approval");
  }
  // An unreadable/edited classification setting must fail the verification,
  // never crash the caller (run-due/publish ask for a verdict).
  let versions: Record<string, string>;
  try {
    versions = assetVersionsOf(repo, draft.id);
  } catch {
    return { ok: false, reasons: ["classification policy is unreadable"] };
  }
  if (payload.yellow !== null && JSON.stringify(versions) !== JSON.stringify(payload.yellow.assetVersions)) {
    reasons.push("policy versions changed since approval");
  }
  const { decisions, post } = gateContext(repo, draft, images);
  const confirmation = confirmationFromPayload(payload);
  const gate = evaluatePublishGate({
    decisions,
    post,
    expectedVersions: versions,
    ...(confirmation === undefined ? {} : { yellowConfirmation: confirmation }),
  });
  if (!gate.allowed) reasons.push(gateBlockerReason(gate));

  return { ok: reasons.length === 0, reasons };
}
