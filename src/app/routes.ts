import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { operatorOverview } from "../approval/stop-all.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { AppConfig } from "../core/config.ts";
import { publicSourceRef } from "../core/public-ref.ts";
import { localToUtc } from "../core/time.ts";
import type { Draft, Repository } from "../store/repository.ts";
import { acceptSuggestion, startDraft } from "../editor/workspace.ts";
import { hasConsent } from "../policy/consent.ts";
import { assertYellowHandleAllowed } from "../policy/gate.ts";
import { computeCoverage, type CoverageDefinition } from "../archive/coverage.ts";
import { generateIdeas, ideaArticlesFromArchive, loadIdeaDecisions } from "../archive/ideas.ts";
import { runMatching } from "../archive/matching.ts";
import { syncInstagram } from "../archive/sync.ts";
import { cachedMedia } from "../archive/media-cache.ts";
import type { GraphClient } from "../archive/meta-graph.ts";
import { loadBestTimes, unavailableBestTimes } from "./insights.ts";
import { disconnectAccount } from "../accounts/service.ts";
import type { TokenStore } from "../accounts/token-store.ts";
import {
  confirmDraftProposal,
  createDraftProposal,
  listDraftProposals,
  rejectDraftProposal,
  type ProposalStatus,
} from "../proposals/proposals.ts";
import { resolveAgentToken, type AgentCapability, type AgentTokenStore } from "../agent/tokens.ts";
import { OAUTH_DISABLED_MESSAGE, type AccountOAuthFlow } from "./oauth-flow.ts";
import { type SessionStore } from "./sessions.ts";
import type { RequestAccess } from "./access.ts";
import { roleAtLeast, type Role } from "./roles.ts";
import { receiveUpload } from "../ingest/upload.ts";
import type { EligibilityPlugin } from "../policy/contract.ts";

/**
 * Local API with two separate clients:
 * - the human UI: session cookie (or header token) from this server start,
 *   same-origin required for mutations, full draft/comment control and a
 *   read-only operator overview. Approval, export, private preview and
 *   stop-all are CLI-only: the session token is not an approval credential.
 * - the agent: a bearer capability token, only the routes that explicitly
 *   list a capability. The agent can never approve, publish, edit the draft
 *   itself, add people or accept its own suggestions.
 *
 * The control server is loopback-only and never routed through the tunnel.
 */

export interface AgentToken {
  capabilities: string[];
}

export interface ApiContext {
  repo: Repository;
  config: AppConfig;
  /** Per-user server-side sessions (#51). */
  sessions: SessionStore;
  /** Effective host/scheme/identity for this request. */
  access: RequestAccess;
  /** Capability tokens handed out by the operator (see docs/architecture.md). */
  agentTokens?: Map<string, AgentToken>;
  /** Persistent agent tokens (#66); resolved after the environment map. */
  agentTokenStore?: AgentTokenStore;
  /** Meta Graph access for archive sync (only when credentials exist). */
  graph?: GraphClient;
  igUserId?: string;
  accountId?: string;
  /** Secure token storage for the account connect/disconnect routes (#36). */
  tokenStore?: TokenStore;
  /** Background OAuth flow for the UI login (#36); absent = disabled. */
  accountOAuth?: AccountOAuthFlow;
  /** Upload policy (#52); absent = the upload route answers "not configured". */
  upload?: { plugin: EligibilityPlugin; maxBytes?: number };
}

export type ActorKind = "human" | "agent";

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  api: ApiContext;
  actor: ActorKind;
  /**
   * Non-secret agent identity: the stored token's row id (`agt_…`) or the
   * environment token's SHA-256 hash; null for the human session.
   */
  agentId: string | null;
  /** Capabilities granted to the agent token (summary for the audit trail). */
  agentCapabilities: string[] | null;
}

type Handler = (ctx: RequestContext) => Promise<void> | void;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  /** Capabilities an agent token needs; absent = human-only. */
  agent?: AgentCapability[];
  /** Minimum human role (#53); reads default to viewer, mutations to operator. */
  minRole?: Role;
}

const MAX_BODY = 1_000_000;

/** Avatar lookups are cheap but not free: cache the resolved URL per account. */
const AVATAR_TTL_MS = 60 * 60 * 1000;
const avatarCache = new Map<string, { url: string | null; at: number }>();

const FORMATS = new Set(["feed", "carousel", "story", "reel"]);
const TARGET_KINDS = new Set(["post", "image", "field"]);
const PERSON_ROLES = new Set(["mention", "image_tag", "collaborator"]);
const LINK_KINDS = new Set(["article_post", "photo_media"]);
const LINK_STATUS = new Set(["proposed", "confirmed", "rejected", "recheck"]);
const LINK_EVIDENCE = new Set(["own_publish", "manual", "text", "visual"]);
const COVERAGE_DEFINITIONS = new Set(["own_feed", "any_presence", "including_collaborations"]);

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function errorBody(error: AppError): { status: number; body: unknown } {
  const status =
    error.code === ERROR_CODES.unauthorized ? 401
    : error.code === ERROR_CODES.notFound ? 404
    : error.code === ERROR_CODES.conflict ? 409
    : error.code === ERROR_CODES.policy || error.code === ERROR_CODES.blocked ? 403
    : error.code === ERROR_CODES.validation || error.code === ERROR_CODES.usage ? 400
    : error.code === ERROR_CODES.unavailable ? 503
    : 500;
  return { status, body: { error: { code: error.code, message: error.message, details: error.details } } };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY) throw new AppError(ERROR_CODES.validation, "request body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new AppError(ERROR_CODES.validation, "invalid JSON body");
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rest.join("="));
    } catch {
      // A malformed cookie is just no cookie; never crash on client input.
    }
  }
  return cookies;
}

/**
 * Authenticate the request and return which client it is. An agent token is
 * never silently downgraded to the human session: a token on a human-only
 * route is rejected, and a route capability must be granted.
 */
function authenticate(ctx: RequestContext, route: Route): ActorKind {
  const authorization = ctx.req.headers["authorization"];
  // A Bearer header always wins and suppresses ?access (no fallback). The
  // query credential is the random capability URL issued by `agent connect`;
  // it goes through the exact same capability resolution as a bearer token.
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : (authorization === undefined ? ctx.url.searchParams.get("access") ?? "" : "");
  if (bearer) {
    const entry = resolveAgentToken(ctx.api.agentTokens, ctx.api.agentTokenStore, bearer);
    if (entry === null) throw new AppError(ERROR_CODES.unauthorized, "unknown agent token");
    // Attribution is a non-secret id: the row id for stored tokens, the hash
    // for environment tokens. The token value itself is never stored. It is
    // set before the capability checks so a denial is attributed correctly.
    ctx.agentId = entry.id;
    ctx.agentCapabilities = [...entry.capabilities];
    if (!route.agent) throw new AppError(ERROR_CODES.policy, "agent may not perform this action");
    if (!route.agent.some((capability) => entry.capabilities.includes(capability))) {
      throw new AppError(ERROR_CODES.policy, "agent token lacks the required capability");
    }
    return "agent";
  }

  const cookies = parseCookies(ctx.req.headers.cookie);
  const headerToken = ctx.req.headers["x-session-token"];
  const cookieToken = cookies["igplan_session"] ?? "";
  const token = typeof headerToken === "string" ? headerToken : cookieToken;
  const session = ctx.api.sessions.get(token, { touch: false });
  if (session === null) {
    throw new AppError(ERROR_CODES.unauthorized, "missing local session");
  }
  // A request through the proxy must assert the identity the session was bound
  // to. Without an identity header a stolen cookie is not accepted, and the
  // idle timer only moves after that check (a wrong-identity probe is no
  // activity and never keeps the victim's session alive).
  if (ctx.api.access.trustedProxy
    && (ctx.api.access.identity === null || session.identity !== ctx.api.access.identity)) {
    throw new AppError(ERROR_CODES.unauthorized, "session belongs to another identity");
  }
  ctx.api.sessions.touch(token);
  const method = ctx.req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    const origin = ctx.req.headers.origin;
    const expected = ctx.api.access.origin;
    if (origin !== undefined && origin !== expected) {
      throw new AppError(ERROR_CODES.policy, "cross-origin request rejected");
    }
    // The session cookie alone is not enough for a mutation. A caller that
    // authenticates with the explicit x-session-token header is not a browser
    // and cannot be driven cross-site (custom header, no cookie), so it keeps
    // working without a CSRF token; cookie-authenticated requests must prove
    // they can read the per-session token.
    if (typeof headerToken !== "string") {
      const csrf = ctx.req.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !safeEqual(csrf, session.csrf)) {
        throw new AppError(ERROR_CODES.policy, "missing or invalid CSRF token");
      }
    }
  }
  // Role check last: identity and CSRF are validated, and the role comes from
  // the current request's groups (#53), never from the session. Reads default
  // to viewer, mutations fail closed to operator; editor routes opt in.
  const minimum = route.minRole ?? (method === "GET" || method === "HEAD" ? "viewer" : "operator");
  if (!roleAtLeast(ctx.api.access.role, minimum)) {
    throw new AppError(
      ERROR_CODES.policy,
      `role ${ctx.api.access.role ?? "none"} may not perform this action (needs ${minimum})`,
    );
  }
  return "human";
}

function draftProjection(repo: Repository, id: string): Record<string, unknown> {
  const draft = repo.getDraft(id);
  const images = repo.listDraftImages(id).map((image) => ({
    assetId: image.assetId,
    position: image.position,
    altText: image.altText,
    role: image.role,
  }));
  const policyAssets = repo.draftPolicyAssets(id);
  const byClass = (classification: string): string[] =>
    policyAssets.filter((asset) => asset.classification === classification).map((asset) => asset.assetId);
  const yellow = byClass("yellow");
  const red = byClass("red");
  const unknown = byClass("unknown");
  const warnings: string[] = [];
  if (yellow.length > 0) {
    warnings.push("yellow: post-weit schützenswert – keine Namen, Handles, Tags, Co-Autoren, Orte oder Links; manuelle Sichtprüfung nötig");
  }
  if (red.length > 0) warnings.push("red: blockiert – darf nicht veröffentlicht werden");
  if (unknown.length > 0) warnings.push("unknown: privat klären, bevor ein Entwurf entsteht");
  return {
    id: draft.id,
    revision: draft.revision,
    format: draft.format,
    status: draft.status,
    accountId: draft.accountId,
    sourceKind: draft.sourceKind,
    // Free-form references may be absolute paths: never hand those to a client.
    sourceRef: publicSourceRef(draft.sourceRef),
    caption: draft.caption,
    scheduleLocal: draft.scheduleLocal,
    scheduleUtc: draft.scheduleUtc,
    timezone: draft.timezone,
    policyState: draft.policyState,
    approvedRevision: draft.approvedRevision,
    updatedAt: draft.updatedAt,
    images,
    people: repo.listPersonTags(id),
    policy: {
      yellowAssetIds: yellow,
      redAssetIds: red,
      unknownAssetIds: unknown,
      canAddPeople: yellow.length === 0,
      warnings,
    },
  };
}

function requireDraft(repo: Repository, id: string): void {
  if (!repo.findDraft(id)) throw new AppError(ERROR_CODES.notFound, "draft not found");
}

function findDerivative(config: AppConfig, assetId: string): string | null {
  if (!/^as_[0-9a-f-]+$/i.test(assetId)) return null;
  const dir = join(config.mediaDir, assetId);
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((entry) => entry.endsWith(".jpg"));
  if (!file) return null;
  const path = join(dir, file);
  // Never follow a symlink out of the private media directory.
  const real = realpathSync(path);
  return real.startsWith(realpathSync(config.mediaDir) + sep) ? real : null;
}

function draftHasYellow(repo: Repository, draftId: string): boolean {
  return repo.draftPolicyAssets(draftId).some((asset) => asset.classification === "yellow");
}

const routes: Route[] = [
  // ------------------------------------------------------------------ drafts
  {
    // Human-only: a draft is a real action, never an agent capability. The
    // body is small on purpose; the trusted asset register decides policy.
    method: "POST",
    pattern: /^\/api\/v1\/drafts$/,
    minRole: "editor",
    handler: async ({ req, res, api }) => {
      const body = await readJson(req);
      const format = body["format"];
      if (typeof format !== "string" || !FORMATS.has(format)) {
        throw new AppError(ERROR_CODES.validation, `unknown format: ${String(format)}`);
      }
      const assetIds = body["assetIds"];
      if (!Array.isArray(assetIds) || assetIds.length === 0 ||
          !assetIds.every((id): id is string => typeof id === "string" && id.trim() !== "")) {
        throw new AppError(ERROR_CODES.validation, "assetIds must be a non-empty list of asset IDs");
      }
      if (new Set(assetIds).size !== assetIds.length) {
        throw new AppError(ERROR_CODES.validation, "assetIds must not contain duplicates");
      }
      if (body["caption"] !== undefined && typeof body["caption"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "caption must be a string");
      }
      const caption = typeof body["caption"] === "string" ? body["caption"] : "";

      const rawAccount = body["accountId"];
      let accountId: string | null = null;
      if (rawAccount !== undefined && rawAccount !== null && rawAccount !== "") {
        if (typeof rawAccount !== "string") throw new AppError(ERROR_CODES.validation, "accountId must be a string");
        accountId = rawAccount;
        api.repo.getAccount(accountId); // unknown account -> 404, never a silent default
      }
      const sourceRef = typeof body["sourceRef"] === "string" && body["sourceRef"] !== "" ? body["sourceRef"] : null;
      if (sourceRef !== null && !api.repo.hasArticle(sourceRef)) {
        throw new AppError(ERROR_CODES.notFound, "series not found");
      }

      // Classification comes from the trusted checker. Red/unknown may never
      // start a draft; yellow may, but its post-wide handle rule applies here.
      const assets = assetIds.map((id) => api.repo.getAsset(id));
      const blocked = assets.filter((asset) => asset.classification === "red" || asset.classification === "unknown");
      if (blocked.length > 0) {
        throw new AppError(ERROR_CODES.policy, "red or unknown assets cannot start a draft", {
          assetIds: blocked.map((asset) => asset.id),
        });
      }
      assertYellowHandleAllowed(assets.some((asset) => asset.classification === "yellow"), [
        { value: caption, field: "caption" },
      ]);

      const draft = startDraft(api.repo, {
        format: format as Draft["format"],
        assetIds,
        sourceKind: sourceRef === null ? "manual" : "article",
        ...(sourceRef === null ? {} : { sourceRef }),
        caption,
        ...(accountId === null ? {} : { accountId }),
        revision: 0,
      });
      sendJson(res, 201, draftProjection(api.repo, draft.id), { etag: `"${draft.revision}"` });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/drafts$/,
    agent: ["draft:read"],
    handler: ({ res, api }) => {
      const drafts = api.repo.listDrafts().map((draft) => ({
        id: draft.id, format: draft.format, status: draft.status, caption: draft.caption,
        revision: draft.revision, updatedAt: draft.updatedAt,
      }));
      sendJson(res, 200, { drafts });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/drafts\/([^/]+)$/,
    agent: ["draft:read"],
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      requireDraft(api.repo, id);
      const draft = draftProjection(api.repo, id);
      sendJson(res, 200, draft, { etag: `"${String(draft["revision"])}"` });
    },
  },
  {
    // Human-only: the agent never edits the draft itself.
    method: "PATCH",
    pattern: /^\/api\/v1\/drafts\/([^/]+)$/,
    minRole: "editor",
    handler: async ({ req, res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      const draft = api.repo.getDraft(id);
      const body = await readJson(req);
      const ifMatch = req.headers["if-match"];
      const expected = typeof ifMatch === "string" ? Number(ifMatch.replaceAll('"', "")) : Number.NaN;
      if (!Number.isFinite(expected)) throw new AppError(ERROR_CODES.validation, "If-Match header required");

      const patch: Record<string, string> = {};
      if (body["caption"] !== undefined) {
        if (typeof body["caption"] !== "string") throw new AppError(ERROR_CODES.validation, "caption must be a string");
        assertYellowHandleAllowed(draftHasYellow(api.repo, id), [{ value: body["caption"], field: "caption" }]);
        patch["caption"] = body["caption"];
      }
      if (body["format"] !== undefined) {
        if (typeof body["format"] !== "string" || !FORMATS.has(body["format"])) {
          throw new AppError(ERROR_CODES.validation, `unknown format: ${String(body["format"])}`);
        }
        patch["format"] = body["format"];
      }
      if (body["scheduleLocal"] !== undefined) {
        if (typeof body["scheduleLocal"] !== "string") throw new AppError(ERROR_CODES.validation, "scheduleLocal must be a string");
        if (body["scheduleLocal"] === "") {
          patch["scheduleLocal"] = "";
          patch["scheduleUtc"] = "";
        } else {
          let converted;
          try {
            converted = localToUtc(body["scheduleLocal"], draft.timezone);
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
          patch["scheduleLocal"] = body["scheduleLocal"];
          patch["scheduleUtc"] = converted.utc?.toISOString() ?? "";
        }
      }
      const updated = api.repo.updateDraft(id, expected, patch as Parameters<Repository["updateDraft"]>[2]);
      sendJson(res, 200, draftProjection(api.repo, updated.id), { etag: `"${updated.revision}"` });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/changes$/,
    agent: ["draft:read"],
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      requireDraft(api.repo, id);
      const after = Number(url.searchParams.get("after") ?? "0");
      sendJson(res, 200, api.repo.listChanges(id, Number.isFinite(after) ? after : 0));
    },
  },

  // ---------------------------------------------------------------- comments
  {
    method: "GET",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/comments$/,
    agent: ["draft:read"],
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      requireDraft(api.repo, id);
      sendJson(res, 200, { comments: api.repo.listComments(id) });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/comments$/,
    minRole: "editor",
    agent: ["comment:write"],
    handler: async ({ req, res, api, url, actor }) => {
      const id = url.pathname.split("/")[4] as string;
      const draft = api.repo.getDraft(id);
      const body = await readJson(req);
      if (typeof body["body"] !== "string" || body["body"].trim() === "") {
        throw new AppError(ERROR_CODES.validation, "comment body required");
      }
      const targetKind = body["targetKind"] ?? "post";
      if (typeof targetKind !== "string" || !TARGET_KINDS.has(targetKind)) {
        throw new AppError(ERROR_CODES.validation, `unknown target kind: ${String(targetKind)}`);
      }
      const assetId = typeof body["assetId"] === "string" ? body["assetId"] : null;
      if (targetKind === "image") {
        if (!assetId) throw new AppError(ERROR_CODES.validation, "image comments need assetId");
        if (!api.repo.listDraftImages(id).some((image) => image.assetId === assetId)) {
          throw new AppError(ERROR_CODES.notFound, "image is not part of this draft");
        }
      }
      const replyTo = typeof body["replyTo"] === "string" ? body["replyTo"] : null;
      if (replyTo && !api.repo.listComments(id).some((comment) => comment.id === replyTo)) {
        throw new AppError(ERROR_CODES.notFound, "reply target not found");
      }
      const comment = api.repo.addComment({
        draftId: id,
        targetKind: targetKind as "post" | "image" | "field",
        body: body["body"],
        author: actor,
        origin: actor === "agent" ? "api" : "ui",
        sourceRevision: draft.revision,
        assetId,
        field: typeof body["field"] === "string" ? body["field"] : null,
        replyTo,
        idempotencyKey: typeof body["idempotencyKey"] === "string" ? body["idempotencyKey"] : null,
      });
      sendJson(res, 201, comment);
    },
  },

  // ------------------------------------------------------------- suggestions
  {
    method: "GET",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/suggestions$/,
    agent: ["draft:read"],
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      requireDraft(api.repo, id);
      const rows = api.repo.db
        .prepare("SELECT id, base_revision, changes_json, status, comment_id, created_at FROM suggestions WHERE draft_id = ? ORDER BY created_at ASC")
        .all(id) as Record<string, unknown>[];
      sendJson(res, 200, {
        suggestions: rows.map((row) => ({
          id: String(row["id"]), baseRevision: Number(row["base_revision"]),
          changes: JSON.parse(String(row["changes_json"])),
          status: String(row["status"]), commentId: row["comment_id"] ?? null,
        })),
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/suggestions$/,
    minRole: "editor",
    agent: ["suggest:write"],
    handler: async ({ req, res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      const draft = api.repo.getDraft(id);
      const body = await readJson(req);
      if (typeof body["baseRevision"] !== "number") {
        throw new AppError(ERROR_CODES.validation, "baseRevision required");
      }
      const changes = body["changes"];
      if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
        throw new AppError(ERROR_CODES.validation, "changes must be a JSON object");
      }
      const commentId = typeof body["commentId"] === "string" ? body["commentId"] : null;
      if (commentId && !api.repo.listComments(id).some((comment) => comment.id === commentId)) {
        throw new AppError(ERROR_CODES.notFound, "comment not found in this draft");
      }
      if (body["baseRevision"] !== draft.revision) {
        throw new AppError(ERROR_CODES.conflict, "suggestion base revision is stale", {
          baseRevision: body["baseRevision"],
          currentRevision: draft.revision,
        });
      }
      const suggestionId = api.repo.addSuggestion({
        draftId: id,
        baseRevision: body["baseRevision"],
        changes: changes as Record<string, unknown>,
        commentId,
      });
      sendJson(res, 201, api.repo.getSuggestion(suggestionId));
    },
  },
  {
    // Human-only: an agent never decides on its own suggestion.
    method: "POST",
    pattern: /^\/api\/v1\/suggestions\/([^/]+)\/(accept|discard)$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const [, , , , suggestionId, action] = url.pathname.split("/");
      if (action === "accept") {
        const result = acceptSuggestion(api.repo, suggestionId as string);
        sendJson(res, 200, { draft: draftProjection(api.repo, result.draft.id), applied: result.applied });
      } else {
        api.repo.decideSuggestion(suggestionId as string, "discarded");
        sendJson(res, 200, { ok: true });
      }
    },
  },

  // ------------------------------------------------------------------ images
  {
    method: "POST",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/reorder$/,
    minRole: "editor",
    handler: async ({ req, res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      const body = await readJson(req);
      const order = body["orderedAssetIds"];
      if (!Array.isArray(order) || !order.every((entry): entry is string => typeof entry === "string")) {
        throw new AppError(ERROR_CODES.validation, "orderedAssetIds required");
      }
      sendJson(res, 200, { images: api.repo.reorderDraftImages(id, order) });
    },
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/images\/([^/]+)$/,
    minRole: "editor",
    handler: async ({ req, res, api, url }) => {
      const parts = url.pathname.split("/");
      const draftId = parts[4] as string;
      const assetId = parts[6] as string;
      const body = await readJson(req);
      const fields: { altText?: string; cropJson?: string } = {};
      if (body["altText"] !== undefined) {
        if (typeof body["altText"] !== "string") throw new AppError(ERROR_CODES.validation, "altText must be a string");
        assertYellowHandleAllowed(draftHasYellow(api.repo, draftId), [{ value: body["altText"], field: "alt text" }]);
        fields.altText = body["altText"];
      }
      if (body["cropJson"] !== undefined) {
        if (typeof body["cropJson"] !== "string") throw new AppError(ERROR_CODES.validation, "cropJson must be a string");
        let crop: unknown;
        try {
          crop = JSON.parse(body["cropJson"]);
        } catch {
          throw new AppError(ERROR_CODES.validation, "cropJson must be valid JSON");
        }
        if (crop === null || typeof crop !== "object" || Array.isArray(crop)) {
          throw new AppError(ERROR_CODES.validation, "cropJson must be a JSON object");
        }
        fields.cropJson = body["cropJson"];
      }
      sendJson(res, 200, api.repo.setDraftImageFields(draftId, assetId, fields));
    },
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/images\/([^/]+)$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const parts = url.pathname.split("/");
      api.repo.removeDraftImage(parts[4] as string, parts[6] as string);
      sendJson(res, 200, { ok: true });
    },
  },

  // ------------------------------------------------------------------ people
  {
    method: "POST",
    pattern: /^\/api\/v1\/drafts\/([^/]+)\/people$/,
    minRole: "editor",
    handler: async ({ req, res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      api.repo.getDraft(id);
      const body = await readJson(req);
      if (typeof body["handle"] !== "string" || typeof body["role"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "handle and role required");
      }
      if (!PERSON_ROLES.has(body["role"])) {
        throw new AppError(ERROR_CODES.validation, `unknown person role: ${body["role"]}`);
      }
      if (draftHasYellow(api.repo, id)) {
        throw new AppError(ERROR_CODES.policy, "yellow post must not tag, mention or co-author a person");
      }
      const tagId = api.repo.addPersonTag({
        draftId: id,
        handle: body["handle"],
        role: body["role"] as "mention" | "image_tag" | "collaborator",
        assetId: typeof body["assetId"] === "string" ? body["assetId"] : null,
        x: typeof body["x"] === "number" ? body["x"] : null,
        y: typeof body["y"] === "number" ? body["y"] : null,
        confirmed: body["confirmed"] === true,
      });
      sendJson(res, 201, { id: tagId });
    },
  },
  {
    // Only the human may confirm a public username.
    method: "PATCH",
    pattern: /^\/api\/v1\/people\/([^/]+)\/confirm$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      api.repo.confirmPersonTag(id);
      sendJson(res, 200, api.repo.getPersonTag(id));
    },
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/people\/([^/]+)$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      api.repo.removePersonTag(id);
      sendJson(res, 200, { ok: true });
    },
  },

  // ------------------------------------------------------------ asset upload
  {
    // An agent with `asset:upload` may add an image to the archive, but never
    // approve or publish it. The ingest pipeline still decides red/yellow/green
    // and the response carries only opaque ids and generic policy codes.
    method: "POST",
    pattern: /^\/api\/v1\/assets\/upload$/,
    minRole: "editor",
    agent: ["asset:upload"],
    handler: async ({ req, res, url, api }) => {
      if (!api.upload) {
        throw new AppError(ERROR_CODES.unavailable, "upload is not configured");
      }
      const outcome = await receiveUpload(req, url.searchParams.get("name"), {
        repo: api.repo,
        config: api.config,
        plugin: api.upload.plugin,
        ...(api.upload.maxBytes === undefined ? {} : { maxBytes: api.upload.maxBytes }),
      });
      // A reused asset (idempotent retry) is not a new resource: 200, not 201.
      sendJson(res, outcome.reused === true ? 200 : 201, outcome);
    },
  },

  // ----------------------------------------------------------------- preview
  {
    method: "GET",
    pattern: /^\/api\/v1\/media\/([^/]+)\/preview$/,
    handler: ({ res, api, url }) => {
      const assetId = url.pathname.split("/")[4] as string;
      const asset = api.repo.getAsset(assetId);
      if (asset.classification !== "green" && asset.classification !== "yellow") {
        throw new AppError(ERROR_CODES.policy, "asset is not allowed for preview");
      }
      const file = findDerivative(api.config, assetId);
      if (!file) throw new AppError(ERROR_CODES.notFound, "preview not found");
      const bytes = readFileSync(file);
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": bytes.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(bytes);
    },
  },

  // ----------------------------------------------------------------- archive
  {
    method: "GET",
    pattern: /^\/api\/v1\/archive\/coverage$/,
    agent: ["archive:read"],
    handler: ({ res, api, url }) => {
      const raw = url.searchParams.get("definition") ?? "own_feed";
      if (!COVERAGE_DEFINITIONS.has(raw)) {
        throw new AppError(ERROR_CODES.validation, `unknown coverage definition: ${raw}`);
      }
      const rows = computeCoverage(api.repo, { definition: raw as CoverageDefinition });
      sendJson(res, 200, {
        rows,
        summary: {
          articles: rows.length,
          covered: rows.filter((row) => row.covered).length,
          unclear: rows.filter((row) => row.dataQuality !== "ok").length,
        },
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/archive\/ideas$/,
    agent: ["archive:read"],
    handler: ({ res, api, url }) => {
      const requested = Number(url.searchParams.get("max") ?? "3");
      const max = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 50) : 3;
      const ideas = generateIdeas(ideaArticlesFromArchive(api.repo), {
        today: new Date(),
        maxIdeas: max,
        decisions: loadIdeaDecisions(api.repo),
      });
      sendJson(res, 200, { ideas });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/archive\/links$/,
    agent: ["archive:read"],
    handler: ({ res, api }) => {
      sendJson(res, 200, { links: api.repo.listLinks() });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/archive\/links$/,
    minRole: "editor",
    agent: ["archive:propose"],
    handler: async ({ req, res, api, actor }) => {
      const body = await readJson(req);
      const kind = body["kind"];
      if (typeof kind !== "string" || !LINK_KINDS.has(kind)) {
        throw new AppError(ERROR_CODES.validation, "kind must be article_post or photo_media");
      }
      if (typeof body["mediaId"] !== "string" || !api.repo.getMedia(body["mediaId"])) {
        throw new AppError(ERROR_CODES.notFound, "media not found");
      }
      const articleId = typeof body["articleId"] === "string" ? body["articleId"] : null;
      const assetId = typeof body["assetId"] === "string" ? body["assetId"] : null;
      if (kind === "article_post" && !articleId) throw new AppError(ERROR_CODES.validation, "articleId required");
      if (kind === "photo_media" && !assetId) throw new AppError(ERROR_CODES.validation, "assetId required");

      const requestedStatus = typeof body["status"] === "string" ? body["status"] : "proposed";
      if (!LINK_STATUS.has(requestedStatus)) throw new AppError(ERROR_CODES.validation, "unknown link status");
      const requestedEvidence = typeof body["evidence"] === "string" ? body["evidence"] : "text";
      if (!LINK_EVIDENCE.has(requestedEvidence)) throw new AppError(ERROR_CODES.validation, "unknown evidence kind");
      const evidenceLevel = typeof body["evidenceLevel"] === "number" ? body["evidenceLevel"] : 4;
      if (![1, 2, 3, 4].includes(evidenceLevel)) throw new AppError(ERROR_CODES.validation, "evidenceLevel must be 1-4");

      if (actor === "agent") {
        // Agents propose only: never a confirmed link, never manual/own-publish evidence.
        if (requestedStatus !== "proposed" && requestedStatus !== "recheck") {
          throw new AppError(ERROR_CODES.policy, "agent may only propose links");
        }
        if (requestedEvidence === "manual" || requestedEvidence === "own_publish") {
          throw new AppError(ERROR_CODES.policy, "agent may not claim manual or own-publish evidence");
        }
      }

      const { link, conflicted } = api.repo.upsertLink({
        kind: kind as "article_post" | "photo_media",
        articleId,
        assetId,
        mediaId: body["mediaId"],
        status: requestedStatus as "proposed" | "confirmed" | "rejected" | "recheck",
        evidence: requestedEvidence as "own_publish" | "manual" | "text" | "visual",
        evidenceLevel,
        manual: actor === "human" && (requestedStatus === "confirmed" || requestedStatus === "rejected"),
        provenanceNote: typeof body["provenanceNote"] === "string" ? body["provenanceNote"] : null,
      });
      sendJson(res, conflicted ? 409 : 200, { link, conflicted });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/archive\/matching$/,
    minRole: "editor",
    agent: ["archive:propose"],
    handler: ({ res, api }) => {
      sendJson(res, 200, runMatching(api.repo));
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/archive\/sync$/,
    agent: ["archive:sync"],
    handler: async ({ req, res, api }) => {
      // A sync is the first external transfer of private archive data. Check
      // consent BEFORE any graph use; an agent cannot grant it by itself.
      if (!hasConsent(api.repo, "first_external_transfer")) {
        throw new AppError(ERROR_CODES.policy,
          "operator consent required for first_external_transfer (igplan consent grant first_external_transfer)");
      }
      if (!api.graph || !api.igUserId) {
        throw new AppError(ERROR_CODES.unavailable, "no Meta Graph credentials configured for this account (issue #9)");
      }
      const body = await readJson(req);
      if (body["mode"] !== undefined && body["mode"] !== "full" && body["mode"] !== "incremental") {
        throw new AppError(ERROR_CODES.validation, "mode must be full or incremental");
      }
      const summary = await syncInstagram({
        repo: api.repo,
        graph: api.graph,
        accountId: api.accountId ?? "default",
        igUserId: api.igUserId,
        mode: body["mode"] === "full" ? "full" : "incremental",
      });
      sendJson(res, 200, summary);
    },
  },
  {
    // On-demand thumbnail of one already published archive media item. The
    // bytes are fetched from Instagram's CDN once and cached under the private
    // data directory (#102); the browser only ever sees this local route.
    method: "GET",
    pattern: /^\/api\/v1\/archive\/media\/([^/]+)\/thumbnail$/,
    handler: async ({ res, api, url }) => {
      const mediaId = url.pathname.split("/")[5] as string;
      if (!api.repo.getMedia(mediaId)) throw new AppError(ERROR_CODES.notFound, "media not found");
      if (!api.graph) throw new AppError(ERROR_CODES.unavailable, "no Meta Graph credentials configured");
      const cached = await cachedMedia({ config: api.config, graph: api.graph }, mediaId);
      if (cached === null) throw new AppError(ERROR_CODES.notFound, "thumbnail not available");
      let bytes: Buffer;
      try {
        bytes = readFileSync(cached.path);
      } catch {
        // The cache file may have been evicted between resolve and read.
        throw new AppError(ERROR_CODES.notFound, "thumbnail not available");
      }
      res.writeHead(200, {
        "content-type": cached.contentType,
        "content-length": bytes.length,
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
      });
      res.end(bytes);
    },
  },
  {
    // Best posting hours from online_followers (#102, phase C). Read-only and
    // honest: without a Graph connection or the permission the answer is
    // available:false with a reason code, never invented times.
    method: "GET",
    pattern: /^\/api\/v1\/insights\/best-times$/,
    handler: async ({ res, api }) => {
      if (!api.graph || !api.igUserId) {
        sendJson(res, 200, unavailableBestTimes("not_configured"));
        return;
      }
      sendJson(res, 200, await loadBestTimes({ graph: api.graph, igUserId: api.igUserId }));
    },
  },

  // ------------------------------------------------------- draft proposals
  // Agent-prepared base content (#55). A proposal is not a draft: the agent
  // may create one with `draft:propose`, but only the human confirms it into a
  // draft. Approval, scheduling of a publish job and publishing stay CLI-only.
  {
    method: "POST",
    pattern: /^\/api\/v1\/draft-proposals$/,
    minRole: "editor",
    agent: ["draft:propose"],
    handler: async ({ req, res, api, agentId }) => {
      const body = await readJson(req);
      if (typeof body["format"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "format is required");
      }
      const assetIds = body["assetIds"];
      if (!Array.isArray(assetIds) || !assetIds.every((id): id is string => typeof id === "string")) {
        throw new AppError(ERROR_CODES.validation, "assetIds must be a list of asset IDs");
      }
      if (body["caption"] !== undefined && typeof body["caption"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "caption must be a string");
      }
      if (body["accountId"] !== undefined && body["accountId"] !== null && typeof body["accountId"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "accountId must be a string");
      }
      if (body["sourceRef"] !== undefined && body["sourceRef"] !== null && typeof body["sourceRef"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "sourceRef must be a string");
      }
      if (body["scheduleLocal"] !== undefined && body["scheduleLocal"] !== null && typeof body["scheduleLocal"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "scheduleLocal must be a string");
      }
      if (body["idempotencyKey"] !== undefined && body["idempotencyKey"] !== null && typeof body["idempotencyKey"] !== "string") {
        throw new AppError(ERROR_CODES.validation, "idempotencyKey must be a string");
      }
      if (!agentId) throw new AppError(ERROR_CODES.policy, "only an agent token can create a draft proposal");
      const proposal = createDraftProposal(api.repo, {
        agentId,
        format: body["format"],
        assetIds,
        ...(typeof body["caption"] === "string" ? { caption: body["caption"] } : {}),
        ...(typeof body["accountId"] === "string" && body["accountId"] !== "" ? { accountId: body["accountId"] } : {}),
        ...(typeof body["sourceRef"] === "string" && body["sourceRef"] !== "" ? { sourceRef: body["sourceRef"] } : {}),
        ...(typeof body["scheduleLocal"] === "string" ? { scheduleLocal: body["scheduleLocal"] } : {}),
        ...(typeof body["idempotencyKey"] === "string" ? { idempotencyKey: body["idempotencyKey"] } : {}),
      });
      sendJson(res, 201, proposal);
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/draft-proposals$/,
    agent: ["draft:read"],
    handler: ({ res, api, url }) => {
      const raw = url.searchParams.get("status");
      if (raw !== null && !["open", "confirming", "confirmed", "rejected"].includes(raw)) {
        throw new AppError(ERROR_CODES.validation, `unknown proposal status: ${raw}`);
      }
      sendJson(res, 200, { proposals: listDraftProposals(api.repo, (raw ?? undefined) as ProposalStatus | undefined) });
    },
  },
  {
    // Human-only: a proposal becomes a real draft only on a human confirmation
    // (editor or above); the agent may propose but never confirm.
    method: "POST",
    pattern: /^\/api\/v1\/draft-proposals\/([^/]+)\/confirm$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      const draft = confirmDraftProposal(api.repo, id);
      sendJson(res, 201, draftProjection(api.repo, draft.id), { etag: `"${draft.revision}"` });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/draft-proposals\/([^/]+)\/reject$/,
    minRole: "editor",
    handler: ({ res, api, url }) => {
      const id = url.pathname.split("/")[4] as string;
      sendJson(res, 200, rejectDraftProposal(api.repo, id));
    },
  },

  // ---------------------------------------------------------------- operator
  // Read-only and restricted. Approve, export, private preview and stop-all
  // are deliberately NOT HTTP routes: the loopback UI session token is not an
  // approval credential, so those actions live only in the private CLI.
  {
    method: "GET",
    pattern: /^\/api\/v1\/operator$/,
    handler: ({ res, api }) => {
      sendJson(res, 200, operatorOverview(api.repo));
    },
  },
  {
    // Audit trail (#53): readable by every role, append-only, no delete route.
    method: "GET",
    pattern: /^\/api\/v1\/audit$/,
    handler: ({ res, api, url }) => {
      const raw = url.searchParams.get("limit");
      const limit = raw === null ? 100 : Number(raw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new AppError(ERROR_CODES.validation, "limit must be an integer between 1 and 500");
      }
      sendJson(res, 200, { events: api.repo.listAuditEvents(limit) });
    },
  },
  // ----------------------------------------------------------------- accounts
  // OAuth from the web UI (#36): human-only (no agent capability), POSTs keep
  // the origin check. The app secret and the token never leave the process;
  // the browser gets the authorize URL and the non-secret AccountView.
  {
    method: "POST",
    pattern: /^\/api\/v1\/accounts\/oauth\/start$/,
    handler: async ({ res, api }) => {
      if (!api.accountOAuth) throw new AppError(ERROR_CODES.unavailable, OAUTH_DISABLED_MESSAGE);
      sendJson(res, 200, await api.accountOAuth.start());
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/accounts\/oauth\/status$/,
    handler: ({ res, api }) => {
      sendJson(res, 200, api.accountOAuth?.status() ?? { state: "idle", configured: false, message: OAUTH_DISABLED_MESSAGE });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/accounts\/oauth\/cancel$/,
    handler: ({ res, api }) => {
      sendJson(res, 200, api.accountOAuth?.cancel() ?? { state: "idle", configured: false, message: OAUTH_DISABLED_MESSAGE });
    },
  },
  {
    // Irreversible for this tool's stored token: the typed username is the
    // confirmation, and drafts/jobs keep their account id afterwards.
    method: "POST",
    pattern: /^\/api\/v1\/accounts\/([^/]+)\/disconnect$/,
    handler: async ({ req, res, api, url }) => {
      if (!api.tokenStore) throw new AppError(ERROR_CODES.unavailable, "token storage is not available in this server");
      let id = "";
      try {
        id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
      } catch {
        throw new AppError(ERROR_CODES.notFound, "account not found");
      }
      const account = api.repo.getAccount(id);
      const body = await readJson(req);
      const confirm = typeof body["confirm"] === "string"
        ? body["confirm"].trim().replace(/^@/u, "")
        : "";
      if (confirm === "" || confirm.toLowerCase() !== account.username.replace(/^@/u, "").toLowerCase()) {
        throw new AppError(ERROR_CODES.validation, "confirmation does not match the account username");
      }
      const result = await disconnectAccount(api.repo, api.tokenStore, account.id);
      api.accountOAuth?.reset();
      sendJson(res, 200, result);
    },
  },
  {
    // Profile picture for the account chip. The token stays in the Graph
    // client on the server; the browser only ever receives the public CDN URL.
    method: "GET",
    pattern: /^\/api\/v1\/accounts\/[^/]+\/avatar$/,
    handler: async ({ res, url, api }) => {
      let id = "";
      try {
        id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
      } catch {
        throw new AppError(ERROR_CODES.notFound, "account not found");
      }
      // Resolve the requested account; an unknown id is a 404, not the
      // picture of whichever account happens to be active.
      const account = api.repo.getAccount(id);
      const externalId = account.externalAccountId;
      if (!api.graph || !externalId) {
        sendJson(res, 200, { avatarUrl: null });
        return;
      }
      const key = account.id + ":" + externalId;
      const cached = avatarCache.get(key);
      if (cached && Date.now() - cached.at < AVATAR_TTL_MS) {
        sendJson(res, 200, { avatarUrl: cached.url });
        return;
      }
      let avatarUrl: string | null = null;
      try {
        // A node read answers a flat object, not the { data: [...] } envelope.
        const node = await api.graph.getNode("/" + encodeURIComponent(externalId), {
          fields: "profile_picture_url,picture,username",
        });
        // Instagram exposes profile_picture_url; a Page exposes picture,
        // sometimes nested as { data: { url } }.
        const picture = node["picture"];
        const raw = node["profile_picture_url"] ??
          (typeof picture === "string" ? picture : (picture as { data?: { url?: unknown } } | undefined)?.data?.url);
        // Only a plain https URL reaches the page; never a token or a data blob.
        if (typeof raw === "string" && /^https:\/\//i.test(raw)) avatarUrl = raw;
      } catch {
        // A token/graph failure degrades to initials; it must not surface an error.
        avatarUrl = null;
      }
      // Cache only successes: a transient failure should be retried, not
      // pinned for an hour.
      if (avatarUrl !== null) avatarCache.set(key, { url: avatarUrl, at: Date.now() });
      sendJson(res, 200, { avatarUrl });
    },
  },
];

/**
 * Every capability the Agent API currently accepts. Exported for the drift
 * test against `AGENT_CAPABILITIES` (src/agent/tokens.ts): a new capability
 * must be wired into at least one route, and a route cannot invent one.
 */
export function agentRouteCapabilities(): AgentCapability[] {
  return [...new Set(routes.flatMap((route) => route.agent ?? []))];
}

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse, url: URL, api: ApiContext): Promise<boolean> {
  const method = req.method ?? "GET";
  for (const route of routes) {
    if (!route.pattern.test(url.pathname) || route.method !== method) continue;
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    const ctx: RequestContext = { req, res, url, api, actor: "human", agentId: null, agentCapabilities: null };
    try {
      ctx.actor = authenticate(ctx, route);
      await route.handler(ctx);
      auditRequest(api, ctx, method, url, "allowed", requestId);
    } catch (error) {
      if (error instanceof AppError) {
        const denied = error.code === ERROR_CODES.policy || error.code === ERROR_CODES.unauthorized;
        auditRequest(api, ctx, method, url, denied ? "denied" : "failed", requestId, error);
        const { status, body } = errorBody(error);
        if (!res.headersSent) sendJson(res, status, body);
      } else if (!res.headersSent) {
        auditRequest(api, ctx, method, url, "failed", requestId);
        sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
      } else {
        res.destroy();
      }
    }
    return true;
  }
  return false;
}

/**
 * One audit row per mutating request (#53), allowed or refused. Reads are not
 * audited; the per-draft `changes` history covers them. The row is written
 * after the handler (not inside its transaction), and a failure to write it
 * never changes the response the client already got.
 */
function auditRequest(
  api: ApiContext,
  ctx: RequestContext,
  method: string,
  url: URL,
  outcome: "allowed" | "denied" | "failed",
  requestId: string,
  error?: AppError,
): void {
  if (method === "GET" || method === "HEAD") return;
  const authorization = ctx.req.headers["authorization"];
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    && authorization.slice("Bearer ".length).trim() !== "";
  const access = url.searchParams.get("access");
  const hasAccess = access !== null && access !== "";
  const agentAttempt = bearer || hasAccess;
  const agentId = ctx.agentId;
  const isAgent = agentId !== null;
  // Never claim a human identity for a request that carried an agent credential
  // (Bearer header or ?access capability URL), and never call a proxied
  // anonymous request the local operator.
  const actorSubject = isAgent
    ? `agent:${agentId.slice(0, 12)}`
    : agentAttempt ? "agent:unknown"
    : api.access.trustedProxy && api.access.identity === null ? "anonymous"
    : (api.access.identity ?? "local");
  const actorRole = isAgent
    ? (ctx.agentCapabilities?.join("+") || "agent")
    : agentAttempt ? "unknown" : (api.access.role ?? "none");
  const { targetKind, targetId } = auditTarget(url.pathname);
  try {
    api.repo.appendAuditEvent({
      actorKind: isAgent || agentAttempt ? "agent" : "human",
      actorSubject,
      actorRole,
      action: `${method} ${url.pathname}`,
      targetKind,
      targetId,
      outcome,
      ...(error === undefined ? {} : { detail: { code: error.code } }),
      requestId,
    });
  } catch (auditError) {
    console.error("audit write failed:", auditError);
  }
}

/** `/api/v1/drafts/dr_…/images/as_…` -> kind "drafts", id the first record id. */
function auditTarget(pathname: string): { targetKind: string | null; targetId: string | null } {
  const segments = pathname.split("/").filter(Boolean).slice(2);
  const targetKind = segments[0] ?? null;
  const targetId = segments.find((segment) => /^[a-z]{2,6}_[0-9a-f-]{8,}$/iu.test(segment)) ?? null;
  return { targetKind, targetId };
}
