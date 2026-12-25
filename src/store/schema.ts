/**
 * SQLite schema, versioned by migrations. The database is private host data:
 * it is never copied to the agent, and agent-facing projections must not
 * contain absolute private paths or original filenames.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * Skip the SQL (but still record the version) when the column already
   * exists. Used for column migrations that are also part of the fresh V1
   * CREATE TABLE, so a new database does not try to add the column twice.
   */
  skipIfColumn?: { table: string; name: string };
}

const V1 = `
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'instagram',
  login_method TEXT NOT NULL,
  external_account_id TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  token_ref TEXT,
  token_expires_at TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE source_volumes (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  volume_identity TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('internal','external','other')),
  created_at TEXT NOT NULL
);

CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  source_volume_id TEXT REFERENCES source_volumes(id),
  relative_path TEXT,
  original_name TEXT,
  content_hash TEXT,
  width INTEGER,
  height INTEGER,
  orientation INTEGER,
  mime TEXT,
  classification TEXT NOT NULL DEFAULT 'unknown'
    CHECK (classification IN ('red','yellow','green','unknown')),
  classification_reason TEXT,
  classification_version TEXT,
  classification_at TEXT,
  provenance TEXT NOT NULL DEFAULT 'export'
    CHECK (provenance IN ('export','website','instagram','extra','manual')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE asset_versions (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  classification TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, version)
);

CREATE TABLE articles (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'website',
  slugs_json TEXT NOT NULL DEFAULT '[]',
  path TEXT,
  canonical_url TEXT,
  title TEXT NOT NULL,
  event_date TEXT,
  published_at TEXT,
  source_updated_at TEXT,
  publication_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (publication_state IN ('draft','finished','published','unknown')),
  publication_evidence TEXT,
  category TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  cover_asset_id TEXT REFERENCES assets(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE article_galleries (
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  asset_ids_json TEXT NOT NULL,
  PRIMARY KEY (article_id, position)
);

CREATE TABLE instagram_media (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  media_type TEXT NOT NULL,
  product_type TEXT,
  caption TEXT,
  timestamp_utc TEXT NOT NULL,
  permalink TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('own','collaboration','export','manual')),
  parent_id TEXT REFERENCES instagram_media(id),
  child_position INTEGER,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE links (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('article_post','photo_media')),
  article_id TEXT REFERENCES articles(id),
  asset_id TEXT REFERENCES assets(id),
  media_id TEXT REFERENCES instagram_media(id),
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','confirmed','rejected','recheck')),
  evidence TEXT NOT NULL CHECK (evidence IN ('own_publish','manual','text','visual')),
  evidence_level INTEGER NOT NULL DEFAULT 4,
  provenance_note TEXT,
  manual INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (kind = 'article_post' AND article_id IS NOT NULL AND media_id IS NOT NULL) OR
    (kind = 'photo_media' AND asset_id IS NOT NULL AND media_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX links_article_post_uq ON links(article_id, media_id) WHERE kind = 'article_post';
CREATE UNIQUE INDEX links_photo_media_uq ON links(asset_id, media_id) WHERE kind = 'photo_media';

CREATE TABLE format_availability (
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('eligible','omitted','deferred','rights_open','blocked')),
  until_date TEXT,
  note TEXT,
  PRIMARY KEY (article_id, format)
);

CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL CHECK (format IN ('feed','carousel','story','reel')),
  account_id TEXT REFERENCES accounts(id),
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  caption TEXT NOT NULL DEFAULT '',
  schedule_local TEXT,
  schedule_utc TEXT,
  timezone TEXT NOT NULL DEFAULT 'Europe/Vienna',
  approved_revision INTEGER,
  approved_at TEXT,
  approval_record_id TEXT,
  policy_state TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE draft_images (
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id),
  position INTEGER NOT NULL,
  alt_text TEXT NOT NULL DEFAULT '',
  crop_json TEXT NOT NULL DEFAULT '{}',
  role TEXT NOT NULL DEFAULT 'main' CHECK (role IN ('main','alternative')),
  PRIMARY KEY (draft_id, asset_id)
);
CREATE UNIQUE INDEX draft_images_position_uq ON draft_images(draft_id, position) WHERE role = 'main';

CREATE TABLE person_tags (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  asset_id TEXT REFERENCES assets(id),
  handle TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('mention','image_tag','collaborator')),
  x REAL,
  y REAL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (role <> 'image_tag' OR (asset_id IS NOT NULL AND x IS NOT NULL AND y IS NOT NULL))
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('post','image','field')),
  asset_id TEXT,
  field TEXT,
  body TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('human','agent')),
  origin TEXT NOT NULL CHECK (origin IN ('ui','api','import')),
  source_revision INTEGER NOT NULL,
  reply_to TEXT REFERENCES comments(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','resolved','rejected')),
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE suggestions (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id),
  base_revision INTEGER NOT NULL,
  changes_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','discarded','stale')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE change_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  revision INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id),
  revision INTEGER NOT NULL,
  account_id TEXT,
  media_hashes_json TEXT NOT NULL,
  payload_json TEXT,
  schedule_utc TEXT,
  policy_state TEXT NOT NULL,
  signature TEXT NOT NULL,
  signer TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE publish_jobs (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id),
  approval_id TEXT REFERENCES approvals(id),
  account_id TEXT,
  state TEXT NOT NULL DEFAULT 'approved',
  scheduled_utc TEXT,
  approved_revision INTEGER NOT NULL,
  media_hashes_json TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '{}',
  container_ids_json TEXT NOT NULL DEFAULT '[]',
  media_id TEXT,
  permalink TEXT,
  published_at TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE source_sync_state (
  source TEXT PRIMARY KEY,
  account_id TEXT,
  last_success_at TEXT,
  covered_from TEXT,
  covered_to TEXT,
  cursor_json TEXT,
  page_progress TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  warnings_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const V2 = "ALTER TABLE approvals ADD COLUMN payload_json TEXT";

/**
 * Legal/editorial permissions are independent of the colour classification and
 * kept as an append-only history: no unique constraint, no destructive ALTER.
 * Only the latest CONFIRMED decision per scope is effective; proposed rows from
 * external scripts never become effective without a human decision.
 */
const V3 = `
CREATE TABLE rights_decisions (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('asset','article')),
  scope_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected')),
  rights TEXT NOT NULL DEFAULT 'unknown' CHECK (rights IN ('unknown','cleared','restricted','denied')),
  accreditation TEXT,
  embargo_until TEXT,
  external_processing TEXT NOT NULL DEFAULT 'unknown' CHECK (external_processing IN ('unknown','allowed','denied')),
  instagram_allowed INTEGER NOT NULL DEFAULT 0,
  ai_allowed INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL CHECK (source IN ('human','import')),
  note TEXT,
  decided_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX rights_scope_idx ON rights_decisions(scope_kind, scope_id, status);
`;

/**
 * Publish-target vocabularies. V4's CHECK text is built from them, so the SQL
 * constraints and the repository types cannot drift apart.
 *
 * NOTE: a migration's SQL is applied exactly once and then frozen in
 * sqlite_master. Adding a platform or state later requires a NEW migration
 * (table rebuild); editing these arrays alone would only change fresh
 * databases. V4 was extended (extra CHECKs, dropped draft index) while this
 * series was still unpushed and unreleased: no database outside local
 * development ever applied the earlier text, and local DBs from this series
 * must be recreated.
 */
export const PUBLISH_TARGET_PLATFORMS = ["instagram", "facebook_page"] as const;
export const PUBLISH_TARGET_STATES = [
  "planned",
  "approved",
  "publishing",
  "published",
  "failed",
  "needs_reconcile",
  "missed",
  "cancelled",
] as const;

const sqlInList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(",");

/**
 * One row per delivery destination of an approved draft. A draft owns its
 * media and base caption; targets carry platform, account, revision, schedule
 * and their own publish lifecycle (including persisted Graph IDs and leases).
 */
const V4 = `
CREATE TABLE publish_targets (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id),
  approval_id TEXT REFERENCES approvals(id),
  platform TEXT NOT NULL CHECK (platform IN (${sqlInList(PUBLISH_TARGET_PLATFORMS)})),
  account_id TEXT NOT NULL,  -- internal accounts.id; soft reference like publish_jobs.account_id (no FK, so history survives account removal)
  target_external_id TEXT NOT NULL,  -- IG user id or Facebook Page id
  caption_override TEXT,  -- NULL means: use the draft caption
  approved_revision INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN (${sqlInList(PUBLISH_TARGET_STATES)})),
  due_at TEXT,
  media_hashes_json TEXT NOT NULL DEFAULT '[]',
  container_id TEXT,
  post_id TEXT,
  permalink TEXT,
  published_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  needs_reconcile INTEGER NOT NULL DEFAULT 0 CHECK (needs_reconcile IN (0,1)),
  lease_owner TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (draft_id, platform, target_external_id, approved_revision),
  -- one fact, two mirrors: the flag is derived from the state
  CHECK ((state = 'needs_reconcile') = (needs_reconcile = 1)),
  -- the publication marker and the published state imply each other
  CHECK (published_at IS NULL OR state = 'published'),
  CHECK (state <> 'published' OR published_at IS NOT NULL)
);
CREATE INDEX publish_targets_state_due_idx ON publish_targets(state, due_at);
`;

/**
 * Target publish progress (the PublishSteps JSON). A column, not a new table:
 * it belongs to exactly one target row and is written under its lease.
 */
const V5 = "ALTER TABLE publish_targets ADD COLUMN steps_json TEXT NOT NULL DEFAULT '{}'";

/**
 * Agent-prepared draft proposals (#55). A proposal is deliberately NOT a
 * draft: it has no revision, no approval and no publish job can reference it.
 * Only a human confirmation creates a draft from it. `agent_id` is the
 * non-secret token identity - the stored token's row id (`agt_…`) or the
 * environment token's SHA-256 hash - never the token itself.
 */
const V6 = `
CREATE TABLE draft_proposals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('feed','carousel','story','reel')),
  account_id TEXT REFERENCES accounts(id),
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  caption TEXT NOT NULL DEFAULT '',
  schedule_local TEXT,
  schedule_utc TEXT,
  timezone TEXT NOT NULL DEFAULT 'Europe/Vienna',
  asset_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','confirming','confirmed','rejected')),
  idempotency_key TEXT,
  draft_id TEXT REFERENCES drafts(id),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, idempotency_key)
);
CREATE INDEX draft_proposals_status_idx ON draft_proposals(status, created_at);
CREATE INDEX draft_proposals_agent_idx ON draft_proposals(agent_id, created_at);
`;

/**
 * Website source snapshots (#56). One row per external post, keyed by the
 * canonical URL (or the feed guid when no URL exists), so a re-fetch updates
 * instead of duplicating. `proposal_id` remembers the one proposal this post
 * ever produced; `content_hash` detects edits.
 */
const V7 = `
CREATE TABLE source_snapshots (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  canonical_url TEXT,
  title TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  media_urls_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new','unchanged','changed')),
  proposal_id TEXT REFERENCES draft_proposals(id),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source, external_id)
);
CREATE INDEX source_snapshots_state_idx ON source_snapshots(source, state);
`;

const V8 = `
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human','agent','system')),
  actor_subject TEXT NOT NULL,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_kind TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed','denied','failed')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  request_id TEXT
);
CREATE INDEX audit_events_at_idx ON audit_events(at);
CREATE INDEX audit_events_actor_idx ON audit_events(actor_subject, at);
`;

/**
 * The policy version of each recorded asset decision. Without it a recovered
 * classification could restore the colour but not the version it was decided
 * under, and the next revalidation could not tell stale from current.
 */
const V9 = "ALTER TABLE asset_versions ADD COLUMN classification_version TEXT";

/**
 * Persistent agent/MCP tokens (#66, #120). Only the SHA-256 hash is stored:
 * the plaintext token is shown once at creation/rotation and never persisted.
 * `kind` separates legacy bearer tokens (`bearer`, default) from capability
 * URLs (`url`, whose secret is derived from the row id via a local HMAC key;
 * see src/agent/url-links.ts). `revoked_at` is a hard, immediate switch (no
 * restart); `expires_at` is an optional hard deadline. The row id is the
 * non-secret identity used in listings and audit entries.
 */
const V10 = `
CREATE TABLE agent_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  kind TEXT NOT NULL DEFAULT 'bearer'
);
CREATE INDEX agent_tokens_created_idx ON agent_tokens(created_at);
`;

/**
 * Upload idempotency (#109): a retried upload resolves an already registered
 * asset by its content hash instead of ingesting the same bytes twice. Not
 * unique - identical bytes may legitimately be registered from different
 * sources; the upload path reuses the first accepted match.
 */
const V11 = "CREATE INDEX assets_content_hash_idx ON assets(content_hash)";

/**
 * Capability URLs (#120): distinguish URL-link rows from legacy bearer tokens.
 * `skipIfColumn` lets fresh V10 databases (which already include the column)
 * and existing V10 databases (which need the ALTER) converge on the same shape.
 */
const V12 = "ALTER TABLE agent_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'bearer'";

/**
 * Human UI sessions (#124): survive a server restart/deploy so an open browser
 * does not lose its identity-bound session and CSRF token mid-edit. Only the
 * SHA-256 of the opaque session token is stored; the CSRF secret must be
 * reproducible for the already-loaded page.
 */
const V13 = `
CREATE TABLE ui_sessions (
  token_hash TEXT PRIMARY KEY,
  csrf TEXT NOT NULL,
  identity TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX ui_sessions_last_seen_at_idx ON ui_sessions(last_seen_at);
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "initial", sql: V1 },
  {
    version: 2,
    name: "approval_payload_json",
    sql: V2,
    skipIfColumn: { table: "approvals", name: "payload_json" },
  },
  { version: 3, name: "rights_decisions", sql: V3 },
  { version: 4, name: "publish_targets", sql: V4 },
  {
    version: 5,
    name: "publish_target_steps",
    sql: V5,
    skipIfColumn: { table: "publish_targets", name: "steps_json" },
  },
  { version: 6, name: "draft_proposals", sql: V6 },
  { version: 7, name: "source_snapshots", sql: V7 },
  { version: 8, name: "audit_events", sql: V8 },
  {
    version: 9,
    name: "asset_version_classification_version",
    sql: V9,
    skipIfColumn: { table: "asset_versions", name: "classification_version" },
  },
  { version: 10, name: "agent_tokens", sql: V10 },
  { version: 11, name: "assets_content_hash_index", sql: V11 },
  {
    version: 12,
    name: "agent_tokens_kind",
    sql: V12,
    skipIfColumn: { table: "agent_tokens", name: "kind" },
  },
  { version: 13, name: "ui_sessions", sql: V13 },
];
