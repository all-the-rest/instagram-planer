# Architecture and delivery plan

**Status:** In Arbeit — the local app is implemented and released; open are real-Meta verification and the remaining design decisions.

This document is the shared map for the work packages tracked as GitHub Issues.
It records the architecture, data flow, invariants and planned stages; the
detailed acceptance criteria live in the issues.

## 1. Scope and boundaries

The tool is a **local-first Instagram planner**. It helps an operator (a
photographer or similar creator) decide what to post, prepare a draft with
optional AI assistance, review it, approve it and publish it through the
official Instagram API on a local schedule. It is single-tenant: one archive,
one account and one SQLite database on the operator's Mac. With the opt-in
proxy mode it is multi-user, with per-request roles (viewer/editor/operator).

**Generic core, explicit extensions.** The public repository contains:

- the core data model, local app/CLI, local API and OpenCode skill integration;
- the asset eligibility contract and publish gate (red/yellow/green/unknown);
- the read-only content-source adapter contract;
- the minimal temporary image server + OpenTunnel transport;
- the Meta publishing workflow and local scheduler.

It does **not** contain one organisation's private blog layout, private paths,
personal media, blocklists or filesystem filtering scripts. Those are plugins,
adapters or separate local components. The core must work without any specific
website repository. A reference protection plugin and fixture adapters live
here for contract tests; personal filtering mounts/scripts can stay outside.

**Not in the first release:** Reels (audio unclear), Insights dashboards,
multi-tenant hosting, a public hosted frontend, a second chat, face
recognition, automatic publishing without human approval, full Instagram story
archive, or a custom Instagram login for third-party clients.

## 2. Components

| Component | Responsibility | Trust zone |
| --- | --- | --- |
| Core library | Data types, validation, revision/conflict rules, policy evaluation, state machines. | Shared code |
| SQLite store | Drafts, assets metadata, people, feedback, archive links, publish jobs and targets, provenance; migrations, backup/restore/delete. | Private host data; agent never gets a DB copy |
| Eligibility plugin | Evaluates filename/metadata/classification rules and returns red / yellow / green / unknown with reason and version. Personal filter mounts/checkers live outside the core. | Trusted host layer |
| Content-source adapter | Reads completed articles/galleries/descriptions read-only; reports publication evidence, slugs, aliases. | Private importer; returns sanitized fields + opaque IDs only |
| Website source (#56) | Fetches a public RSS/Atom feed with timeout/size/robots limits, stores one snapshot per post (canonical URL or guid) and feeds human-confirmed draft proposals from locally available media. | Read-only public source; no credentials |
| Asset ingest | Neutral IDs, content hashes, provenance, sanitized derivatives, private original-name view, revalidation. | Private host layer |
| Local app server + HTML/UI | Loopback UI for archive, drafts, phone preview, comments, approval hand-off, setup/status. | Local only, never tunnelled |
| Local Agent API + skill | Versioned HTTP API and CLI for OpenCode; field-level suggestions, comments, reads, and draft proposals (base content only, human-confirmed). | Restricted agent capability |
| Publishing gate + approval verifier | Enforces policy decisions and checks that approval matches the exact revision, hashes, account, schedule; records the human approval. | Private host layer |
| Publishing transport | Per-run isolated image server (job or target), OpenTunnel route, Meta container/publish calls, reconciliation. | Private host layer; image listener is public-facing but content-limited |
| Scheduler | Runs due approved jobs and publish targets locally (`launchd` on macOS, systemd user timer or cron on Linux) with timezone/missed-run handling and one delivery authority per draft. | Private host layer |

## 3. End-to-end flow

1. **Configure (private).** The operator adds allowed sources/adapters, connects
   an Instagram account through the official OAuth flow and runs the account
   capability check. Only the operator can expand sources or grant data
   permissions. OAuth tokens stay in the private host layer (macOS Keychain;
   on other hosts the encrypted file store with `IGPLAN_TOKEN_KEY_FILE`) and
   are never exposed to the agent or frontend.
2. **Read and classify assets (private).** The content-source adapter or
   folder/file source supplies assets. Filename rules are checked before any
   metadata read or decoding; then embedded metadata and classification rules
   are checked locally. Each asset becomes a neutral ID with a content hash, provenance and
   classification. Only sanitized, allowlisted derivatives enter the working
   area. The private host-side view is the only place showing original names.
3. **Sync archive (read-only).** Website articles and Instagram media
   (including carousel children, accepted collaborations, currently available
   stories, local publish history and optional recognized exports) are imported
   with independent coverage/provenance. Follow-up syncs are idempotent,
   checkpointed and never erase confirmed manual links on an empty response.
4. **Match and show coverage.** Article↔post and photo↔media links are modeled
   separately with evidence level, status and provenance. The archive view
   shows feed coverage, gaps, usage per photo and data-quality warnings.
   Seasonal ideas apply exclusion, anniversary/season logic, deduplication and
   cooldown, and explain "why now / what existed / what is new".
5. **Draft.** The operator or the OpenCode skill starts from an article,
   article + extra local images, folder or file list. Selection can use small
   2×2 contact sheets and the configured OpenCode/opencode-go models, with
   cached results per content hash and manual fallback. The draft stores stable
   image IDs, order, caption, alt texts, people, alternatives and revision.
6. **Preview and iterate.** The local UI shows a phone-like feed/carousel/story
   preview built from neutral shapes (never an Instagram asset copy), editable
   fields and internal notes. Direct edits are human changes; notes are work
   orders. OpenCode reads comments via the local API and posts targeted
   suggestions against a known revision; the human accepts or discards them.
   Concurrent edits are protected by revisions/ETags; conflicts are shown, not
   silently overwritten.
7. **Pre-export revalidation.** Before AI hand-off, export and approval, the
   ingest/policy layer rechecks provenance, file identity/current version and
   policy decisions. A newly red/unknown asset removes its derivatives, revokes
   pending media URLs and stops the affected post for rework.
8. **Approve (private).** The operator approves the exact state (account, media
   hashes, order, texts, people, format, schedule) in a private confirmation
   outside agent control. Any content/schedule change invalidates the approval.
   The approval is stored as a verifiable record with a stable job ID.
9. **Schedule and publish.** A single local scheduler (for example `launchd`
   with `Europe/Vienna` plus UTC) waits locally; no tunnel is open while
   waiting. Shortly before the due time the job or publish target validates
   token/approval/policy, starts the isolated image process and OpenTunnel
   route, checks public reachability with a harmless test resource, creates
   Meta containers from the approved JPEGs, polls status, publishes once,
   saves media ID/permalink/time, reconciles warnings/uncertain outcomes and
   tears everything down. While the job path still exists, the scheduler
   enforces one delivery authority per draft (a live target stops the job; a
   job that is in flight or recorded live media blocks the target).
10. **Feed back into archive.** Successful publication updates the local
    archive with the media ID, links known article/photos, and shows warnings.
    A timeout/ambiguous publish result becomes "status unknown" and blocks
    automatic retry until reconciled with Meta. Export-only artifacts can be
    linked manually later but never count as verified published.

## 4. Key domain rules

- **Agent-prepared draft proposals (#55):** with `draft:propose` an agent may
  store a proposal (format, existing asset IDs, caption, target account,
  optional time suggestion, idempotency key, attribution as the non-secret
  token identity - the stored token's row id (`agt_…`) or the environment
  token's hash, never the token itself).
  A proposal is not a draft: it has no revision and no approval, and no publish
  job can reference it. Only a human `POST /api/v1/draft-proposals/:id/confirm`
  creates a draft; policy (red/unknown/yellow handle rule) is checked when the
  proposal is written and again at confirmation. Open proposals and the
  per-minute rate are bounded per token.
- **Order is never identity.** An image keeps its ID, alt text, comments and
  tags when moved. Replacing a motif does not automatically move person tags.
- **Article/post/photo are separate levels.** A 17-photo article with a
  5-photo carousel has one post, five confirmed photo uses and twelve candidate
  photos — not twelve missing posts.
- **Cover image appears once.** It may also appear in the gallery; selection
  must not duplicate it.
- **Provenance and statuses survive syncs.** Proposed / confirmed / rejected /
  recheck plus source evidence (own publish, manual, text, visual) are stored
  per link. Material changes raise a conflict; manual decisions are preserved.
- **Honest reporting.** "No match in checked range" is not "never posted";
  missing video links or incomplete child lists are data gaps; unavailable
  Insights metrics are unknown, not zero; preview overlays are approximations.
- **Format availability is editorial.** Deliberately omitted, deferred until a
  date, or rights-open never count as a prompt to post.

## 5. Policy and publish gate

The eligibility contract returns a classification and reason per asset
version. Recommended states:

- `green` / unmarked with the classification hold off: normal candidate, subject
  to separate rights/AI permission checks.
- `yellow`: visible for drafting only under stricter handling. The whole post
  is treated as sensitive: no person names, handles, person tags, co-authors,
  identifying locations, revealing links or hashtags in public fields. The
  agent may only receive a cleaned preview/neutral info if the operator
  explicitly allows AI processing for that image; otherwise the image slot can
  stay private/empty for the agent.
- `red`: blocked before metadata read/decoding/hashing/thumbnailing/KI when
  detected by filename, or blocked after trusted metadata check; never shown in
  regular lists or sent anywhere. Red always wins over any other marker.
- `unknown` / damaged / missing provenance / unmarked under hold: held privately
  for clarification; neither agent nor regular preview receives image or name.

Yellow publication requires **explicit manual confirmation** that no depicted
person is named, after checking visible captions/watermarks/faces/reflections
etc. A rule-based check or advisory decision model may scan caption, alt text,
tags, story text, subtitles, filenames and public metadata as a second opinion,
but it never replaces the manual confirmation. On conflict the publish gate
stops the job; it does not silently rewrite names.

Enforcement is structural: direct CLI, API, archive and extra-image imports all
pass the checker; only trusted IDs with valid provenance/version are accepted;
an agent-supplied `allowed=true` or approval boolean is ignored.

## 6. Data model (planned)

SQLite entities:

- **Account:** local account record, login method, external account ID/username,
  token reference (Keychain item or `file:<sha256>` token file), scopes,
  capability matrix, status.
- **Source / asset:** stable asset ID, opaque public ID, private source volume/
  path reference, classification version/reason, content hash, dimensions,
  orientation, provenance; derivatives stored separately.
- **Article:** stable local ID, slugs, path, canonical URL, title, event and
  publish dates (with evidence), update date, category, tags, publication state,
  cover image, ordered galleries, aliases.
- **Instagram media:** media ID (string), account, type/format (or open format),
  caption, UTC timestamp, permalink, origin, parent ID, child order, last
  successful observation.
- **Link:** article↔post and photo↔media/carousel child, status, evidence level,
  provenance, local notes, last checked; manual decision flags.
- **Content availability:** per article/format editorial state (eligible,
  deliberately omitted, deferred-until, rights-open, blocked).
- **Draft:** stable ID, revision, format, account ID, source reference, ordered
  image IDs, alternatives, caption, optional schedule, status.
- **Draft image:** stable ID, asset reference/version/hash, crop/fit, alt text,
  person tags with relative x/y, tag state.
- **Person:** confirmed public handle, role (mention / image tag with image ID
  and position / collaborator); max 3 collaborators for supported formats.
- **Feedback:** comment ID, target, optional image ID/position, text, author,
  timestamp, source revision, reply, edit/status, idempotency key.
- **Publish target:** one delivery destination of an approved draft (platform,
  external target ID, account, optional caption override, approved revision,
  per-target state, persisted container steps and post ID, lease); the
  delivery ledger beside the execution record.
- **Publish job:** stable job ID, approved revision + media hashes, account,
  schedule (local + UTC), state, persisted steps, container/media IDs, warnings,
  result permalink, error/uncertainty reasons, approval record reference.

All writes go through validation and optimistic concurrency (`ETag`/`If-Match`
or equivalent). Migrations, backup, restore and deletion are explicit workflows.

## 7. External interfaces and platform facts

Facts below were verified against primary sources on 2026-12-16; they are
version-dependent and must be rechecked in the account-check work package.

- **Meta login families differ.** Unified Login / Facebook Login use
  `graph.facebook.com` with `instagram_basic` + `instagram_content_publish`;
  Instagram Login uses `graph.instagram.com` with
  `instagram_business_basic` + `instagram_business_content_publish`. Permission
  names, hosts, token lifetimes and some features (story publishing,
  collaborations) depend on the login path. Do not mix tokens between paths.
  Unified Login is built on Facebook Login for Business: the dialog takes a
  `config_id` (the dashboard configuration) instead of a scope list, and the
  token lists its Instagram accounts under `/me/assigned_instagram_accounts`.
  Exactly one listed account connects automatically; with zero or several, the
  account is chosen explicitly through its IG user id (`--ig-user-id`/
  `IGPLAN_IG_USER_ID`) and read directly from `/{id}?fields=id,username`. The
  Unified Login token can be a user token, not only a system-user token, so an
  empty discovery list is normal and does not mean the account is unreachable.
- **Token refresh differs by path.** Instagram Login long-lived user tokens last
  60 days and can be refreshed with `refresh_access_token` (`ig_refresh_token`)
  when at least 24h old, unexpired and the required scope is present; Unified
  Login / BISU token lifetime is configured and managed via the BISU Token
  Management API. The concrete path is chosen after the real-account check.
- **Publishing flow:** `POST /{ig-id}/media` (with a publicly reachable
  `image_url`; local paths/base64 are not accepted) → poll container
  `status_code` (`IN_PROGRESS`, `ERROR`, `EXPIRED`, `PUBLISHED`, `FINISHED` where
  applicable) → `POST /{ig-id}/media_publish` with `creation_id`. Containers
  expire after 24h; create them shortly before the due time. Published media
  must never be published twice.
- **Documented current limits** (configurable, re-verify before release): JPEG
  ≤8 MB, sRGB, ratio 4:5–1.91:1, width 320–1440 px; carousel up to 20 elements;
  caption ≤2200 chars; collaborators up to 3 on supported feed/carousel/reel
  formats (not stories); `user_tags` with x/y in 0..1 on images and mention
  support in stories; `alt_text` on images (per current docs not stories/reels).
  Posting quota comes from `GET /{ig-id}/content_publishing_limit` and API
  responses; documentation contains conflicting fixed numbers, so none are
  hardcoded.
- **Warnings matter:** a post can be live while caption/tag steps fail or are
  omitted; store the media ID and warning, never re-publish automatically.
- **OpenTunnel trust boundary:** TLS terminates at the local client; the relay
  forwards encrypted traffic and sees connection metadata/SNI. It routes a host
  to one local target port (no path routing, route names not persisted, and
  route names are not authentication). The local target sees a loopback peer
  and the visitor's `Host`/forwarding headers, so those cannot prove local
  access. Two surfaces are routed: the per-run image server (a separate
  listener/process with its own allowlist) and, only during an interactive
  `accounts connect`, the one-shot OAuth callback (fixed path, exact Host
  allowlist, constant-time state check, closed after the round-trip). The
  control/preview/agent API is never routed. The tunnel identity is a revocable
  local profile; connection lifetime is enforced locally, and the profile can
  be removed explicitly. SDK limits (e.g. queued/buffered byte caps and no
  per-connection flow control) inform timeouts and concurrency limits.
- **Token storage (implemented for mocks in #9; file store #69):** on macOS,
  per-account OAuth tokens are generic passwords in the login Keychain via the
  `security` CLI, service `com.all-the-rest.instagram-planer`, one item per
  account id; avoid `-A`. `execFile` argument arrays avoid shell injection, but
  headless `security` requires `-w <secret>` (briefly visible in the process
  list) — a documented limitation, see docs/security-model.md. On other hosts
  `IGPLAN_TOKEN_KEY_FILE` selects `EncryptedFileTokenStore`: one AES-256-GCM
  file per account (`token-<sha256(accountId)>.json`, fresh nonce/tag per
  write, account id as AAD, 0600 in the 0700 data directory, fsynced temporary
  file + rename) with a 32-byte operator-managed master key outside the data
  directory (checked by physical path, owner and owner-only mode, 0600 or
  stricter); without it the
  store fails closed. Non-secret metadata lives in DB settings
  (`token.meta.<accountId>`); the token reference is the Keychain item or
  `file:<sha256>`. Refresh is proactive before expiry, login-path specific and
  never mixes tokens between paths. A LaunchAgent may run without an unlocked
  keychain; a lock becomes an explicit `locked` state with a reconnect
  instruction, never a silent publish failure. `keytar` is
  archived/unmaintained and is not used.

### Connected account capability matrix (#1, verified 2026-12-17)

Read-only Graph API calls with the connected Unified Login token; no post was
created or published. No token, secret or full OAuth URL is recorded here.

| Capability | State | Evidence |
| --- | --- | --- |
| Login path | confirmed | Unified Login / Facebook Login for Business (`config_id`); system user `igplan System User` (id `122101089981585154`) with exactly one assigned Instagram account `reisinger.pictures` (`17841405677319202`). |
| Granted permissions | confirmed | `/me/permissions`: `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_messages`, `pages_manage_posts`, `pages_read_engagement`, `pages_show_list`, `public_profile`. No `business_management` or `instagram_manage_insights`. |
| Posting quota | confirmed | `/{ig-id}/content_publishing_limit`: `quota_usage: 0`, `quota_total: 100` per `86400` s. Read it at runtime, never hardcode it. |
| Feed photo / carousel | confirmed for container creation, publish untested | On 2026-12-18 a consented, uncritical test image was served over the real OpenTunnel and Meta created an `IMAGE` container that reached `FINISHED` (image downloaded and processed). No `media_publish` was called. |
| Story publishing | confirmed for container creation, publish untested | Same run: a `media_type=STORIES` container was accepted and went to `IN_PROGRESS`. Publishing a story remains untested and needs its own consent. |
| Collaborations | documented, unverified | Up to three collaborators on supported feed/carousel/reel formats, not stories. Needs a real publish to confirm. |
| User tags / mentions | documented, unverified | `user_tags` with x/y on images; mention support in stories. Same confirmation limit. |
| Alt text | documented, unverified | `alt_text` on images (per current docs not stories/reels). |
| Facebook Page target | discovery, Page token and scopes confirmed; publishing unverified | 2026-12-18: the Page `Reisinger.pictures - Fotograf Florian Reisinger` (`628453067544931`) was shared with the app in the login dialog. `/me/accounts` returns the Page with `MANAGE`, `accounts pages` resolves a Page token (`page_token=available`) via `createManagedPagesFetcher` / `resolvePageToken` (cursor-only pagination, tokens never in the view), and `pages_show_list`, `pages_read_engagement` and `pages_manage_posts` are granted. A Page read with the Page token succeeds (`GET /{page-id}?fields=id,name,fan_count` -> 200, `fan_count` 121); `GET /{page-id}/feed` is rejected with `Unsupported get request`. No post was published, so Page publishing stays unverified (#29). |
| Token lifecycle | confirmed (config) | BISU system-user token, no expiry reported by the token endpoint; refresh belongs to the BISU token configuration (`bisu_management`) and is never done by this tool. |
| Graph API version | pinned | `v25.0` in `src/core/meta.ts` (released 2026-02-18, available until 2028-07-29; the former `v21.0` pin expires 2027-01-21). All calls above succeeded on `v25.0`. |

A capability marked *documented, unverified* stays unknown for this account:
only a consented real publish (separate approval, uncritical test image) can
move it to confirmed. The `content_publishing_limit` call and the media list are
pure reads and are safe to repeat.

## 8. Temporary image server and tunnel

The server intentionally uses the smallest possible surface (Node's core
`http` module, or a comparably minimal implementation):

- only during a due publish run (job or target); never while waiting or browsing (the OAuth
  callback tunnel is the one other routed surface, see below);
- separate local port on `127.0.0.1`, assigned by the OS, routed alone through
  OpenTunnel; the control/preview/API port is never routed;
- a separate short-lived child process holds only the approved JPEG byte
  buffers for that run — no filesystem paths, no Meta tokens, no agent tokens
  and no general app code; the in-process listener is a test-only opt-in
  (`sessionOptions.inProcess`) that production never enables (#85);
- one cryptographically random, per-file identifier (≥32 random bytes) maps to
  exactly one immutable export; path shape `/m/{opaque}.jpg` with no names,
  people or slugs; not one-time because Meta may retry/parallel-fetch;
- exact method allowlist `GET`/`HEAD`, exact registered IDs only,
  `Content-Type: image/jpeg`, accurate `Content-Length`,
  `Cache-Control: no-store`, no body on `HEAD`; no writes, listings, uploads,
  redirects, diagnostics, free paths or unknown-ID details;
- small strict timeouts, concurrency limits and byte/runtime budgets with
  retry reserve; validity is checked locally per request and expires even if
  the SDK connection is alive;
- public reachability check through a harmless test resource (no private
  image data), then remove it;
- on success, error, abort, sleep or deadline: invalidate IDs, abort reconnect,
  `connection.close()`, kill listener/child and open connections,
  `client.dispose()`; never auto-reopen an old route; explicit command to
  remove the dedicated stored tunnel identity without touching foreign
  profiles.

Defense in depth: because the code runs on the normal Mac, the child process
must not be able to read user files or secrets and should be sandboxed where
the OS supports it. On macOS `sandbox-exec` is the accepted boundary
(deprecated, residual risk documented in `docs/security-model.md`) with
explicit Keychain/trust IPC denies; App Sandbox was evaluated and rejected for
Keychain exposure (#30). The threat model issue defines attacker capabilities
and proves the boundary; `Host` headers, loopback source or random route names are never
trusted as authentication.

### OAuth callback tunnel (accounts connect)

Meta rejects plain-HTTP loopback redirect URIs for newer apps, so
`accounts connect` can expose its callback during one interactive connect:

- only with operator consent (`start_tunnel`), only for the duration of the
  OAuth round-trip, and closed in `finally` (also on error and on SIGINT/
  SIGTERM);
- the local listener binds `127.0.0.1` on the redirect's effective port for a
  loopback URI (explicit, else 80), on 8090 by default for the tunnel or a
  public `--redirect-uri` (`--port` overrides), with the exact callback path;
  for a public redirect the public `Host` is accepted only from an exclusive
  allowlist derived from the redirect URI in use (a loopback callback is not
  publicly routed and accepts loopback Hosts only);
- the route label is fixed (`igplan-oauth`) on the persistent profile so the
  URI registered at Meta stays stable; the route name is still not
  authentication;
- the callback is one-shot, checks `state` in constant time before accepting a
  code or an error parameter, and a wrong/missing state never settles the
  flow (a stranger cannot abort it through the tunnel);
- no app secret, token or full authorize URL is persisted; the redirect URI is
  printed for one-time registration;
- concurrent per-run image tunnels use random routes on the same profile; the
  fixed OAuth route fails closed on a route conflict instead of reopening an
  old route (`onRouteConflict: "fail"`). Graceful and error exits close the
  connection; after a hard crash the relay-side route lifetime is the SDK's,
  not ours, and a leftover route surfaces as a conflict (never as reuse).
  There is no shared lock between an interactive connect and `run-due`; a
  conflict surfaces as an error, never as route reuse.

Accepted boundary change: this listener runs in the host process (it needs the
OAuth code exchange and token store), unlike the isolated image child. The
compensating controls above are the reason it is accepted; the registered
redirect URI (the `igplan-oauth` route or an external tunnel) is the only
public entry point for this callback.

## 9. Local security and approval

- No user-facing login is required for the local human UI (the operator is
  already on the machine). Still, the loopback server binds `127.0.0.1`, checks
  `Host`/`Origin`, uses per-session capability tokens for the agent API and
  preview/media endpoints, validates all input and never exposes arbitrary
  file paths. The agent gets only draft/comment/suggestion rights; human-only
  actions (source expansion, approval, archive confirm/reject, settings) are
  separated server-side.
- **Remote UI is an explicit opt-in (#51):** with `--public-host` (exact
  allowlist) and `--trust-proxy`, a reverse proxy on the same machine (for
  example Authentik forward auth) may reach the loopback listener. Forwarded
  host/scheme/identity headers count only from a local peer (loopback or Unix
  socket) and never authenticate by themselves; a proxied request without an
  identity gets no session. Human sessions are server-side, one per proxy
  identity, bound to that identity, `HttpOnly`/`SameSite=Strict`/`Secure`
  (over HTTPS), with a per-session CSRF token for cookie-authenticated
  mutations. Default behaviour without the flags is unchanged. Roles are
  resolved per request from the proxy groups and a group mapping (#53):
  viewer < editor < operator, unmapped = viewer, with an append-only audit
  trail of mutations. Approval and publishing stay CLI-only on the Mac for
  every role.
- **MCP is a transport adapter, not a second API (#54, #66):** `POST /mcp`
  speaks MCP Streamable HTTP with the same bearer capability tokens (stored
  hashed in SQLite or from the environment); `tools/list` is filtered by
  capabilities and every `tools/call` is forwarded to the local Agent API
  (loopback or the serving Unix socket).
  Only read/comment/suggest tools exist - no approval, publish, scheduling,
  settings or source expansion. Tokens are revocable without a restart, the
  endpoint is throttled and locked out per source, and every call is audited
  without arguments.
- **Upload is an editor ingest path (#52):** `POST /api/v1/assets/upload`
  (the classification config comes from SQLite and is re-read per upload in
  `serve`) streams one JPEG into a private temporary file, then reuses the
  ingest pipeline (filename rules, classification gate, labels, sanitizing).
  The route is always enabled - the stored config has validated fail-closed
  defaults, so there is nothing to opt into - and it is session-only, with no
  agent capability; the client name never becomes a path. Uploaded assets get
  the synthetic `Upload` volume identity and no source path. Uploads are
  idempotent per content (#109): the client sends `x-idempotency-key:
  sha256-<hex>`, the server verifies it against the streamed bytes and returns
  an already registered green/yellow asset with 200 instead of ingesting it
  again; the key is never stored.
- Approval must be a real human action outside agent-controlled browser/API:
  on macOS, the private confirmation window signs the canonical approval
  record (account, revision, hashes, schedule, policy state) using a
  user-presence-protected key (e.g. Keychain/Secure Enclave-backed) or an
  equivalent separately started private process. A button in the shared
  browser or a plain local endpoint is not sufficient if an automated agent can
  trigger it. Where OS support cannot provide this, the limitation is
  documented and approval requires a separately started private process.
- Current implementation (#20/#31): `src/approval/approve.ts` builds the
  fixed-order canonical payload and signs it through the platform-neutral
  boundary `src/approval/signer.ts` (selected by
  `src/approval/signer-factory.ts`); `src/approval/keystore.ts` is the file-key
  implementation (local Ed25519) and `src/approval/signer-archive.ts` owns the
  retained public keys and labels under `keys/`. The pipeline verifies signature and binding
  with the public key only, before any lease or network call. Approval, private preview, export and stop-all are CLI-only
  host-terminal commands; the loopback HTTP API has only the read-only
  `GET /api/v1/operator` overview. The UI session token is not an approval
  credential, so no dangerous action is reachable from the browser or an agent
  token. The Ed25519 file key is a host-file boundary; on macOS the optional
  Keychain-confirmed signer adds an OS authorization on every key access
  (#31), while Secure Enclave/Touch ID remains open; see
  docs/security-model.md for the explicit limits.
- The central **stop publishing** action locks all not-yet-sent jobs and targets and closes
  only this tool's image routes; it never deletes originals, album content or
  already published posts.
- Secrets never appear in frontend, process arguments, chat, logs or Git.
  Comments/captions are treated as untrusted data, never executed.

## 10. Delivery stages

| Stage | Verifiable outcome |
| --- | --- |
| 1 · Protection first | Policy contract, test classification config, private original-name view, sanitized ingest, threat model and acceptance suite A with harmless test images. |
| 2 · Archive and gaps | Read-only source adapter + fixtures, OAuth multi-account + Keychain, incremental Instagram sync, matching/provenance, coverage view, seasonal ideas. Develop without real credentials using reproducible mock responses. |
| 3 · Editorial | OpenCode skill + CLI, drafts, contact sheets/model cache, feed/carousel/story preview, local API feedback loop, offline check and export. |
| 4 · Publishing | Private approval, minimal image server + OpenTunnel, Meta container workflow, idempotency/reconciliation, warnings, archive feedback; offline + integration tests with simulated responses first. |
| 5 · Scheduling | macOS due-job runner, timezone/DST, missed runs, restart recovery, operator docs. |
| Later | Reels with clarified audio, Insights, more classification sources, dynamic virtual mount, optional alternative HTTPS transport. The optional MCP receiver was evaluated and implemented as a thin Streamable-HTTP adapter (#54). |

Real images are used only after acceptance A passes. Ask the user before changes
to accounts, mounts, OS permissions, productive account linkage, new recurring
costs or first external data transfers. Never publish to the website or
Instagram during development without separate consent.
