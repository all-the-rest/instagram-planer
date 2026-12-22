import { newId, newPrefixedId } from "../core/ids.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { emptySteps, hasPublishedEvidence, loadStepsFromJson } from "./publish-steps.ts";
import type { ExternalProcessing, RightsStatus, RightsView } from "../policy/rights.ts";
import { PUBLISH_TARGET_PLATFORMS, PUBLISH_TARGET_STATES } from "./schema.ts";
import type { Database } from "./db.ts";

/**
 * Repository over the private SQLite database. All mutations validate input
 * and use optimistic concurrency (revision CAS) where parallel edits are
 * possible.
 */

/** Free-text job states with one shared vocabulary (schema state is TEXT). */
export const PUBLISH_JOB_STATES = [
  "approved", "scheduled", "publishing", "published",
  "published_with_warnings", "failed", "status_unknown",
  "manual_finish", "stopped", "missed",
] as const;
export type PublishJobState = (typeof PUBLISH_JOB_STATES)[number];

/** States a publishing process may lease, renew or resume. */
// `stopped`, `manual_finish` and `missed` are deliberately excluded: stop-all
// parks a job permanently, a story awaiting manual stickers is not auto-
// resumable, and a missed run needs a fresh human decision (never a silent
// late publish).
export const RESUMABLE_PUBLISH_JOB_STATES = ["approved", "scheduled", "publishing", "failed"] as const;
/** States that still represent a planned (not yet published) job in coverage. */
// Excludes `stopped`, `manual_finish` and `missed` for the same reasons.
export const PLANNED_PUBLISH_JOB_STATES = ["approved", "scheduled", "publishing"] as const;

const RESUMABLE_STATE_SQL = RESUMABLE_PUBLISH_JOB_STATES.map((state) => `'${state}'`).join(", ");

/** Connected account row. Token secrets never live here: only metadata. */
export interface Account {
  id: string;
  provider: string;
  loginMethod: string;
  externalAccountId: string;
  username: string;
  capabilitiesJson: string;
  tokenRef: string | null;
  tokenExpiresAt: string | null;
  scopesJson: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export type DraftFormat = "feed" | "carousel" | "story" | "reel";
export type DraftStatus =
  | "draft" | "approved" | "scheduled" | "publishing" | "published"
  | "published_with_warning" | "unknown" | "failed" | "missed" | "stopped" | "exported";

/** One appended audit record (#53); detail is non-secret JSON. */
export interface AuditEvent {
  id: string;
  at: string;
  actorKind: "human" | "agent" | "system";
  actorSubject: string;
  actorRole: string | null;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  outcome: "allowed" | "denied" | "failed";
  detail: Record<string, unknown>;
  requestId: string | null;
}

export interface AuditEventInput {
  actorKind: AuditEvent["actorKind"];
  actorSubject: string;
  actorRole?: string | null;
  action: string;
  targetKind?: string | null;
  targetId?: string | null;
  outcome: AuditEvent["outcome"];
  detail?: Record<string, unknown>;
  requestId?: string | null;
}

export interface Draft {
  id: string;
  revision: number;
  format: DraftFormat;
  accountId: string | null;
  sourceKind: string;
  sourceRef: string | null;
  status: DraftStatus;
  caption: string;
  scheduleLocal: string | null;
  scheduleUtc: string | null;
  timezone: string;
  approvedRevision: number | null;
  approvedAt: string | null;
  approvalRecordId: string | null;
  policyState: "green" | "yellow" | "red" | "unknown" | "mixed";
  createdAt: string;
  updatedAt: string;
}

export interface DraftImage {
  draftId: string;
  assetId: string;
  position: number;
  altText: string;
  cropJson: string;
  role: "main" | "alternative";
}

export interface Comment {
  id: string;
  draftId: string;
  targetKind: "post" | "image" | "field";
  assetId: string | null;
  field: string | null;
  body: string;
  author: "human" | "agent";
  origin: "ui" | "api" | "import";
  sourceRevision: number;
  replyTo: string | null;
  status: "open" | "answered" | "resolved" | "rejected";
  createdAt: string;
}

export interface ChangeEvent {
  seq: number;
  draftId: string;
  kind: string;
  payloadJson: string;
  revision: number | null;
  createdAt: string;
}

export interface Link {
  id: string;
  kind: "article_post" | "photo_media";
  articleId: string | null;
  assetId: string | null;
  mediaId: string | null;
  status: "proposed" | "confirmed" | "rejected" | "recheck";
  evidence: "own_publish" | "manual" | "text" | "visual";
  evidenceLevel: number;
  manual: boolean;
}

/** Typed projection of a signed approval record (never the raw row). */
export interface Approval {
  id: string;
  draftId: string;
  revision: number;
  accountId: string | null;
  mediaHashes: string[];
  /** Exact signed bytes; null on legacy rows without a canonical payload. */
  payloadJson: string | null;
  policyState: "green" | "yellow" | "red" | "unknown" | "mixed";
  signature: string;
  signer: string;
  scheduleUtc: string | null;
  createdAt: string;
}

export interface PublishJob {
  id: string;
  draftId: string;
  approvalId: string | null;
  accountId: string | null;
  state: string;
  scheduledUtc: string | null;
  approvedRevision: number;
  mediaHashesJson: string;
  stepsJson: string;
  containerIdsJson: string;
  mediaId: string | null;
  permalink: string | null;
  publishedAt: string | null;
  warningsJson: string;
  error: string | null;
  attempts: number;
  leaseOwner: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Per-target states and platforms live in schema.ts (the CHECK is built from them). */
export { PUBLISH_TARGET_PLATFORMS, PUBLISH_TARGET_STATES };
export type PublishTargetState = (typeof PUBLISH_TARGET_STATES)[number];
export type PublishTargetPlatform = (typeof PUBLISH_TARGET_PLATFORMS)[number];

/** Terminal target states: a later transition may only re-set the same state. */
export const PUBLISH_TARGET_TERMINAL_STATES = [
  "published", "cancelled", "missed",
] as const satisfies readonly PublishTargetState[];
/** States a publishing process may lease, renew or resume (failed = explicit retry). */
export const PUBLISH_TARGET_RESUMABLE_STATES = [
  "approved", "publishing", "failed",
] as const satisfies readonly PublishTargetState[];
/**
 * Targets needing a human: an uncertain outcome, a failed attempt or a missed
 * run. This is the operator-overview vocabulary; `run-due` additionally
 * reports `publishing` leftovers for parity with jobs (a live pass is not
 * "attention"). The partition test asserts this exact set.
 */
export const PUBLISH_TARGET_ATTENTION_STATES = ["missed", "needs_reconcile", "failed"] as const;

/**
 * States stop-all locks. Explicit, never derived: `needs_reconcile` must stay
 * reconcilable and `failed` is left for a human retry decision, exactly like
 * failed jobs. The partition test asserts this exact set.
 */
export const PUBLISH_TARGET_STOPPABLE_STATES = [
  "planned", "approved", "publishing",
] as const satisfies readonly PublishTargetState[];
const RESUMABLE_TARGET_STATE_SQL = PUBLISH_TARGET_RESUMABLE_STATES.map((state) => `'${state}'`).join(",");
const TERMINAL_TARGET_STATE_SQL = PUBLISH_TARGET_TERMINAL_STATES.map((state) => `'${state}'`).join(",");

/** One delivery destination of an approved draft (host-only data). */
export interface PublishTarget {
  id: string;
  draftId: string;
  approvalId: string | null;
  platform: PublishTargetPlatform;
  accountId: string;
  targetExternalId: string;
  /** NULL means: use the draft caption. */
  captionOverride: string | null;
  approvedRevision: number;
  state: PublishTargetState;
  dueAt: string | null;
  mediaHashesJson: string;
  containerId: string | null;
  postId: string | null;
  permalink: string | null;
  publishedAt: string | null;
  attempts: number;
  lastError: string | null;
  needsReconcile: boolean;
  leaseOwner: string | null;
  leaseUntil: string | null;
  /**
   * Publish progress (PublishSteps JSON); written under the lease, plus the
   * explicit human retry re-arm (`failed -> approved` with no evidence).
   */
  stepsJson: string;
  createdAt: string;
  updatedAt: string;
}

export type RightsScopeKind = "asset" | "article";
export type RightsDecisionStatus = "proposed" | "confirmed" | "rejected";
export type RightsSource = "human" | "import";

/** Full append-only decision row (host-only; never sent to an agent). */
export interface RightsDecision extends RightsView {
  status: RightsDecisionStatus;
  source: RightsSource;
  decidedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AddRightsDecisionInput {
  id?: string;
  scopeKind: RightsScopeKind;
  scopeId: string;
  status?: RightsDecisionStatus;
  rights?: RightsStatus;
  accreditation?: string | null;
  embargoUntil?: string | null;
  externalProcessing?: ExternalProcessing;
  instagramAllowed?: boolean;
  aiAllowed?: boolean;
  source: RightsSource;
  note?: string | null;
  decidedBy?: string | null;
  createdAt?: string;
}

type Row = Record<string, unknown>;

const RIGHTS_SCOPES: readonly RightsScopeKind[] = ["asset", "article"];
const RIGHTS_STATUSES: readonly RightsDecisionStatus[] = ["proposed", "confirmed", "rejected"];
const RIGHTS_VALUES: readonly RightsStatus[] = ["unknown", "cleared", "restricted", "denied"];
const RIGHTS_SOURCES: readonly RightsSource[] = ["human", "import"];
const EXTERNAL_PROCESSING: readonly ExternalProcessing[] = ["unknown", "allowed", "denied"];

/** Accept ISO dates (`YYYY-MM-DD`) and ISO timestamps; reject calendar nonsense. */
function validateEmbargo(value: string | null | undefined): string | null {
  if (value == null || value === "") return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/u.test(value);
  const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value);
  if (!dateOnly && !timestamp) {
    throw new AppError(ERROR_CODES.validation, "embargoUntil must be an ISO date or timestamp");
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || (dateOnly && new Date(parsed).toISOString().slice(0, 10) !== value)) {
    throw new AppError(ERROR_CODES.validation, "embargoUntil is not a valid ISO date");
  }
  return value;
}

function rightsViewFrom(row: Row): RightsView {
  return {
    id: str(row, "id"),
    scopeKind: str(row, "scope_kind") as RightsScopeKind,
    scopeId: str(row, "scope_id"),
    rights: str(row, "rights") as RightsStatus,
    accreditation: optStr(row, "accreditation"),
    embargoUntil: optStr(row, "embargo_until"),
    externalProcessing: str(row, "external_processing") as ExternalProcessing,
    instagramAllowed: num(row, "instagram_allowed") === 1,
    aiAllowed: num(row, "ai_allowed") === 1,
    note: optStr(row, "note"),
  };
}

function rightsDecisionFrom(row: Row): RightsDecision {
  return {
    ...rightsViewFrom(row),
    status: str(row, "status") as RightsDecisionStatus,
    source: str(row, "source") as RightsSource,
    decidedBy: optStr(row, "decided_by"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

const str = (row: Row, key: string): string => String(row[key]);
const optStr = (row: Row, key: string): string | null => (row[key] == null ? null : String(row[key]));
const num = (row: Row, key: string): number => Number(row[key]);
const optNum = (row: Row, key: string): number | null => (row[key] == null ? null : Number(row[key]));
const now = (): string => new Date().toISOString();

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function flagPathSegments(flagPath: string): string[] {
  const segments = flagPath.split(".");
  if (segments.some((segment) => segment === "" || segment === "__proto__" ||
      segment === "prototype" || segment === "constructor")) {
    throw new AppError(ERROR_CODES.validation, "invalid step flag path");
  }
  return segments;
}

function readStepFlag(root: unknown, segments: string[]): boolean {
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return false;
      current = current[index];
    } else if (isJsonObject(current)) {
      current = current[segment];
    } else {
      return false;
    }
  }
  return current === true;
}

function writeStepFlag(root: Record<string, unknown>, segments: string[]): void {
  let current: Record<string, unknown> | unknown[] = root;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index] as string;
    const nextIsIndex = /^\d+$/u.test(segments[index + 1] as string);
    if (Array.isArray(current)) {
      const position = Number(segment);
      if (!Number.isInteger(position) || position < 0) {
        throw new AppError(ERROR_CODES.validation, "invalid step flag path");
      }
      let child: unknown = current[position];
      if (!isJsonObject(child) && !Array.isArray(child)) {
        child = nextIsIndex ? [] : {};
        current[position] = child;
      }
      current = child as Record<string, unknown> | unknown[];
    } else {
      let child: unknown = current[segment];
      if (!isJsonObject(child) && !Array.isArray(child)) {
        child = nextIsIndex ? [] : {};
        current[segment] = child;
      }
      current = child as Record<string, unknown> | unknown[];
    }
  }
  const last = segments.at(-1) as string;
  if (Array.isArray(current)) {
    const position = Number(last);
    if (!Number.isInteger(position) || position < 0) {
      throw new AppError(ERROR_CODES.validation, "invalid step flag path");
    }
    current[position] = true;
  } else {
    current[last] = true;
  }
}

function draftFrom(row: Row): Draft {
  return {
    id: str(row, "id"),
    revision: num(row, "revision"),
    format: str(row, "format") as DraftFormat,
    accountId: optStr(row, "account_id"),
    sourceKind: str(row, "source_kind"),
    sourceRef: optStr(row, "source_ref"),
    status: str(row, "status") as DraftStatus,
    caption: str(row, "caption"),
    scheduleLocal: optStr(row, "schedule_local"),
    scheduleUtc: optStr(row, "schedule_utc"),
    timezone: str(row, "timezone"),
    approvedRevision: optNum(row, "approved_revision"),
    approvedAt: optStr(row, "approved_at"),
    approvalRecordId: optStr(row, "approval_record_id"),
    policyState: str(row, "policy_state") as Draft["policyState"],
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

function accountFrom(row: Row): Account {
  return {
    id: str(row, "id"),
    provider: str(row, "provider"),
    loginMethod: str(row, "login_method"),
    externalAccountId: str(row, "external_account_id"),
    username: str(row, "username"),
    capabilitiesJson: str(row, "capabilities_json"),
    tokenRef: optStr(row, "token_ref"),
    tokenExpiresAt: optStr(row, "token_expires_at"),
    scopesJson: str(row, "scopes_json"),
    status: str(row, "status"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

function imageFrom(row: Row): DraftImage {
  return {
    draftId: str(row, "draft_id"),
    assetId: str(row, "asset_id"),
    position: num(row, "position"),
    altText: str(row, "alt_text"),
    cropJson: str(row, "crop_json"),
    role: str(row, "role") as DraftImage["role"],
  };
}

function commentFrom(row: Row): Comment {
  return {
    id: str(row, "id"),
    draftId: str(row, "draft_id"),
    targetKind: str(row, "target_kind") as Comment["targetKind"],
    assetId: optStr(row, "asset_id"),
    field: optStr(row, "field"),
    body: str(row, "body"),
    author: str(row, "author") as Comment["author"],
    origin: str(row, "origin") as Comment["origin"],
    sourceRevision: num(row, "source_revision"),
    replyTo: optStr(row, "reply_to"),
    status: str(row, "status") as Comment["status"],
    createdAt: str(row, "created_at"),
  };
}

function publishTargetFrom(row: Row): PublishTarget {
  const platform = str(row, "platform");
  const state = str(row, "state");
  if (!(PUBLISH_TARGET_PLATFORMS as readonly string[]).includes(platform)) {
    throw new AppError(ERROR_CODES.internal, `unknown persisted publish target platform: ${platform}`);
  }
  if (!(PUBLISH_TARGET_STATES as readonly string[]).includes(state)) {
    throw new AppError(ERROR_CODES.internal, `unknown persisted publish target state: ${state}`);
  }
  return {
    id: str(row, "id"),
    draftId: str(row, "draft_id"),
    approvalId: optStr(row, "approval_id"),
    platform: platform as PublishTargetPlatform,
    accountId: str(row, "account_id"),
    targetExternalId: str(row, "target_external_id"),
    captionOverride: optStr(row, "caption_override"),
    approvedRevision: num(row, "approved_revision"),
    state: state as PublishTargetState,
    dueAt: optStr(row, "due_at"),
    mediaHashesJson: str(row, "media_hashes_json"),
    containerId: optStr(row, "container_id"),
    postId: optStr(row, "post_id"),
    permalink: optStr(row, "permalink"),
    publishedAt: optStr(row, "published_at"),
    attempts: num(row, "attempts"),
    lastError: optStr(row, "last_error"),
    needsReconcile: num(row, "needs_reconcile") === 1,
    leaseOwner: optStr(row, "lease_owner"),
    leaseUntil: optStr(row, "lease_until"),
    stepsJson: str(row, "steps_json"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

export class Repository {
  readonly db: Database;
  private transactionDepth = 0;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Run a function in an immediate transaction. A nested call uses a savepoint
   * instead of a second BEGIN, so composed operations (a proposal promotion
   * that creates a draft) are one atomic unit and an inner failure rolls back
   * only to its savepoint.
   */
  transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) {
      const name = `sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${name}`);
      this.transactionDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${name}`);
        this.db.exec(`RELEASE ${name}`);
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  // ---------------------------------------------------------------- events

  private addEvent(draftId: string, kind: string, payload: unknown, revision: number | null): void {
    this.db
      .prepare(
        "INSERT INTO change_events (draft_id, kind, payload_json, revision, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(draftId, kind, JSON.stringify(payload), revision, now());
  }

  /**
   * Changes after a cursor, oldest first. `staleCursor` is true when the
   * cursor is older than the oldest retained event: the caller must reload.
   */
  listChanges(draftId: string, afterSeq: number): { events: ChangeEvent[]; nextCursor: number; staleCursor: boolean } {
    const oldest = this.db
      .prepare("SELECT MIN(seq) AS min_seq FROM change_events WHERE draft_id = ?")
      .get(draftId);
    const minSeq = oldest ? optNum(oldest, "min_seq") : null;
    const staleCursor = afterSeq > 0 && minSeq !== null && afterSeq < minSeq - 1;
    const rows = this.db
      .prepare("SELECT * FROM change_events WHERE draft_id = ? AND seq > ? ORDER BY seq ASC LIMIT 500")
      .all(draftId, afterSeq) as Row[];
    const events = rows.map((row) => ({
      seq: num(row, "seq"),
      draftId: str(row, "draft_id"),
      kind: str(row, "kind"),
      payloadJson: str(row, "payload_json"),
      revision: optNum(row, "revision"),
      createdAt: str(row, "created_at"),
    }));
    const last = events.at(-1);
    return { events, nextCursor: last ? last.seq : afterSeq, staleCursor };
  }

  // --------------------------------------------------------------- articles

  upsertArticle(input: {
    id: string;
    slugs?: string[];
    path?: string | null;
    canonicalUrl?: string | null;
    title: string;
    eventDate?: string | null;
    publishedAt?: string | null;
    sourceUpdatedAt?: string | null;
    publicationState?: "draft" | "finished" | "published" | "unknown";
    publicationEvidence?: string | null;
    category?: string | null;
    tags?: string[];
    coverAssetId?: string | null;
  }): void {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO articles (id, slugs_json, path, canonical_url, title, event_date, published_at, source_updated_at,
           publication_state, publication_evidence, category, tags_json, cover_asset_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slugs_json = excluded.slugs_json, path = excluded.path, canonical_url = excluded.canonical_url,
           title = excluded.title, event_date = excluded.event_date, published_at = excluded.published_at,
           source_updated_at = excluded.source_updated_at, publication_state = excluded.publication_state,
           publication_evidence = excluded.publication_evidence, category = excluded.category,
           tags_json = excluded.tags_json, cover_asset_id = excluded.cover_asset_id, updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        JSON.stringify(input.slugs ?? []),
        input.path ?? null,
        input.canonicalUrl ?? null,
        input.title,
        input.eventDate ?? null,
        input.publishedAt ?? null,
        input.sourceUpdatedAt ?? null,
        input.publicationState ?? "unknown",
        input.publicationEvidence ?? null,
        input.category ?? null,
        JSON.stringify(input.tags ?? []),
        input.coverAssetId ?? null,
        timestamp,
        timestamp,
      );
  }

  /** Series reference check for the draft-create route; no raw SQL in callers. */
  hasArticle(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM articles WHERE id = ?").get(id) !== undefined;
  }

  listArticles(): {
    id: string; title: string; slugs: string[]; canonicalUrl: string | null; eventDate: string | null;
    tags: string[]; publicationState: string;
  }[] {
    const rows = this.db.prepare("SELECT * FROM articles ORDER BY created_at ASC").all() as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      title: str(row, "title"),
      slugs: JSON.parse(str(row, "slugs_json")) as string[],
      canonicalUrl: optStr(row, "canonical_url"),
      eventDate: optStr(row, "event_date"),
      tags: JSON.parse(str(row, "tags_json")) as string[],
      publicationState: str(row, "publication_state"),
    }));
  }

  // ------------------------------------------------------- instagram media

  /**
   * Insert or refresh one Instagram medium by its stable external ID.
   * IDs are always strings. Full paging URLs/tokens are never stored.
   */
  upsertMedia(input: {
    id: string;
    accountId: string;
    mediaType: string;
    productType?: string | null;
    caption?: string | null;
    timestampUtc: string;
    permalink?: string | null;
    origin: "own" | "collaboration" | "export" | "manual";
    parentId?: string | null;
    childPosition?: number | null;
    lastSeenAt?: string;
  }): { created: boolean } {
    const existing = this.db.prepare("SELECT id FROM instagram_media WHERE id = ?").get(input.id);
    const timestamp = now();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO instagram_media (id, account_id, media_type, product_type, caption, timestamp_utc, permalink,
             origin, parent_id, child_position, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.accountId,
          input.mediaType,
          input.productType ?? null,
          input.caption ?? null,
          input.timestampUtc,
          input.permalink ?? null,
          input.origin,
          input.parentId ?? null,
          input.childPosition ?? null,
          input.lastSeenAt ?? timestamp,
          timestamp,
        );
      return { created: true };
    }
    this.db
      .prepare(
        `UPDATE instagram_media SET media_type = ?, product_type = ?, caption = ?, timestamp_utc = ?, permalink = ?,
           origin = ?, parent_id = ?, child_position = ?, last_seen_at = ? WHERE id = ?`,
      )
      .run(
        input.mediaType,
        input.productType ?? null,
        input.caption ?? null,
        input.timestampUtc,
        input.permalink ?? null,
        input.origin,
        input.parentId ?? null,
        input.childPosition ?? null,
        input.lastSeenAt ?? timestamp,
        input.id,
      );
    return { created: false };
  }

  getMedia(id: string): Record<string, unknown> | null {
    return (this.db.prepare("SELECT * FROM instagram_media WHERE id = ?").get(id) as Row | undefined) ?? null;
  }

  listMedia(filter: { origin?: string; parentId?: string } = {}): Record<string, unknown>[] {
    const where: string[] = [];
    const values: string[] = [];
    if (filter.origin) {
      where.push("origin = ?");
      values.push(filter.origin);
    }
    if (filter.parentId) {
      where.push("parent_id = ?");
      values.push(filter.parentId);
    }
    return this.db
      .prepare(`SELECT * FROM instagram_media ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY timestamp_utc ASC`)
      .all(...values) as Record<string, unknown>[];
  }

  countMedia(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM instagram_media").get();
    return row ? Number(row["c"]) : 0;
  }

  // --------------------------------------------------------------- volumes

  /** Register or find a source volume by stable identity, not by name. */
  ensureVolume(input: { label: string; identity: string; kind: "internal" | "external" | "other" }): string {
    const existing = this.db
      .prepare("SELECT id FROM source_volumes WHERE volume_identity = ?")
      .get(input.identity);
    if (existing) return str(existing, "id");
    const id = newPrefixedId("sv");
    this.db
      .prepare("INSERT INTO source_volumes (id, label, volume_identity, kind, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, input.label, input.identity, input.kind, now());
    return id;
  }

  /** One source volume by id; the identity is what revalidation compares. */
  getVolume(id: string): { id: string; label: string; identity: string; kind: string } | null {
    const row = this.db
      .prepare("SELECT id, label, volume_identity, kind FROM source_volumes WHERE id = ?")
      .get(id);
    if (!row) return null;
    return {
      id: str(row, "id"),
      label: str(row, "label"),
      identity: str(row, "volume_identity"),
      kind: str(row, "kind"),
    };
  }

  // ---------------------------------------------------------------- assets

  /**
   * Register a checked asset in the private register. This is host-only data:
   * original name/path never appear in agent-facing projections.
   */
  registerAsset(input: {
    sourceVolumeId?: string | null;
    relativePath?: string | null;
    originalName?: string | null;
    contentHash?: string | null;
    mime?: string | null;
    width?: number | null;
    height?: number | null;
    orientation?: number | null;
    provenance?: "export" | "website" | "instagram" | "extra" | "manual";
    classification?: "red" | "yellow" | "green" | "unknown";
    classificationReason?: string | null;
    classificationVersion?: string | null;
    id?: string;
  }): string {
    const id = input.id ?? newPrefixedId("as");
    const timestamp = now();
    const classification = input.classification ?? "unknown";
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO assets (id, source_volume_id, relative_path, original_name, content_hash, width, height,
             orientation, mime, classification, classification_reason, classification_version, classification_at,
             provenance, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             content_hash = excluded.content_hash,
             classification = excluded.classification,
             classification_reason = excluded.classification_reason,
             classification_version = excluded.classification_version,
             classification_at = excluded.classification_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.sourceVolumeId ?? null,
          input.relativePath ?? null,
          input.originalName ?? null,
          input.contentHash ?? null,
          input.width ?? null,
          input.height ?? null,
          input.orientation ?? null,
          input.mime ?? null,
          classification,
          input.classificationReason ?? null,
          input.classificationVersion ?? null,
          timestamp,
          input.provenance ?? "export",
          timestamp,
          timestamp,
        );
      const version = this.db
        .prepare("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM asset_versions WHERE asset_id = ?")
        .get(id);
      this.db
        .prepare(
          "INSERT INTO asset_versions (asset_id, version, content_hash, classification, reason, classification_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          version ? num(version, "next") : 1,
          input.contentHash ?? "",
          classification,
          input.classificationReason ?? null,
          input.classificationVersion ?? null,
          timestamp,
        );
    });
    return id;
  }

  getAsset(id: string): {
    id: string;
    sourceVolumeId: string | null;
    originalName: string | null;
    relativePath: string | null;
    contentHash: string | null;
    classification: "red" | "yellow" | "green" | "unknown";
    classificationReason: string | null;
    classificationVersion: string | null;
    provenance: string;
  } {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `asset not found: ${id}`);
    return {
      id: str(row, "id"),
      sourceVolumeId: optStr(row, "source_volume_id"),
      originalName: optStr(row, "original_name"),
      relativePath: optStr(row, "relative_path"),
      contentHash: optStr(row, "content_hash"),
      classification: str(row, "classification") as "red" | "yellow" | "green" | "unknown",
      classificationReason: optStr(row, "classification_reason"),
      classificationVersion: optStr(row, "classification_version"),
      provenance: str(row, "provenance"),
    };
  }

  /** Upload assets: no source path, bound to the synthetic `upload:` volume. */
  listUploadAssets(): {
    id: string;
    sourceVolumeId: string | null;
    originalName: string | null;
    contentHash: string | null;
    classification: "red" | "yellow" | "green" | "unknown";
    classificationReason: string | null;
    classificationVersion: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT a.id, a.source_volume_id, a.original_name, a.content_hash, a.classification,
                a.classification_reason, a.classification_version
         FROM assets a JOIN source_volumes v ON v.id = a.source_volume_id
         WHERE a.relative_path IS NULL AND v.volume_identity LIKE 'upload:%'
         ORDER BY a.id`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      id: str(row, "id"),
      sourceVolumeId: optStr(row, "source_volume_id"),
      originalName: optStr(row, "original_name"),
      contentHash: optStr(row, "content_hash"),
      classification: str(row, "classification") as "red" | "yellow" | "green" | "unknown",
      classificationReason: optStr(row, "classification_reason"),
      classificationVersion: optStr(row, "classification_version"),
    }));
  }

  /**
   * Latest recorded decision for exactly these bytes that was not a hold.
   * A held asset recovers from this instead of being re-judged from scratch.
   */
  latestClassifiedAssetVersion(assetId: string, contentHash: string): {
    version: number;
    classification: "red" | "yellow" | "green";
    reason: string | null;
    classificationVersion: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT version, classification, reason, classification_version
         FROM asset_versions
         WHERE asset_id = ? AND content_hash = ? AND classification <> 'unknown'
         ORDER BY version DESC LIMIT 1`,
      )
      .get(assetId, contentHash);
    if (!row) return null;
    return {
      version: num(row, "version"),
      classification: str(row, "classification") as "red" | "yellow" | "green",
      reason: optStr(row, "reason"),
      classificationVersion: optStr(row, "classification_version"),
    };
  }

  /**
   * First accepted (green/yellow) asset whose stored content hash equals
   * `storedContentHash` on the given source volume, if any. Upload idempotency
   * (#109) resolves a retried upload here instead of ingesting a duplicate;
   * the idempotency key itself is never stored. Uploads store the sha256 of
   * their sanitized derivative (the only archived copy), not the raw body, so
   * callers must pass that stored hash. The volume is part of the lookup: a
   * retry must not inherit the relative path of an asset that came from an
   * export or website volume.
   */
  findAssetByContentHash(storedContentHash: string, volumeIdentity: string): {
    id: string;
    classification: "green" | "yellow";
    reasonCode: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT a.id, a.classification, a.classification_reason FROM assets a
         JOIN source_volumes v ON v.id = a.source_volume_id
         WHERE a.content_hash = ? AND a.classification IN ('green','yellow')
           AND v.volume_identity = ?
         ORDER BY a.created_at ASC, a.rowid ASC LIMIT 1`,
      )
      .get(storedContentHash, volumeIdentity);
    if (!row) return null;
    return {
      id: str(row, "id"),
      classification: str(row, "classification") as "green" | "yellow",
      reasonCode: optStr(row, "classification_reason") ?? "content_hash_match",
    };
  }

  // -------------------------------------------------------- rights decisions

  /**
   * Append a rights decision. Imports may only propose: the trusted host layer
   * (a human) decides via `decideRightsProposal`. History is kept, no unique
   * constraint; the latest CONFIRMED row per scope is the effective one.
   */
  addRightsDecision(input: AddRightsDecisionInput): RightsDecision {
    if (!RIGHTS_SCOPES.includes(input.scopeKind) || input.scopeId.trim() === "") {
      throw new AppError(ERROR_CODES.validation, "rights scopeKind and scopeId are required");
    }
    if (!RIGHTS_SOURCES.includes(input.source)) {
      throw new AppError(ERROR_CODES.validation, `unknown rights source: ${String(input.source)}`);
    }
    const status = input.status ?? (input.source === "import" ? "proposed" : "confirmed");
    if (!RIGHTS_STATUSES.includes(status)) {
      throw new AppError(ERROR_CODES.validation, `unknown rights status: ${String(status)}`);
    }
    if (input.source === "import" && status !== "proposed") {
      throw new AppError(ERROR_CODES.policy, "imported rights decisions can only be proposed; a human must decide");
    }
    if (input.source === "import" && input.decidedBy != null && input.decidedBy.trim() !== "") {
      throw new AppError(ERROR_CODES.policy, "imported rights decisions cannot carry a decidedBy");
    }
    const rights = input.rights ?? "unknown";
    const external = input.externalProcessing ?? "unknown";
    if (!RIGHTS_VALUES.includes(rights) || !EXTERNAL_PROCESSING.includes(external)) {
      throw new AppError(ERROR_CODES.validation, "invalid rights or externalProcessing value");
    }
    const embargoUntil = validateEmbargo(input.embargoUntil);
    const id = input.id ?? newPrefixedId("rd");
    const timestamp = input.createdAt ?? now();
    this.db
      .prepare(
        `INSERT INTO rights_decisions (id, scope_kind, scope_id, status, rights, accreditation, embargo_until,
           external_processing, instagram_allowed, ai_allowed, source, note, decided_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.scopeKind,
        input.scopeId,
        status,
        rights,
        input.accreditation ?? null,
        embargoUntil,
        external,
        input.instagramAllowed === true ? 1 : 0,
        input.aiAllowed === true ? 1 : 0,
        input.source,
        input.note ?? null,
        input.decidedBy ?? null,
        timestamp,
        timestamp,
      );
    return this.getRightsDecision(id);
  }

  getRightsDecision(id: string): RightsDecision {
    const row = this.db.prepare("SELECT * FROM rights_decisions WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `rights decision not found: ${id}`);
    return rightsDecisionFrom(row as Row);
  }

  /** Human decision on a proposal; a confirmed/rejected row is immutable. */
  decideRightsProposal(id: string, decision: "confirmed" | "rejected", decidedBy: string): RightsDecision {
    if (decision !== "confirmed" && decision !== "rejected") {
      throw new AppError(ERROR_CODES.validation, `unknown rights decision: ${String(decision)}`);
    }
    if (typeof decidedBy !== "string" || decidedBy.trim() === "") {
      throw new AppError(ERROR_CODES.validation, "decidedBy is required for a rights decision");
    }
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT status FROM rights_decisions WHERE id = ?").get(id);
      if (!existing) throw new AppError(ERROR_CODES.notFound, `rights decision not found: ${id}`);
      if (str(existing as Row, "status") !== "proposed") {
        throw new AppError(ERROR_CODES.conflict, "rights decision is no longer proposed");
      }
      const result = this.db
        .prepare("UPDATE rights_decisions SET status = ?, decided_by = ?, updated_at = ? WHERE id = ? AND status = 'proposed'")
        .run(decision, decidedBy, now(), id);
      if (Number(result.changes) !== 1) {
        throw new AppError(ERROR_CODES.conflict, "rights decision is no longer proposed");
      }
      return this.getRightsDecision(id);
    });
  }

  listRightsDecisions(filter: {
    scopeKind: RightsScopeKind;
    scopeId: string;
    status?: RightsDecisionStatus;
  }): RightsDecision[] {
    if (!RIGHTS_SCOPES.includes(filter.scopeKind)) {
      throw new AppError(ERROR_CODES.validation, `unknown rights scopeKind: ${String(filter.scopeKind)}`);
    }
    const where = ["scope_kind = ?", "scope_id = ?"];
    const values: string[] = [filter.scopeKind, filter.scopeId];
    if (filter.status !== undefined) {
      if (!RIGHTS_STATUSES.includes(filter.status)) {
        throw new AppError(ERROR_CODES.validation, `unknown rights status: ${String(filter.status)}`);
      }
      where.push("status = ?");
      values.push(filter.status);
    }
    const rows = this.db
      .prepare(`SELECT * FROM rights_decisions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC`)
      .all(...values) as Row[];
    return rows.map(rightsDecisionFrom);
  }

  /** All rights decisions for the operator CLI (host-only). */
  listAllRightsDecisions(): RightsDecision[] {
    const rows = this.db
      .prepare("SELECT * FROM rights_decisions ORDER BY scope_kind ASC, scope_id ASC, created_at DESC, rowid DESC")
      .all() as Row[];
    return rows.map(rightsDecisionFrom);
  }

  /**
   * Effective rights per asset: the latest CONFIRMED asset decision, falling
   * back to the latest CONFIRMED article decision for the series. Proposals and
   * rejections are never returned. The article fallback is resolved here as
   * well so callers can pass the result straight into `evaluateRights`.
   */
  effectiveRights(assetIds: string[], articleId?: string | null): { assetId: string; decision: RightsView | null }[] {
    let articleDecision: RightsView | null = null;
    if (articleId != null && articleId !== "") {
      const row = this.db
        .prepare(
          "SELECT * FROM rights_decisions WHERE scope_kind = 'article' AND scope_id = ? AND status = 'confirmed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .get(articleId);
      if (row) articleDecision = rightsViewFrom(row as Row);
    }
    const assetStmt = this.db.prepare(
      "SELECT * FROM rights_decisions WHERE scope_kind = 'asset' AND scope_id = ? AND status = 'confirmed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    );
    return assetIds.map((assetId) => {
      const row = assetStmt.get(assetId);
      return { assetId, decision: row ? rightsViewFrom(row as Row) : articleDecision };
    });
  }

  // ---------------------------------------------------------------- drafts

  createDraft(input: {
    format: DraftFormat;
    accountId?: string | null;
    sourceKind: string;
    sourceRef?: string | null;
    caption?: string;
    timezone?: string;
    /** New drafts start at 1; an explicit 0 marks a just-created UI draft. */
    revision?: number;
  }): Draft {
    const id = newPrefixedId("dr");
    const timestamp = now();
    const revision = input.revision ?? 1;
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO drafts (id, revision, format, account_id, source_kind, source_ref, caption, timezone, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          revision,
          input.format,
          input.accountId ?? null,
          input.sourceKind,
          input.sourceRef ?? null,
          input.caption ?? "",
          input.timezone ?? "Europe/Vienna",
          timestamp,
          timestamp,
        );
      this.addEvent(id, "draft.created", { format: input.format, sourceKind: input.sourceKind }, revision);
    });
    return this.getDraft(id);
  }

  getDraft(id: string): Draft {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `draft not found: ${id}`);
    return draftFrom(row);
  }

  findDraft(id: string): Draft | null {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id);
    return row ? draftFrom(row) : null;
  }

  listDrafts(status?: DraftStatus): Draft[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM drafts WHERE status = ? ORDER BY updated_at DESC").all(status) as Row[])
      : (this.db.prepare("SELECT * FROM drafts ORDER BY updated_at DESC").all() as Row[]);
    return rows.map(draftFrom);
  }

  /**
   * Apply a patch only to the expected revision. Any write bumps the revision,
   * invalidates an older approval and records an event.
   */
  updateDraft(
    id: string,
    expectedRevision: number,
    patch: Partial<Pick<Draft, "caption" | "format" | "accountId" | "scheduleLocal" | "scheduleUtc" | "status" | "policyState">>,
  ): Draft {
    const allowedKeys = ["caption", "format", "accountId", "scheduleLocal", "scheduleUtc", "status", "policyState"] as const;
    const columns: string[] = [];
    const values: (string | null)[] = [];
    const columnFor: Record<(typeof allowedKeys)[number], string> = {
      caption: "caption",
      format: "format",
      accountId: "account_id",
      scheduleLocal: "schedule_local",
      scheduleUtc: "schedule_utc",
      status: "status",
      policyState: "policy_state",
    };
    for (const key of allowedKeys) {
      if (key in patch) {
        columns.push(`${columnFor[key]} = ?`);
        values.push(patch[key] ?? null);
      }
    }
    if (columns.length === 0) return this.getDraft(id);

    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE drafts SET ${columns.join(", ")}, revision = revision + 1,
             approved_revision = NULL, approved_at = NULL, approval_record_id = NULL,
             updated_at = ? WHERE id = ? AND revision = ?`,
        )
        .run(...values, now(), id, expectedRevision);
      if (Number(result.changes) !== 1) {
        throw new AppError(ERROR_CODES.conflict, "draft revision is stale", {
          expected: expectedRevision,
          current: this.findDraft(id)?.revision ?? null,
        });
      }
      const draft = this.getDraft(id);
      this.addEvent(id, "draft.updated", { patch }, draft.revision);
      return draft;
    });
  }

  // --------------------------------------------------------- draft images

  addDraftImage(draftId: string, assetId: string, options: { altText?: string; position?: number } = {}): DraftImage {
    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM draft_images WHERE draft_id = ? AND asset_id = ?")
        .get(draftId, assetId);
      if (existing) return imageFrom(existing);
      const max = this.db
        .prepare("SELECT COALESCE(MAX(position), -1) AS max_pos FROM draft_images WHERE draft_id = ? AND role = 'main'")
        .get(draftId);
      const next = options.position ?? (max ? num(max, "max_pos") + 1 : 0);
      this.db
        .prepare(
          "INSERT INTO draft_images (draft_id, asset_id, position, alt_text, role) VALUES (?, ?, ?, ?, 'main')",
        )
        .run(draftId, assetId, next, options.altText ?? "");
      const draft = this.getDraft(draftId);
      this.addEvent(draftId, "draft.image_added", { assetId, position: next }, draft.revision);
      const row = this.db
        .prepare("SELECT * FROM draft_images WHERE draft_id = ? AND asset_id = ?")
        .get(draftId, assetId);
      if (!row) throw new AppError(ERROR_CODES.internal, "image insert failed");
      return imageFrom(row);
    });
  }

  removeDraftImage(draftId: string, assetId: string): void {
    this.transaction(() => {
      const result = this.db
        .prepare("DELETE FROM draft_images WHERE draft_id = ? AND asset_id = ?")
        .run(draftId, assetId);
      if (Number(result.changes) !== 1) throw new AppError(ERROR_CODES.notFound, "image not in draft");
      this.normalizePositions(draftId);
      const draft = this.getDraft(draftId);
      this.addEvent(draftId, "draft.image_removed", { assetId }, draft.revision);
    });
  }

  /**
   * Reorder by asset IDs. Order is never identity: rows keep their asset ID,
   * alt text, crop and tags; only `position` changes.
   */
  reorderDraftImages(draftId: string, orderedAssetIds: string[]): DraftImage[] {
    return this.transaction(() => {
      const current = this.listDraftImages(draftId);
      const currentIds = current.map((image) => image.assetId).sort();
      const wanted = [...orderedAssetIds].sort();
      if (currentIds.length !== wanted.length || currentIds.some((id, i) => id !== wanted[i])) {
        throw new AppError(ERROR_CODES.validation, "order must be a permutation of the draft images");
      }
      // Move to a temporary range first to avoid the unique position index.
      this.db.prepare("UPDATE draft_images SET position = position + 10000 WHERE draft_id = ?").run(draftId);
      const update = this.db.prepare("UPDATE draft_images SET position = ? WHERE draft_id = ? AND asset_id = ?");
      orderedAssetIds.forEach((assetId, index) => update.run(index, draftId, assetId));
      this.normalizePositions(draftId);
      const draft = this.getDraft(draftId);
      this.addEvent(draftId, "draft.images_reordered", { orderedAssetIds }, draft.revision);
      return this.listDraftImages(draftId);
    });
  }

  private normalizePositions(draftId: string): void {
    const rows = this.db
      .prepare("SELECT asset_id FROM draft_images WHERE draft_id = ? AND role = 'main' ORDER BY position ASC")
      .all(draftId) as Row[];
    const update = this.db.prepare("UPDATE draft_images SET position = ? WHERE draft_id = ? AND asset_id = ?");
    rows.forEach((row, index) => update.run(index, draftId, str(row, "asset_id")));
  }

  listDraftImages(draftId: string): DraftImage[] {
    const rows = this.db
      .prepare("SELECT * FROM draft_images WHERE draft_id = ? ORDER BY position ASC")
      .all(draftId) as Row[];
    return rows.map(imageFrom);
  }

  setDraftImageFields(
    draftId: string,
    assetId: string,
    fields: { altText?: string; cropJson?: string },
  ): DraftImage {
    return this.transaction(() => {
      const sets: string[] = [];
      const values: string[] = [];
      if (fields.altText !== undefined) {
        sets.push("alt_text = ?");
        values.push(fields.altText);
      }
      if (fields.cropJson !== undefined) {
        sets.push("crop_json = ?");
        values.push(fields.cropJson);
      }
      if (sets.length > 0) {
        const result = this.db
          .prepare(`UPDATE draft_images SET ${sets.join(", ")} WHERE draft_id = ? AND asset_id = ?`)
          .run(...values, draftId, assetId);
        if (Number(result.changes) !== 1) throw new AppError(ERROR_CODES.notFound, "image not in draft");
        const draft = this.getDraft(draftId);
        this.addEvent(draftId, "draft.image_updated", { assetId, fields: Object.keys(fields) }, draft.revision);
      }
      const row = this.db
        .prepare("SELECT * FROM draft_images WHERE draft_id = ? AND asset_id = ?")
        .get(draftId, assetId);
      if (!row) throw new AppError(ERROR_CODES.notFound, "image not in draft");
      return imageFrom(row);
    });
  }

  // ----------------------------------------------------------- person tags

  addPersonTag(input: {
    draftId: string;
    assetId?: string | null;
    handle: string;
    role: "mention" | "image_tag" | "collaborator";
    x?: number | null;
    y?: number | null;
    confirmed?: boolean;
  }): string {
    const draft = this.getDraft(input.draftId);
    if (!["mention", "image_tag", "collaborator"].includes(input.role)) {
      throw new AppError(ERROR_CODES.validation, `unknown person role: ${String(input.role)}`);
    }
    const handle = input.handle.replace(/^@/, "").trim();
    // Only a public, syntactically valid Instagram username may ever be linked.
    if (!/^[A-Za-z0-9._]{1,30}$/.test(handle)) {
      throw new AppError(ERROR_CODES.validation, "handle is not a valid public username");
    }
    if (input.role === "image_tag") {
      if (input.assetId == null || input.x == null || input.y == null) {
        throw new AppError(ERROR_CODES.validation, "image tags need assetId, x and y");
      }
      if (input.x < 0 || input.x > 1 || input.y < 0 || input.y > 1) {
        throw new AppError(ERROR_CODES.validation, "tag coordinates must be between 0 and 1");
      }
      const inDraft = this.db
        .prepare("SELECT 1 AS ok FROM draft_images WHERE draft_id = ? AND asset_id = ?")
        .get(input.draftId, input.assetId);
      if (!inDraft) throw new AppError(ERROR_CODES.notFound, "tagged image is not part of this draft");
    } else if (input.assetId != null) {
      throw new AppError(ERROR_CODES.validation, "only image tags may reference an image");
    }
    if (input.role === "collaborator") {
      // Stories do not support collaborators (verified Meta API limit).
      if (draft.format === "story") {
        throw new AppError(ERROR_CODES.policy, "stories do not support collaborators");
      }
      const row = this.db
        .prepare("SELECT COUNT(*) AS c FROM person_tags WHERE draft_id = ? AND role = 'collaborator'")
        .get(input.draftId);
      if (row && Number(row["c"]) >= 3) {
        throw new AppError(ERROR_CODES.policy, "at most three collaborators per post");
      }
    }
    const id = newPrefixedId("pt");
    this.db
      .prepare(
        `INSERT INTO person_tags (id, draft_id, asset_id, handle, role, x, y, confirmed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, input.draftId, input.assetId ?? null, handle, input.role,
        input.x ?? null, input.y ?? null, input.confirmed ? 1 : 0, now(),
      );
    this.addEvent(input.draftId, "draft.person_added", { id, role: input.role }, draft.revision);
    return id;
  }

  getPersonTag(id: string): { id: string; draftId: string; handle: string; role: string; confirmed: boolean } {
    const row = this.db.prepare("SELECT * FROM person_tags WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `person tag not found: ${id}`);
    return {
      id: str(row, "id"),
      draftId: str(row, "draft_id"),
      handle: str(row, "handle"),
      role: str(row, "role"),
      confirmed: Number(row["confirmed"]) === 1,
    };
  }

  /** The human confirms a public username at most once; the gate counts only confirmed tags. */
  confirmPersonTag(id: string): void {
    const tag = this.getPersonTag(id);
    if (tag.confirmed) return;
    this.db.prepare("UPDATE person_tags SET confirmed = 1 WHERE id = ?").run(id);
    this.addEvent(tag.draftId, "draft.person_confirmed", { id }, this.getDraft(tag.draftId).revision);
  }

  listPersonTags(draftId: string): {
    id: string; assetId: string | null; handle: string; role: string; x: number | null; y: number | null; confirmed: boolean;
  }[] {
    const rows = this.db
      .prepare("SELECT * FROM person_tags WHERE draft_id = ? ORDER BY created_at ASC")
      .all(draftId) as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      assetId: optStr(row, "asset_id"),
      handle: str(row, "handle"),
      role: str(row, "role"),
      x: row["x"] == null ? null : Number(row["x"]),
      y: row["y"] == null ? null : Number(row["y"]),
      confirmed: Number(row["confirmed"]) === 1,
    }));
  }

  removePersonTag(id: string): void {
    const tag = this.getPersonTag(id);
    this.db.prepare("DELETE FROM person_tags WHERE id = ?").run(id);
    this.addEvent(tag.draftId, "draft.person_removed", { id }, null);
  }

  /** Asset classifications of every image in the draft; drives post-wide policy. */
  draftPolicyAssets(draftId: string): { assetId: string; classification: string }[] {
    const rows = this.db
      .prepare(
        `SELECT di.asset_id AS asset_id, a.classification AS classification
         FROM draft_images di JOIN assets a ON a.id = di.asset_id
         WHERE di.draft_id = ? ORDER BY di.position ASC`,
      )
      .all(draftId) as Row[];
    return rows.map((row) => ({ assetId: str(row, "asset_id"), classification: str(row, "classification") }));
  }


  // -------------------------------------------------------------- comments

  addComment(input: {
    draftId: string;
    targetKind: Comment["targetKind"];
    body: string;
    author: Comment["author"];
    origin: Comment["origin"];
    sourceRevision: number;
    assetId?: string | null;
    field?: string | null;
    replyTo?: string | null;
    idempotencyKey?: string | null;
  }): Comment {
    return this.transaction(() => {
      if (input.idempotencyKey) {
        const existing = this.db
          .prepare("SELECT * FROM comments WHERE idempotency_key = ?")
          .get(input.idempotencyKey);
        if (existing) return commentFrom(existing);
      }
      const id = newPrefixedId("cm");
      const timestamp = now();
      this.db
        .prepare(
          `INSERT INTO comments (id, draft_id, target_kind, asset_id, field, body, author, origin,
             source_revision, reply_to, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.draftId,
          input.targetKind,
          input.assetId ?? null,
          input.field ?? null,
          input.body,
          input.author,
          input.origin,
          input.sourceRevision,
          input.replyTo ?? null,
          input.idempotencyKey ?? null,
          timestamp,
          timestamp,
        );
      this.addEvent(input.draftId, "comment.created", { commentId: id, targetKind: input.targetKind }, input.sourceRevision);
      const row = this.db.prepare("SELECT * FROM comments WHERE id = ?").get(id);
      if (!row) throw new AppError(ERROR_CODES.internal, "comment insert failed");
      return commentFrom(row);
    });
  }

  listComments(draftId: string, status?: Comment["status"]): Comment[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM comments WHERE draft_id = ? AND status = ? ORDER BY created_at ASC").all(draftId, status) as Row[])
      : (this.db.prepare("SELECT * FROM comments WHERE draft_id = ? ORDER BY created_at ASC").all(draftId) as Row[]);
    return rows.map(commentFrom);
  }

  setCommentStatus(id: string, status: Comment["status"]): void {
    this.db.prepare("UPDATE comments SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
  }

  // ----------------------------------------------------------- suggestions

  addSuggestion(input: {
    draftId: string;
    baseRevision: number;
    changes: Record<string, unknown>;
    commentId?: string | null;
  }): string {
    return this.transaction(() => {
      const draft = this.getDraft(input.draftId);
      const id = newPrefixedId("sg");
      const status = draft.revision === input.baseRevision ? "proposed" : "stale";
      this.db
        .prepare(
          "INSERT INTO suggestions (id, draft_id, comment_id, base_revision, changes_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, input.draftId, input.commentId ?? null, input.baseRevision, JSON.stringify(input.changes), status, now());
      this.addEvent(input.draftId, "suggestion.created", { suggestionId: id, baseRevision: input.baseRevision, status }, draft.revision);
      return id;
    });
  }

  getSuggestion(id: string): { id: string; draftId: string; baseRevision: number; changesJson: string; status: string; commentId: string | null } {
    const row = this.db.prepare("SELECT * FROM suggestions WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `suggestion not found: ${id}`);
    return {
      id: str(row, "id"),
      draftId: str(row, "draft_id"),
      baseRevision: num(row, "base_revision"),
      changesJson: str(row, "changes_json"),
      status: str(row, "status"),
      commentId: optStr(row, "comment_id"),
    };
  }

  decideSuggestion(id: string, decision: "accepted" | "discarded"): void {
    this.transaction(() => {
      const suggestion = this.getSuggestion(id);
      const result = this.db
        .prepare("UPDATE suggestions SET status = ?, decided_at = ? WHERE id = ? AND status = 'proposed'")
        .run(decision, now(), id);
      if (Number(result.changes) === 1) {
        this.addEvent(suggestion.draftId, `suggestion.${decision}`, { suggestionId: id }, this.getDraft(suggestion.draftId).revision);
      }
    });
  }

  // ----------------------------------------------------------------- links

  /**
   * Insert or refresh a link suggestion. A manual decision (confirmed or
   * rejected by the human) is never silently replaced by a sync.
   */
  upsertLink(input: {
    kind: Link["kind"];
    articleId?: string | null;
    assetId?: string | null;
    mediaId: string;
    status: Link["status"];
    evidence: Link["evidence"];
    evidenceLevel: number;
    manual?: boolean;
    provenanceNote?: string | null;
  }): { link: Link; conflicted: boolean } {
    return this.transaction(() => {
      const column = input.kind === "article_post" ? "article_id" : "asset_id";
      const target = input.kind === "article_post" ? input.articleId : input.assetId;
      if (!target) throw new AppError(ERROR_CODES.validation, `${column} is required`);
      const existing = this.db
        .prepare(`SELECT * FROM links WHERE kind = ? AND ${column} = ? AND media_id = ?`)
        .get(input.kind, target, input.mediaId);

      const timestamp = now();
      let linkId: string;
      let conflicted = false;

      if (!existing) {
        linkId = newPrefixedId("ln");
        this.db
          .prepare(
            `INSERT INTO links (id, kind, article_id, asset_id, media_id, status, evidence, evidence_level,
               provenance_note, manual, last_checked_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            linkId,
            input.kind,
            input.articleId ?? null,
            input.assetId ?? null,
            input.mediaId,
            input.status,
            input.evidence,
            input.evidenceLevel,
            input.provenanceNote ?? null,
            input.manual ? 1 : 0,
            timestamp,
            timestamp,
            timestamp,
          );
      } else {
        linkId = str(existing, "id");
        const manual = num(existing, "manual") === 1;
        const manualStatus = str(existing, "status");
        if (manual) {
          conflicted = manualStatus !== input.status && manualStatus !== "recheck";
          this.db
            .prepare("UPDATE links SET last_checked_at = ?, updated_at = ? WHERE id = ?")
            .run(timestamp, timestamp, linkId);
        } else {
          this.db
            .prepare(
              "UPDATE links SET status = ?, evidence = ?, evidence_level = ?, provenance_note = ?, last_checked_at = ?, updated_at = ? WHERE id = ?",
            )
            .run(
              input.status,
              input.evidence,
              input.evidenceLevel,
              input.provenanceNote ?? null,
              timestamp,
              timestamp,
              linkId,
            );
        }
      }
      const row = this.db.prepare("SELECT * FROM links WHERE id = ?").get(linkId);
      if (!row) throw new AppError(ERROR_CODES.internal, "link write failed");
      return {
        link: {
          id: str(row, "id"),
          kind: str(row, "kind") as Link["kind"],
          articleId: optStr(row, "article_id"),
          assetId: optStr(row, "asset_id"),
          mediaId: optStr(row, "media_id"),
          status: str(row, "status") as Link["status"],
          evidence: str(row, "evidence") as Link["evidence"],
          evidenceLevel: num(row, "evidence_level"),
          manual: num(row, "manual") === 1,
        },
        conflicted,
      };
    });
  }

  /** Human decision on a link: confirmed/rejected become manual and stick. */
  decideLink(id: string, status: "confirmed" | "rejected" | "recheck"): void {
    const result = this.db
      .prepare("UPDATE links SET status = ?, manual = ?, evidence = 'manual', updated_at = ? WHERE id = ?")
      .run(status, status === "recheck" ? 0 : 1, now(), id);
    if (Number(result.changes) !== 1) throw new AppError(ERROR_CODES.notFound, `link not found: ${id}`);
  }

  listLinks(filter: { kind?: Link["kind"]; status?: Link["status"]; articleId?: string } = {}): Link[] {
    const where: string[] = [];
    const values: string[] = [];
    if (filter.kind) {
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.status) {
      where.push("status = ?");
      values.push(filter.status);
    }
    if (filter.articleId) {
      where.push("article_id = ?");
      values.push(filter.articleId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM links ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC`)
      .all(...values) as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      kind: str(row, "kind") as Link["kind"],
      articleId: optStr(row, "article_id"),
      assetId: optStr(row, "asset_id"),
      mediaId: optStr(row, "media_id"),
      status: str(row, "status") as Link["status"],
      evidence: str(row, "evidence") as Link["evidence"],
      evidenceLevel: num(row, "evidence_level"),
      manual: num(row, "manual") === 1,
    }));
  }

  // --------------------------------------------------------------- approvals

  /** Read one signed approval by id; throws notFound for a missing record. */
  getApproval(id: string): Approval {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `approval not found: ${id}`);
    return {
      id: str(row, "id"),
      draftId: str(row, "draft_id"),
      revision: num(row, "revision"),
      accountId: optStr(row, "account_id"),
      mediaHashes: JSON.parse(str(row, "media_hashes_json")) as string[],
      payloadJson: optStr(row, "payload_json"),
      policyState: str(row, "policy_state") as Approval["policyState"],
      signature: str(row, "signature"),
      signer: str(row, "signer"),
      scheduleUtc: optStr(row, "schedule_utc"),
      createdAt: optStr(row, "created_at") ?? "",
    };
  }

  /** Insert the canonical signed approval record (host-only, never agent-facing). */
  addApproval(input: {
    id: string;
    draftId: string;
    revision: number;
    accountId: string;
    mediaHashes: string[];
    payloadJson: string;
    signature: string;
    signer: string;
    policyState: Approval["policyState"];
    scheduleLocal?: string | null;
    scheduleUtc?: string | null;
    createdAt?: string;
  }): Approval {
    const timestamp = input.createdAt ?? now();
    this.db
      .prepare(
        `INSERT INTO approvals (id, draft_id, revision, account_id, media_hashes_json, payload_json,
           schedule_utc, policy_state, signature, signer, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.draftId,
        input.revision,
        input.accountId,
        JSON.stringify(input.mediaHashes),
        input.payloadJson,
        input.scheduleUtc ?? null,
        input.policyState,
        input.signature,
        input.signer,
        timestamp,
      );
    return this.getApproval(input.id);
  }

  /** Approvals that still bind the current draft revision (operator overview). */
  listActiveApprovals(): {
    id: string; draftId: string; revision: number; signer: string; createdAt: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT a.id, a.draft_id, a.revision, a.signer, a.created_at
         FROM approvals a JOIN drafts d ON d.id = a.draft_id
         WHERE a.revision = d.revision ORDER BY a.created_at DESC`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      draftId: str(row, "draft_id"),
      revision: num(row, "revision"),
      signer: str(row, "signer"),
      createdAt: str(row, "created_at"),
    }));
  }

  /** Connected accounts for the operator overview; never includes token refs. */
  listAccounts(): {
    id: string; username: string; loginMethod: string; externalAccountId: string;
  }[] {
    const rows = this.db.prepare("SELECT * FROM accounts ORDER BY created_at ASC").all() as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      username: str(row, "username"),
      loginMethod: str(row, "login_method"),
      externalAccountId: str(row, "external_account_id"),
    }));
  }

  /** Non-secret account rows for the account/status views. */
  listAccountsDetailed(): Account[] {
    const rows = this.db.prepare("SELECT * FROM accounts ORDER BY created_at ASC").all() as Row[];
    return rows.map(accountFrom);
  }

  findAccountByExternalId(externalAccountId: string): Account | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE external_account_id = ?").get(externalAccountId);
    return row ? accountFrom(row as Row) : null;
  }

  getAccount(id: string): Account {
    const row = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `account not found: ${id}`);
    return accountFrom(row as Row);
  }

  /**
   * Insert or refresh a connected account. Keyed by the stable external id so a
   * re-connect updates the same row instead of creating a duplicate.
   */
  upsertAccount(input: {
    id: string;
    loginMethod: string;
    externalAccountId: string;
    username: string;
    capabilitiesJson?: string;
    tokenRef?: string | null;
    tokenExpiresAt?: string | null;
    scopesJson?: string;
    status?: string;
  }): Account {
    if (input.id.trim() === "" || input.externalAccountId.trim() === "" || input.username.trim() === "") {
      throw new AppError(ERROR_CODES.validation, "account id, external id and username are required");
    }
    if (!["instagram_login", "unified_login"].includes(input.loginMethod)) {
      throw new AppError(ERROR_CODES.validation, `unknown login method: ${input.loginMethod}`);
    }
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO accounts (id, provider, login_method, external_account_id, username, capabilities_json,
           token_ref, token_expires_at, scopes_json, status, created_at, updated_at)
         VALUES (?, 'instagram', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(external_account_id) DO UPDATE SET
           username = excluded.username, capabilities_json = excluded.capabilities_json,
           token_ref = excluded.token_ref, token_expires_at = excluded.token_expires_at,
           scopes_json = excluded.scopes_json, status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.loginMethod,
        input.externalAccountId,
        input.username,
        input.capabilitiesJson ?? "{}",
        input.tokenRef ?? null,
        input.tokenExpiresAt ?? null,
        input.scopesJson ?? "[]",
        input.status ?? "active",
        timestamp,
        timestamp,
      );
    return this.findAccountByExternalId(input.externalAccountId) ?? this.getAccount(input.id);
  }

  setAccountStatus(id: string, status: string): void {
    const result = this.db.prepare("UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
    if (Number(result.changes) !== 1) throw new AppError(ERROR_CODES.notFound, `account not found: ${id}`);
  }

  updateAccountToken(id: string, patch: { tokenExpiresAt: string | null; scopesJson: string; tokenRef?: string | null }): void {
    const result = this.db
      .prepare("UPDATE accounts SET token_expires_at = ?, scopes_json = ?, token_ref = ?, updated_at = ? WHERE id = ?")
      .run(patch.tokenExpiresAt, patch.scopesJson, patch.tokenRef ?? null, now(), id);
    if (Number(result.changes) !== 1) throw new AppError(ERROR_CODES.notFound, `account not found: ${id}`);
  }

  // ----------------------------------------------------------- publish jobs

  createJob(input: {
    draftId: string;
    approvalId: string;
    approvedRevision: number;
    mediaHashes: string[];
    accountId?: string | null;
    scheduledUtc?: string | null;
  }): PublishJob {
    const id = newPrefixedId("pj");
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO publish_jobs (id, draft_id, approval_id, account_id, state, scheduled_utc,
           approved_revision, media_hashes_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.draftId,
        input.approvalId,
        input.accountId ?? null,
        input.scheduledUtc ?? null,
        input.approvedRevision,
        JSON.stringify(input.mediaHashes),
        timestamp,
        timestamp,
      );
    return this.getJob(id);
  }

  getJob(id: string): PublishJob {
    const row = this.db.prepare("SELECT * FROM publish_jobs WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `job not found: ${id}`);
    return {
      id: str(row, "id"),
      draftId: str(row, "draft_id"),
      approvalId: optStr(row, "approval_id"),
      accountId: optStr(row, "account_id"),
      state: str(row, "state"),
      scheduledUtc: optStr(row, "scheduled_utc"),
      approvedRevision: num(row, "approved_revision"),
      mediaHashesJson: str(row, "media_hashes_json"),
      stepsJson: str(row, "steps_json"),
      containerIdsJson: str(row, "container_ids_json"),
      mediaId: optStr(row, "media_id"),
      permalink: optStr(row, "permalink"),
      publishedAt: optStr(row, "published_at"),
      warningsJson: str(row, "warnings_json"),
      error: optStr(row, "error"),
      attempts: num(row, "attempts"),
      leaseOwner: optStr(row, "lease_owner"),
      leaseUntil: optStr(row, "lease_until"),
      createdAt: str(row, "created_at"),
      updatedAt: str(row, "updated_at"),
    };
  }

  /**
   * Acquire an exclusive lease for exactly one publishing process. Resumable
   * states are accepted so a crashed/failed run can be taken over without
   * rewriting its state (all progress lives in steps_json).
   */
  acquireJobLease(id: string, owner: string, leaseMs: number): boolean {
    const timestamp = new Date();
    const until = new Date(timestamp.getTime() + leaseMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE publish_jobs SET lease_owner = ?, lease_until = ?, updated_at = ?
         WHERE id = ? AND state IN (${RESUMABLE_STATE_SQL})
           AND (lease_until IS NULL OR lease_until < ? OR lease_owner = ?)`,
      )
      .run(owner, until, timestamp.toISOString(), id, timestamp.toISOString(), owner);
    return Number(result.changes) === 1;
  }

  /** Extend the lease only while this owner still holds it in a resumable state. */
  renewJobLease(id: string, owner: string, leaseMs: number): boolean {
    const until = new Date(Date.now() + leaseMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE publish_jobs SET lease_until = ?
         WHERE id = ? AND lease_owner = ? AND state IN (${RESUMABLE_STATE_SQL})`,
      )
      .run(until, id, owner);
    return Number(result.changes) === 1;
  }

  releaseJobLease(id: string, owner: string): void {
    this.db
      .prepare("UPDATE publish_jobs SET lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?")
      .run(now(), id, owner);
  }

  /**
   * Emergency stop for an unsent job: state becomes terminal `stopped` and any
   * lease is cleared in one transaction, so no runner can resume it. Published
   * or already failed jobs are untouched.
   */
  stopJob(id: string): PublishJob {
    return this.transaction(() => {
      const job = this.getJob(id);
      if (!["approved", "scheduled", "publishing", "status_unknown"].includes(job.state)) return job;
      const result = this.db
        .prepare(
          `UPDATE publish_jobs SET state = 'stopped', lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id = ? AND state IN ('approved', 'scheduled', 'publishing', 'status_unknown')`,
        )
        .run(now(), id);
      if (Number(result.changes) === 1) this.addEvent(job.draftId, "job.stopped", { jobId: id }, null);
      return this.getJob(id);
    });
  }

  /**
   * Stop a still-pending job (scheduler precedence). Unlike stopJob it never
   * touches an in-flight one: a job that just started publishing keeps its
   * lease and its possible post, so a target must wait for it instead.
   */
  stopPendingJob(id: string): PublishJob {
    return this.transaction(() => {
      const job = this.getJob(id);
      if (job.state !== "approved" && job.state !== "scheduled") return job;
      const result = this.db
        .prepare(
          `UPDATE publish_jobs SET state = 'stopped', lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id = ? AND state IN ('approved','scheduled')`,
        )
        .run(now(), id);
      if (Number(result.changes) === 1) this.addEvent(job.draftId, "job.stopped", { jobId: id }, null);
      return this.getJob(id);
    });
  }

  /**
   * Terminal state for a scheduled run that was detected too late. Only a
   * still-due job can become `missed` (anything else is a conflict); the lease
   * is cleared, the reason is recorded and the old approval is DETACHED in one
   * transaction. Even if the state is later edited back to `approved`, the
   * pipeline refuses the job: a fresh human approval/job is required.
   */
  markJobMissed(id: string, message: string): PublishJob {
    return this.transaction(() => {
      const job = this.getJob(id);
      if (!["approved", "scheduled"].includes(job.state)) {
        throw new AppError(ERROR_CODES.conflict, "job is not due; cannot mark missed", {
          jobId: id,
          state: job.state,
        });
      }
      const note = `${message}; approval detached; a new human approval is required`;
      const result = this.db
        .prepare(
          `UPDATE publish_jobs SET state = 'missed', error = ?, approval_id = NULL,
             lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id = ? AND state IN ('approved', 'scheduled')`,
        )
        .run(note, now(), id);
      if (Number(result.changes) === 1) {
        this.addEvent(job.draftId, "job.missed", {
          jobId: id, message: note, approvalDetached: true,
        }, null);
      }
      return this.getJob(id);
    });
  }

  updateJob(
    id: string,
    patch: Partial<{
      state: string;
      stepsJson: string;
      containerIdsJson: string;
      mediaId: string | null;
      permalink: string | null;
      publishedAt: string | null;
      warningsJson: string;
      error: string | null;
      attempts: number;
    }>,
    options: { leaseOwner?: string } = {},
  ): PublishJob {
    const columns: string[] = [];
    const values: (string | number | null)[] = [];
    const map: Record<string, string> = {
      state: "state",
      stepsJson: "steps_json",
      containerIdsJson: "container_ids_json",
      mediaId: "media_id",
      permalink: "permalink",
      publishedAt: "published_at",
      warningsJson: "warnings_json",
      error: "error",
      attempts: "attempts",
    };
    for (const [key, column] of Object.entries(map)) {
      if (key in patch) {
        columns.push(`${column} = ?`);
        const value = patch[key as keyof typeof patch];
        values.push(value === undefined ? null : (value as string | number | null));
      }
    }
    if (columns.length > 0) {
      const fence = options.leaseOwner;
      const result = this.db
        .prepare(`UPDATE publish_jobs SET ${columns.join(", ")}, updated_at = ? WHERE id = ?${fence === undefined ? "" : " AND lease_owner = ?"}`)
        .run(...values, now(), id, ...(fence === undefined ? [] : [fence]));
      if (fence !== undefined && Number(result.changes) !== 1) {
        throw new AppError(ERROR_CODES.conflict, "publish job lease was lost; state not written", { jobId: id });
      }
    }
    return this.getJob(id);
  }

  /**
   * Transactional compare-and-set of a boolean flag in `steps_json`.
   * `flagPath` uses dotted keys (objects and numeric array indices are both
   * supported). Returns true only for the caller that set the flag first;
   * the pipeline owns the meaning of each flag (e.g. publish attempts).
   */
  claimStepFlag(jobId: string, flagPath: string, owner: string): boolean {
    const segments = flagPathSegments(flagPath);
    return this.transaction(() => {
      const row = this.db.prepare("SELECT steps_json FROM publish_jobs WHERE id = ?").get(jobId);
      if (!row) throw new AppError(ERROR_CODES.notFound, `job not found: ${jobId}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(str(row, "steps_json")) as unknown;
      } catch {
        throw new AppError(ERROR_CODES.internal, "job steps are not valid JSON");
      }
      if (!isJsonObject(parsed)) throw new AppError(ERROR_CODES.internal, "job steps are not an object");
      if (readStepFlag(parsed, segments)) return false;
      writeStepFlag(parsed, segments);
      const result = this.db
        .prepare("UPDATE publish_jobs SET steps_json = ?, updated_at = ? WHERE id = ? AND lease_owner = ?")
        .run(JSON.stringify(parsed), now(), jobId, owner);
      return Number(result.changes) === 1;
    });
  }

  /**
   * Persist job publish steps only while this owner holds the lease. Lost
   * ownership is reported, never overwritten (the target path does the same
   * through updatePublishTargetProgress).
   */
  updateJobProgress(jobId: string, owner: string, stepsJson: string): boolean {
    const result = this.db
      .prepare("UPDATE publish_jobs SET steps_json = ?, updated_at = ? WHERE id = ? AND lease_owner = ?")
      .run(stepsJson, now(), jobId, owner);
    return Number(result.changes) === 1;
  }

  listDueJobs(nowUtc: string): PublishJob[] {
    const rows = this.db
      .prepare(
        "SELECT id FROM publish_jobs WHERE state IN ('approved','scheduled') AND (scheduled_utc IS NULL OR scheduled_utc <= ?) ORDER BY scheduled_utc ASC",
      )
      .all(nowUtc) as Row[];
    return rows.map((row) => this.getJob(str(row, "id")));
  }

  /** Approved/scheduled jobs in due order, for warnings and the next-due view. */
  listScheduledJobs(): PublishJob[] {
    const rows = this.db
      .prepare("SELECT id FROM publish_jobs WHERE state IN ('approved','scheduled') ORDER BY scheduled_utc ASC")
      .all() as Row[];
    return rows.map((row) => this.getJob(str(row, "id")));
  }

  listJobs(filter: { draftId?: string } = {}): PublishJob[] {
    const rows = filter.draftId
      ? (this.db.prepare("SELECT id FROM publish_jobs WHERE draft_id = ? ORDER BY created_at ASC").all(filter.draftId) as Row[])
      : (this.db.prepare("SELECT id FROM publish_jobs ORDER BY created_at ASC").all() as Row[]);
    return rows.map((row) => this.getJob(str(row, "id")));
  }

  /** Jobs created for one account; kept as records after a disconnect. */
  listJobsByAccount(accountId: string): PublishJob[] {
    const rows = this.db
      .prepare("SELECT id FROM publish_jobs WHERE account_id = ? ORDER BY created_at ASC")
      .all(accountId) as Row[];
    return rows.map((row) => this.getJob(str(row, "id")));
  }

  // ------------------------------------------------------ publish targets

  /**
   * Create one delivery target for an approved draft. The database enforces
   * one row per (draft, platform, external id, approved revision).
   */
  createPublishTarget(input: {
    draftId: string;
    platform: PublishTargetPlatform;
    accountId: string;
    targetExternalId: string;
    approvedRevision: number;
    approvalId?: string | null;
    captionOverride?: string | null;
    state?: PublishTargetState;
    dueAt?: string | null;
    mediaHashes?: string[];
    id?: string;
  }): PublishTarget {
    if (!PUBLISH_TARGET_PLATFORMS.includes(input.platform)) {
      throw new AppError(ERROR_CODES.validation, `unknown publish target platform: ${String(input.platform)}`);
    }
    const state = input.state ?? "planned";
    if (!PUBLISH_TARGET_STATES.includes(state)) {
      throw new AppError(ERROR_CODES.validation, `unknown publish target state: ${String(state)}`);
    }
    if (state !== "planned" && state !== "approved") {
      throw new AppError(
        ERROR_CODES.validation,
        `publish targets start planned or approved; ${state} is reached through setPublishTargetState`,
      );
    }
    if (input.accountId.trim() === "" || input.targetExternalId.trim() === "") {
      throw new AppError(ERROR_CODES.validation, "accountId and targetExternalId are required");
    }
    // due_at is compared as text, so only canonical UTC ISO instants order correctly.
    if (input.dueAt !== undefined && input.dueAt !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(input.dueAt)) {
      throw new AppError(ERROR_CODES.validation, `dueAt must be a canonical UTC ISO instant: ${input.dueAt}`);
    }
    if (input.approvalId !== undefined && input.approvalId !== null) {
      const approval = this.db
        .prepare("SELECT draft_id, revision, account_id, media_hashes_json FROM approvals WHERE id = ?")
        .get(input.approvalId) as Row | undefined;
      if (!approval) {
        throw new AppError(ERROR_CODES.notFound, `approval not found: ${input.approvalId}`);
      }
      if (str(approval, "draft_id") !== input.draftId || num(approval, "revision") !== input.approvedRevision) {
        throw new AppError(
          ERROR_CODES.validation,
          `approval ${input.approvalId} does not belong to draft ${input.draftId} revision ${input.approvedRevision}`,
        );
      }
      const approvalAccount = optStr(approval, "account_id");
      if (approvalAccount !== null && approvalAccount !== input.accountId) {
        throw new AppError(ERROR_CODES.validation, `approval ${input.approvalId} was signed for another account`);
      }
      const approvalHashes = JSON.parse(str(approval, "media_hashes_json")) as unknown;
      if (JSON.stringify(approvalHashes) !== JSON.stringify(input.mediaHashes ?? [])) {
        throw new AppError(ERROR_CODES.validation, `approval ${input.approvalId} covers different media`);
      }
    }
    const id = input.id ?? newPrefixedId("ptg");
    const timestamp = now();
    try {
      this.db
        .prepare(
          `INSERT INTO publish_targets (id, draft_id, approval_id, platform, account_id, target_external_id,
             caption_override, approved_revision, state, needs_reconcile, due_at, media_hashes_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.draftId,
          input.approvalId ?? null,
          input.platform,
          input.accountId,
          input.targetExternalId,
          input.captionOverride ?? null,
          input.approvedRevision,
          state,
          0, // only planned/approved are creatable, so the mirror is always 0 here
          input.dueAt ?? null,
          JSON.stringify(input.mediaHashes ?? []),
          timestamp,
          timestamp,
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("UNIQUE")) {
        throw new AppError(ERROR_CODES.conflict, `publish target already exists for this destination and revision`);
      }
      if (message.includes("FOREIGN KEY")) {
        throw new AppError(ERROR_CODES.validation, `publish target references an unknown draft or approval`);
      }
      throw error;
    }
    return this.getPublishTarget(id);
  }

  getPublishTarget(id: string): PublishTarget {
    const row = this.db.prepare("SELECT * FROM publish_targets WHERE id = ?").get(id);
    if (!row) throw new AppError(ERROR_CODES.notFound, `publish target not found: ${id}`);
    return publishTargetFrom(row as Row);
  }

  listPublishTargets(filter: {
    draftId?: string;
    platform?: PublishTargetPlatform;
    state?: PublishTargetState;
  } = {}): PublishTarget[] {
    if (filter.platform !== undefined && !PUBLISH_TARGET_PLATFORMS.includes(filter.platform)) {
      throw new AppError(ERROR_CODES.validation, `unknown publish target platform: ${String(filter.platform)}`);
    }
    if (filter.state !== undefined && !PUBLISH_TARGET_STATES.includes(filter.state)) {
      throw new AppError(ERROR_CODES.validation, `unknown publish target state: ${String(filter.state)}`);
    }
    const where: string[] = [];
    const values: string[] = [];
    if (filter.draftId !== undefined) {
      where.push("draft_id = ?");
      values.push(filter.draftId);
    }
    if (filter.platform !== undefined) {
      where.push("platform = ?");
      values.push(filter.platform);
    }
    if (filter.state !== undefined) {
      where.push("state = ?");
      values.push(filter.state);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM publish_targets ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...values) as Row[];
    return rows.map(publishTargetFrom);
  }

  /**
   * Transition a target and persist any publish artefacts in one statement.
   * Only the fields named in `patch` change; `state` is always written.
   * Leases are never written here: they go through the CAS lease methods.
   * `needs_reconcile` is derived from the state, never set independently.
   */
  setPublishTargetState(
    id: string,
    state: PublishTargetState,
    patch: {
      containerId?: string | null;
      postId?: string | null;
      permalink?: string | null;
      publishedAt?: string | null;
      lastError?: string | null;
      needsReconcile?: boolean;
      attempts?: number;
      stepsJson?: string;
    } = {},
    options: { leaseOwner?: string } = {},
  ): PublishTarget {
    if (!PUBLISH_TARGET_STATES.includes(state)) {
      throw new AppError(ERROR_CODES.validation, `unknown publish target state: ${String(state)}`);
    }
    if (patch.needsReconcile !== undefined && patch.needsReconcile !== (state === "needs_reconcile")) {
      throw new AppError(
        ERROR_CODES.validation,
        "needsReconcile is derived: it must equal (state === 'needs_reconcile')",
      );
    }
    if (patch.publishedAt !== undefined && patch.publishedAt !== null && state !== "published") {
      throw new AppError(ERROR_CODES.validation, "publishedAt is only valid in the published state");
    }
    return this.transaction(() => {
      const current = this.getPublishTarget(id);
      const timestamp = now();
      if (
        (PUBLISH_TARGET_TERMINAL_STATES as readonly string[]).includes(current.state) &&
        state !== current.state
      ) {
        throw new AppError(
          ERROR_CODES.validation,
          `publish target ${id} is terminal in state ${current.state}; refusing transition to ${state}`,
        );
      }
      // An uncertain outcome is only resolved by a human: retry or confirm.
      if (current.state === "needs_reconcile" && !["needs_reconcile", "approved", "published"].includes(state)) {
        throw new AppError(
          ERROR_CODES.validation,
          `publish target ${id} is needs_reconcile; confirm it as published or create a fresh approval (a retry keeps its guards)`,
        );
      }
      // A published row always carries its publication time.
      if (state === "published" && patch.publishedAt === undefined && current.publishedAt === null) {
        throw new AppError(ERROR_CODES.validation, "the published state requires publishedAt");
      }
      const columnFor: Partial<Record<keyof typeof patch, string>> = {
        containerId: "container_id",
        postId: "post_id",
        permalink: "permalink",
        publishedAt: "published_at",
        lastError: "last_error",
        attempts: "attempts",
        stepsJson: "steps_json",
      };
      const columns = ["state = ?"];
      const values: (string | number | null)[] = [state];
      for (const [key, column] of Object.entries(columnFor)) {
        if (!(key in patch)) continue;
        const raw = patch[key as keyof typeof patch];
        columns.push(`${column} = ?`);
        values.push((raw ?? null) as string | number | null);
      }
      columns.push("needs_reconcile = ?");
      values.push(state === "needs_reconcile" ? 1 : 0);
      // A lease only means something in a resumable state; never strand one.
      if (!(PUBLISH_TARGET_RESUMABLE_STATES as readonly string[]).includes(state)) {
        columns.push("lease_owner = NULL", "lease_until = NULL");
      }
      columns.push("updated_at = ?");
      values.push(timestamp, id);
      const fence = options.leaseOwner;
      const result = this.db
        .prepare(`UPDATE publish_targets SET ${columns.join(", ")} WHERE id = ?${fence === undefined ? "" : " AND lease_owner = ?"}`)
        .run(...values, ...(fence === undefined ? [] : [fence]));
      if (Number(result.changes) !== 1) {
        if (fence !== undefined) {
          // The fencing token no longer matches: a newer owner is in charge.
          throw new AppError(ERROR_CODES.conflict, "publish target lease was lost; state not written", { targetId: id });
        }
        throw new AppError(ERROR_CODES.notFound, `publish target not found: ${id}`);
      }
      const activeLease = current.leaseOwner !== null &&
        (current.leaseUntil === null || current.leaseUntil >= timestamp);
      if (state === "approved" && current.state === "failed" && !activeLease &&
          current.postId === null && !hasPublishedEvidence(current.stepsJson)) {
        // A retry starts fresh only when nothing was attempted or published;
        // the predicate and the shape come from the shared contract module.
        const steps = loadStepsFromJson(current.stepsJson);
        steps.publishAttempts = {};
        steps.publishedMediaIds = [];
        steps.containers = emptySteps().containers;
        this.db.prepare("UPDATE publish_targets SET steps_json = ? WHERE id = ?").run(JSON.stringify(steps), id);
      }
      return this.getPublishTarget(id);
    });
  }

  /**
   * Claim a target for publishing: CAS on a resumable state and on an absent,
   * expired or own lease. Two workers can never both acquire one target.
   */
  acquirePublishTargetLease(id: string, owner: string, leaseMs: number): boolean {
    const timestamp = new Date();
    const until = new Date(timestamp.getTime() + leaseMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE publish_targets SET lease_owner = ?, lease_until = ?, updated_at = ?
         WHERE id = ? AND state IN (${RESUMABLE_TARGET_STATE_SQL}) AND published_at IS NULL
           AND EXISTS (
             SELECT 1 FROM drafts d
             WHERE d.id = publish_targets.draft_id AND d.approved_revision = publish_targets.approved_revision
           )
           AND NOT EXISTS (
             SELECT 1 FROM publish_jobs j
             WHERE j.draft_id = publish_targets.draft_id
               AND (j.state IN ('publishing','status_unknown')
                 OR (j.lease_owner IS NOT NULL AND j.lease_until IS NOT NULL AND j.lease_until >= ?))
           )
           AND (lease_until IS NULL OR lease_until < ? OR lease_owner = ?)`,
      )
      .run(owner, until, timestamp.toISOString(), id, timestamp.toISOString(), timestamp.toISOString(), owner);
    return Number(result.changes) === 1;
  }

  /**
   * Extend the lease only while this owner still holds it, the target is
   * unpublished and the draft's approved revision has not moved on.
   */
  renewPublishTargetLease(id: string, owner: string, leaseMs: number): boolean {
    const until = new Date(Date.parse(now()) + leaseMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE publish_targets SET lease_until = ?
         WHERE id = ? AND lease_owner = ? AND state IN (${RESUMABLE_TARGET_STATE_SQL}) AND published_at IS NULL
           AND EXISTS (
             SELECT 1 FROM drafts d
             WHERE d.id = publish_targets.draft_id AND d.approved_revision = publish_targets.approved_revision
           )`,
      )
      .run(until, id, owner);
    return Number(result.changes) === 1;
  }

  /**
   * Persist publish progress only while this owner holds the lease and the
   * target is still resumable. Lost ownership is reported, never overwritten.
   */
  updatePublishTargetProgress(id: string, owner: string, stepsJson: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE publish_targets SET steps_json = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ? AND state IN (${RESUMABLE_TARGET_STATE_SQL}) AND published_at IS NULL`,
      )
      .run(stepsJson, now(), id, owner);
    return Number(result.changes) === 1;
  }

  /** Release a lease this owner holds (no-op when it already expired or moved). */
  releasePublishTargetLease(id: string, owner: string): boolean {
    const result = this.db
      .prepare("UPDATE publish_targets SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?")
      .run(id, owner);
    return Number(result.changes) === 1;
  }

  /**
   * Park a target as `failed` or `missed` only when no other owner holds an
   * active lease: a concurrent publisher's state is never overwritten, and a
   * possible post can never become blindly leasable. Only not-yet-sent rows
   * are parked: an in-flight `publishing` row or an uncertain
   * `needs_reconcile` outcome is resolved by its owner or a human, never
   * hidden behind a terminal state. Returns null when nothing was parked.
   */
  parkPublishTarget(id: string, state: "failed" | "missed", lastError: string, owner = ""): PublishTarget | null {
    return this.transaction(() => {
      const before = this.getPublishTarget(id);
      const timestamp = now();
      const result = this.db
        .prepare(
          `UPDATE publish_targets SET state = ?, needs_reconcile = 0, last_error = ?,
             lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id = ? AND state IN ('planned','approved','failed')
             AND (lease_owner IS NULL OR lease_owner = ? OR (lease_until IS NOT NULL AND lease_until < ?))`,
        )
        .run(state, lastError, timestamp, id, owner, timestamp);
      if (Number(result.changes) !== 1) return null;
      this.addEvent(before.draftId, "target.parked", { targetId: id, state, previousState: before.state }, null);
      return this.getPublishTarget(id);
    });
  }

  /**
   * Earliest approved target of a draft's current approved revision, for the
   * operator overview. A NULL due time means "due immediately", or at the
   * approval's schedule instant when the approval has one.
   */
  firstPendingPublishTarget(): PublishTarget | null {
    const row = this.db
      .prepare(
        `SELECT t.id FROM publish_targets t
         JOIN drafts d ON d.id = t.draft_id
         LEFT JOIN approvals a ON a.id = t.approval_id
         WHERE t.state = 'approved' AND t.published_at IS NULL
           AND t.approved_revision = d.approved_revision
           AND (t.due_at IS NULL OR a.schedule_utc IS NULL OR t.due_at >= a.schedule_utc)
         ORDER BY COALESCE(t.due_at, a.schedule_utc) IS NOT NULL,
           COALESCE(t.due_at, a.schedule_utc) ASC, t.rowid ASC LIMIT 1`,
      )
      .get();
    return row ? this.getPublishTarget(str(row as Row, "id")) : null;
  }

  /**
   * Claim one publish-attempt flag for a target: read, check and write happen
   * in one transaction under the lease CAS, so a crash-restart can never
   * observe a half-claimed flag.
   */
  claimPublishTargetAttempt(id: string, owner: string, flag: string): boolean {
    if (flag === "" || ["__proto__", "constructor", "prototype"].includes(flag)) {
      throw new AppError(ERROR_CODES.validation, "invalid publish attempt key");
    }
    return this.transaction(() => {
      const steps = loadStepsFromJson(this.getPublishTarget(id).stepsJson);
      const attempts = steps.publishAttempts;
      if (attempts[flag] === true) return false;
      attempts[flag] = true;
      const result = this.db
        .prepare(
          `UPDATE publish_targets SET steps_json = ?, updated_at = ?
           WHERE id = ? AND lease_owner = ? AND state IN (${RESUMABLE_TARGET_STATE_SQL}) AND published_at IS NULL`,
        )
        .run(JSON.stringify(steps), now(), id, owner);
      return Number(result.changes) === 1;
    });
  }

  /**
   * Emergency stop for one target, clearing its lease. A target that was
   * already publishing has an unknown external outcome: it becomes
   * `needs_reconcile` (never a silent cancel that hides a possible post).
   * Everything else unsent is cancelled. Terminal targets are untouched.
   */
  stopPublishTarget(id: string): PublishTarget {
    return this.transaction(() => {
      const target = this.getPublishTarget(id);
      if (!(PUBLISH_TARGET_STOPPABLE_STATES as readonly PublishTargetState[]).includes(target.state)) return target;
      const inFlight = target.state === "publishing";
      const nextState = inFlight ? "needs_reconcile" : "cancelled";
      const result = this.db
        .prepare(
          `UPDATE publish_targets SET state = ?, needs_reconcile = ?,
             last_error = CASE WHEN ? THEN 'stopped while publishing: outcome must be reconciled' ELSE last_error END,
             lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id = ? AND state NOT IN (${TERMINAL_TARGET_STATE_SQL})`,
        )
        .run(nextState, inFlight ? 1 : 0, inFlight ? 1 : 0, now(), id);
      if (Number(result.changes) === 1) this.addEvent(target.draftId, "target.stopped", { targetId: id, state: nextState }, null);
      return this.getPublishTarget(id);
    });
  }

  /**
   * Approved targets whose due time has passed, soonest first. A NULL due time
   * means "due immediately", matching the job semantics (`scheduled_utc`); an
   * approved schedule is always an additional lower bound.
   */
  listDuePublishTargets(nowUtc: string): PublishTarget[] {
    const rows = this.db
      .prepare(
        `SELECT t.id FROM publish_targets t
         JOIN drafts d ON d.id = t.draft_id
         LEFT JOIN approvals a ON a.id = t.approval_id
         WHERE t.state = 'approved' AND t.published_at IS NULL
           AND (t.due_at IS NULL OR t.due_at <= ?)
           AND (a.schedule_utc IS NULL OR a.schedule_utc <= ?)
           AND t.approved_revision = d.approved_revision
           AND (t.due_at IS NULL OR a.schedule_utc IS NULL OR t.due_at >= a.schedule_utc)
         ORDER BY COALESCE(t.due_at, a.schedule_utc) ASC, t.rowid ASC`,
      )
      .all(nowUtc, nowUtc) as Row[];
    return rows.map((row) => this.getPublishTarget(str(row, "id")));
  }

  // --------------------------------------------------- format availability

  setFormatAvailability(
    articleId: string,
    format: string,
    state: "eligible" | "omitted" | "deferred" | "rights_open" | "blocked",
    options: { untilDate?: string | null; note?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO format_availability (article_id, format, state, until_date, note) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(article_id, format) DO UPDATE SET state = excluded.state, until_date = excluded.until_date, note = excluded.note`,
      )
      .run(articleId, format, state, options.untilDate ?? null, options.note ?? null);
  }

  listFormatAvailability(articleId: string): { format: string; state: string; untilDate: string | null; note: string | null }[] {
    const rows = this.db
      .prepare("SELECT * FROM format_availability WHERE article_id = ? ORDER BY format ASC")
      .all(articleId) as Row[];
    return rows.map((row) => ({
      format: str(row, "format"),
      state: str(row, "state"),
      untilDate: optStr(row, "until_date"),
      note: optStr(row, "note"),
    }));
  }

  /** Drafts bound to one account; disconnect never deletes or reassigns them. */
  listDraftsByAccount(accountId: string): Draft[] {
    const rows = this.db
      .prepare("SELECT * FROM drafts WHERE account_id = ? ORDER BY created_at ASC")
      .all(accountId) as Row[];
    return rows.map(draftFrom);
  }

  listDraftsBySourceRef(sourceRef: string): Draft[] {
    const rows = this.db
      .prepare("SELECT * FROM drafts WHERE source_ref = ? ORDER BY updated_at DESC")
      .all(sourceRef) as Row[];
    return rows.map(draftFrom);
  }

  // ------------------------------------------------------------- sync state

  getSyncState(source: string): Row | null {
    return (this.db.prepare("SELECT * FROM source_sync_state WHERE source = ?").get(source) as Row | undefined) ?? null;
  }

  upsertSyncState(input: {
    source: string;
    accountId?: string | null;
    lastSuccessAt?: string | null;
    coveredFrom?: string | null;
    coveredTo?: string | null;
    cursorJson?: string | null;
    pageProgress?: string | null;
    status?: string;
    warnings?: string[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO source_sync_state (source, account_id, last_success_at, covered_from, covered_to, cursor_json, page_progress, status, warnings_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET
           account_id = COALESCE(excluded.account_id, source_sync_state.account_id),
           last_success_at = COALESCE(excluded.last_success_at, source_sync_state.last_success_at),
           covered_from = COALESCE(excluded.covered_from, source_sync_state.covered_from),
           covered_to = COALESCE(excluded.covered_to, source_sync_state.covered_to),
           cursor_json = COALESCE(excluded.cursor_json, source_sync_state.cursor_json),
           page_progress = COALESCE(excluded.page_progress, source_sync_state.page_progress),
           status = excluded.status,
           warnings_json = excluded.warnings_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.source,
        input.accountId ?? null,
        input.lastSuccessAt ?? null,
        input.coveredFrom ?? null,
        input.coveredTo ?? null,
        input.cursorJson ?? null,
        input.pageProgress ?? null,
        input.status ?? "idle",
        JSON.stringify(input.warnings ?? []),
        now(),
      );
  }

  // ---------------------------------------------------------------- settings

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key);
    if (!row) return fallback;
    return JSON.parse(str(row, "value_json")) as T;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
      )
      .run(key, JSON.stringify(value), now());
  }

  deleteSetting(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  // ------------------------------------------------------------------- audit

  /**
   * Append one audit event (#53). There is deliberately no update or delete:
   * the trail is append-only and never edited through the app.
   */
  appendAuditEvent(input: AuditEventInput): AuditEvent {
    const event: AuditEvent = {
      id: newPrefixedId("au"),
      at: now(),
      actorKind: input.actorKind,
      actorSubject: input.actorSubject,
      actorRole: input.actorRole ?? null,
      action: input.action,
      targetKind: input.targetKind ?? null,
      targetId: input.targetId ?? null,
      outcome: input.outcome,
      detail: input.detail ?? {},
      requestId: input.requestId ?? null,
    };
    this.db
      .prepare(
        "INSERT INTO audit_events (id, at, actor_kind, actor_subject, actor_role, action, target_kind, target_id, outcome, detail_json, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.id,
        event.at,
        event.actorKind,
        event.actorSubject,
        event.actorRole,
        event.action,
        event.targetKind,
        event.targetId,
        event.outcome,
        JSON.stringify(event.detail),
        event.requestId,
      );
    return event;
  }

  /** Newest first; the API caps the limit. */
  listAuditEvents(limit = 100): AuditEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_events ORDER BY at DESC, id DESC LIMIT ?")
      .all(Math.max(1, Math.floor(limit))) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row["id"]),
      at: String(row["at"]),
      actorKind: String(row["actor_kind"]) as AuditEvent["actorKind"],
      actorSubject: String(row["actor_subject"]),
      actorRole: row["actor_role"] === null ? null : String(row["actor_role"]),
      action: String(row["action"]),
      targetKind: row["target_kind"] === null ? null : String(row["target_kind"]),
      targetId: row["target_id"] === null ? null : String(row["target_id"]),
      outcome: String(row["outcome"]) as AuditEvent["outcome"],
      detail: JSON.parse(String(row["detail_json"])) as Record<string, unknown>,
      requestId: row["request_id"] === null ? null : String(row["request_id"]),
    }));
  }
}
