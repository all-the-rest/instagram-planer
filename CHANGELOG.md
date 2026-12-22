# Changelog

All notable changes to this project are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/), versions follow semver.

## [0.1.3] - 2026-12-22

### Added

- **Profile stage 2 (#110)**: the profile preview gains a 7-day upcoming
  timeline, format filter chips and an account-grouping toggle, a per-draft
  progress stepper in the editor, a "Zuletzt veröffentlicht" strip with
  permalink/series reference and a mini contact sheet on cards. Everything is
  read-only: the operator projection gains additive fields (stored public
  permalinks only, one bounded query) and no approval, publish or scheduling
  action is reachable from the UI.
- **Automated deployment via GitHub (#104, #112, #113)**: the Image workflow
  builds the container image from the root Dockerfile and publishes it to
  GHCR (`sha-<sha>`, `latest` only after green CI on main, semver tags for
  `v*` tags); the Deploy workflow requests an OIDC token and asks the Strato
  VPS deploy-agent for stack `igplan` to run `docker compose up -d --wait`,
  with no SSH key or long-lived secret. `ops/docker/compose.deploy.yaml` is the
  production compose file mirrored on the host.
- **Dependabot for GitHub Actions (#108)**: a weekly, grouped pull request
  keeps the pinned action SHAs current.
- **OAuth callback over a Unix socket (#88)**: the interactive Meta login
  callback (`startLoopbackCallback`) can listen on a Unix-domain socket instead
  of TCP `127.0.0.1:8090` - via `IGPLAN_OAUTH_CALLBACK_SOCKET` for `serve` or
  `accounts connect --callback-socket <path>`. The socket follows the serve
  rules (umask `0077`, mode `0660`, only a verified-dead stale socket is
  replaced, close removes only the bound inode), so a Caddy in a bridge
  network can forward `/callback` to it. The redirect URI stays the registered
  public HTTPS URI; with one `IGPLAN_PUBLIC_HOSTS` entry and no explicit
  `IGPLAN_OAUTH_REDIRECT_URI`, serve derives `https://<host>/callback`, and the
  callback Host allowlist stays exactly that redirect host. `--callback-socket`
  requires `--redirect-uri` and is incompatible with `--tunnel`.
- **Unix socket for `serve` (#86)**: `serve --unix-socket <path>` (or
  `IGPLAN_UNIX_SOCKET`) listens on a Unix-domain socket instead of TCP, for a
  proxy such as Caddy in a bridge network that cannot reach host loopback. The
  socket is created under umask `0077` with mode `0660`, so the proxy must
  share the serving group; a stale socket from a crash is replaced, while a
  live socket or a foreign non-socket file is never deleted (serve refuses to
  start). A Unix-socket peer counts as host-local in the access model, exactly
  like loopback - forwarded and identity headers still require `--trust-proxy`
  and the Host allowlist. When a socket is configured, `--port`/`IGPLAN_PORT`
  are ignored with a notice, and the Docker healthcheck probes the socket.
- **Linux image-child sandbox (#69)**: on Linux the image child runs under
  bubblewrap (`bwrap`, from `IGPLAN_BWRAP` or `PATH`) when it is available,
  with new mount/PID/IPC/
  UTS namespaces, a read-only root, a tmpfs `/tmp`, a minimal `/dev`, no
  capabilities, a new session, death with the parent and a fully cleared
  environment (no `HOME`, `NODE_OPTIONS` or tokens). The network namespace
  stays shared because the child serves the tunnel's loopback upstream; the
  builder can emit `--unshare-net` only for children without that handoff.
  Without `bwrap` the previous unsandboxed behavior is kept and a warning is
  printed on stderr - never silently. The macOS `sandbox-exec` profile is
  unchanged. Honest limits (read-only root keeps host files readable,
  container seccomp can block bwrap) are in `docs/security-model.md`.
- **Linux operation (#69)**: on non-macOS hosts the approval signer now
  automatically uses the Ed25519 file key instead of the macOS Keychain path.
  The key is created once and atomically in `<dataDir>/keys/` (0700/0600),
  never replaced, and a key file owned by another user or readable by group or
  others is refused with a constant error instead of being chmodded; a missing
  key with a recorded signer fails closed. `ops/systemd/` and `ops/cron/`
  contain scheduler templates (systemd user service + timer, cron example)
  with install, log and removal instructions in `docs/scheduler.md`.
- **Docker deployment (#69)**: a multi-stage `Dockerfile` (Node 24, no compile
  step, non-root `igplan` uid/gid 10001, `/api/health` healthcheck) and
  `.dockerignore`; `ops/docker/` holds a compose file (host networking, data
  and read-only token-key mounts, read-only root filesystem) and an env
  template without secrets; `ops/systemd/igplan-scheduler-docker.*` trigger
  `run-due` in the container. `docs/deployment.md` documents VPS operation,
  the Caddy hand-off and a Mac -> VPS migration runbook. `serve` gained
  `--port`/`IGPLAN_PORT` for a fixed loopback port; it still never binds a
  non-loopback address, which is why the container uses host networking
  instead of a published port. The Docker template runs serve on 8091 so the
  UI OAuth callback keeps its default 8090; port 0 is rejected.
- **Persistent agent/MCP tokens (#66)**: opaque bearer tokens are stored in
  SQLite (migration V10, `agent_tokens`) as SHA-256 hashes only and managed in
  the terminal with `agent token create|list|rotate|revoke`; the plaintext is
  printed once. Revocation and expiry apply on the next request without a
  restart, `last_used_at` is written at most once a minute, and the existing
  `IGPLAN_AGENT_TOKEN[S]` environment tokens keep working. `POST /mcp` now
  throttles per token (60/min, `429` + `Retry-After`), locks out a source
  address after repeated invalid credentials (both maps bounded), audits every
  `tools/call` without arguments or content, and never accepts a browser
  cookie as an MCP credential.

### Changed

- **Scheduling documentation (#111)**: `docs/scheduling.md` documents the
  time-zone model (UTC decides due-ness, drafts keep local wall time plus an
  IANA zone, DST gap/fold handling), the 2-hour lateness tolerance and how a
  late job is parked `missed` with a detached approval, display and Insights
  interpretation, and the finding that Instagram's Content Publishing API has
  no scheduling parameter - the local timer is the only trigger.
- **Profile and cache polish (#108)**: the approval sheet is no longer trapped
  by the profile dialog, `publishing` entries are locked against reordering
  while a publish is running, the media cache also evicts aborted `*.tmp`
  files, and editor show/hide helpers moved so `ui-script-events.ts` stays
  below the 600-line gate.
- **Classification config in SQLite (#67, #71)**: the photo classification
  (`forbidden`/`anonymous`, each with `filename` and `lightroomLabel` markers)
  is stored as the `classification.config` setting and managed with
  `classification show|set|reset|hold-unlabeled`; `ExportProfile`, `--profile`
  and `IGPLAN_EXPORT_PROFILE` are removed. Lightroom writes English XMP labels
  (`Red`, `Yellow`), the filename convention stays German (`-Rot`, `-Gelb`).
  `classification.holdUnlabeled` (default on) replaces the `confirmed` flag:
  an image without a mapped marker stays `unknown` until the operator turns
  the hold off.
- **Roles, audit trail and per-person authority (#53)**: on the opt-in proxy
  setup the human role is resolved on every request from the proxy groups and
  an operator-maintained mapping (`IGPLAN_ROLE_MAP`, unmapped = viewer):
  viewers read drafts, previews and the audit trail, editors also change
  drafts, comments, people, archive links and uploads, and only operators
  reach account OAuth/disconnect and archive sync. The role is never
  stored in the session, so a group change applies on the next request. Every
  mutating request - allowed or refused - is appended to an `audit_events`
  table readable at `GET /api/v1/audit` and never editable through the app.
  Approval and publishing stay CLI-only on the Mac for every role.
- **Decision inbox, visual archive and approval summary**: the web UI now
  offers a shared, filterable decision list across all drafts (agent
  suggestions with before/after and a caption effect preview; stale
  suggestions are marked and never silently applied), archive series cards
  with local previews and status filters, and a read-only release summary of
  the exact version (account, ordered media with alt texts, text, people,
  time, revision, targets). Drafts are created in the gallery form or from a
  series card (#35); "remember series / copy IDs" remains as a clipboard.
  Binding approval stays in the terminal (`igplan approve`).
- **Light-table web UI**: the local UI is rebuilt around the draft as a
  photography workspace – a visual draft gallery with cover thumbnails, a
  large image stage with a contextual inspector (image, post, suggestions,
  people), a carousel light table with drag-and-drop and keyboard reordering,
  an explicit cover choice and undo, a review mode (post / image / profile)
  that keeps story risk zones, and a next-step bar derived from open items;
  binding approval stays in the terminal (`igplan approve`). The operations
  panel moves into a collapsible header, and archive ideas now sit above the
  toggleable coverage table (see `docs/proposals/ui-redesign-astra.md`).
- **Instagram-like draft preview**: the phone mock now mirrors Instagram's feed
  and story chrome (avatar ring, header, action icons, caption, story progress,
  reply bar and a legibility scrim), the web UI is German throughout (archive
  states, idea texts, roles, comment and suggestion metadata), long table values
  wrap instead of clipping, draft captions truncate with an ellipsis, and an
  externally changed draft auto-reloads while no field is focused (otherwise a
  banner offers "Neu laden").

- **Keychain-confirmed approval signer (#31)**: on macOS,
  `IGPLAN_APPROVAL_KEYCHAIN=1` migrates the Ed25519 approval key into a login
  Keychain item (namespaced per data directory) with an ACL that trusts no
  readable application, so every read shows the OS confirmation dialog (Touch
  ID or keychain credential). An existing file key is imported and the plain
  file removed. A public marker then keeps the item authoritative: a missing
  item fails closed and an unmarked item is refused instead of adopted. This
  is the alternative to the Secure-Enclave backend, which needs an Apple
  Developer provisioning profile (ad-hoc signing fails with
  `errSecMissingEntitlement`).
- **Image-child confinement decided (#30)**: App Sandbox was evaluated on
  macOS 27 and rejected as the sole boundary because it does not deny the login
  Keychain (a sandboxed probe read a generic password); `keychain-access-groups`
  without a team-signed provisioning profile aborts at exec. The `sandbox-exec`
  profile now explicitly denies `com.apple.securityd`,
  `com.apple.securityd.xpc`, `com.apple.trustd`, `com.apple.trustd.agent` and
  `com.apple.SecurityServer` mach lookups after the broad grant; a darwin
  canary proves a throwaway-keychain item is readable without those denies and
  unreachable with them. Residual risk (deprecated `sandbox-exec`) is
  documented.

### Fixed

- **Deploy pinning (#112)**: `ops/docker/compose.deploy.yaml` referenced
  `IGPLAN_IMAGE_TAG`, but the deploy-agent injects `DEPLOY_IMAGE_TAG` for
  every deploy - an explicit `image_tag` in a Deploy dispatch was silently
  ignored and the stack always pulled `latest`. The production compose now
  uses `${DEPLOY_IMAGE_TAG:-latest}`, matching the deploy-agent contract; the
  manual host compose keeps `IGPLAN_IMAGE_TAG` from its `.env`.
- **MCP token follow-ups (#80)**: a successful credential no longer erases a
  source's failure history, so a caller holding one valid token can no longer
  interleave bad guesses and dodge the lockout. Loopback peers normalize to
  one bucket across every spelling (`127.0.0.0/8`, `::1`, expanded/hex IPv6 and
  IPv4-mapped/compatible/translated forms), so a proxy cannot switch address
  families to escape a block; forwarded headers still never select a bucket,
  and the shared loopback bucket behind a proxy stays a documented
  availability trade-off. `agent token rotate` refuses an expired token
  (`conflict`, like revoked) instead of printing a secret that is dead on
  arrival, and `--expires-in-days` beyond the Date range is a usage error
  instead of `internal: Invalid time value`. The `last_used_at` throttle map
  is a real LRU (an update refreshes the eviction order), and the Agent
  API/MCP capability lists are typed against the single `AGENT_CAPABILITIES`
  source with a drift test.
- **Linux approval/scheduler follow-ups (#82)**: a concurrent first start no
  longer fails - the loser of the atomic key link loads the winner's key - and
  a missing private key is recognized as "already recorded" from the
  per-fingerprint archives too, not only the current public key/label. The
  approval key is opened with `O_NOFOLLOW` and checked with `fstat` on that
  descriptor, so a symlink or path swap is refused; the owner-only mode check
  (0600 or stricter) applies on macOS too (deliberately, documented) and the
  error text no longer claims exactly 0600. The encrypted token store's key is
  opened the same way: any final symlink - also an external one to a
  correctly-moded key - now counts as `unsupported`, not only a symlink into
  the data directory. The scheduler env file is no
  longer sourced by a shell: the CLI reads it with `--scheduler-env-file` as literal
  `KEY=value` and refuses a file that is not owner-only, so systemd and cron
  share one format and one check. Node's own `--env-file` and
  `--env-file-if-exists` are refused in every spelling, because Node would load
  the file before the app's check. The docs describe macOS and Linux triggers
  symmetrically.

### Added

- **Upload flow follow-ups (#78)**: the new-draft upload accepts multiple
  JPEGs, shows per-file progress and retries exactly the failed files; iOS
  installs get an `apple-touch-icon` PNG (`/apple-touch-icon.png`, 180x180)
  because iOS ignores the SVG manifest icon. Resumable chunking is
  deliberately not added: the server already streams chunked bodies and the
  8 MiB cap is a policy limit, not a transport limit.
- **Upload-first image flow (#70, first slice)**: uploaded assets now store
  the sha256 of their sanitized derivative, so `ingest revalidate` can check
  them: an intact copy stays `unchanged` with its classification, a modified
  copy is held as `derivative_changed` and a missing one as
  `derivative_unreadable` - without touching a client path or a mounted
  volume. A held upload with an intact derivative recovers its last non-hold
  decision from the private asset history (or is re-evaluated by the policy
  plugin; a forbidden filename always stays red), and a directory with more
  than one `.jpg` stays held as ambiguous. Legacy uploads with the old
  original-bytes hash are repaired once with the human-only
  `ingest repair-uploads [--dry-run]` (trust-on-first-use, counts only). The
  upload cap is configurable with `serve --upload-max-bytes <n>` (also
  `--upload-max-bytes=n`) or `IGPLAN_UPLOAD_MAX_BYTES` (default 8 MiB, an
  empty env value means unset, invalid values are usage errors) and is
  re-validated at the request boundary. The UI is installable as a standalone
  web app via `/manifest.webmanifest` and a small SVG icon; there is
  deliberately no service worker, so no API response or media is cached on the
  device.
- **Encrypted token file store for non-macOS hosts (#69, first slice)**:
  `IGPLAN_TOKEN_KEY_FILE` points at a 32-byte master key outside the data
  directory; on Linux the CLI and `serve` then store each account token as an
  AES-256-GCM file (fresh nonce/tag per write, account id as AAD, sha256 file
  name, 0600 in a 0700 directory, atomic tmp+rename) instead of failing closed.
  Without the variable the store stays `unsupported`; macOS keeps the Keychain.
  Missing or short keys, wrong keys and tampered files fail closed with
  constant errors - no plaintext fallback and no automatic key generation.
- **Authenticated image upload from another device (#52)**: `POST
  /api/v1/assets/upload` on `serve` (enabled with `--profile <export-profile>`
  or `IGPLAN_EXPORT_PROFILE` - both removed later in favour of the SQLite
  classification config, see #67/#71) streams one JPEG (max 8 MiB) into a private
  temporary file and runs it through the existing ingest pipeline - filename
  red/yellow rules, confirmed-profile gate, embedded labels, sanitizing and
  volume registration. It is a human-session route (Origin check, CSRF for
  cookie-authenticated calls), not an agent capability; the client file name is
  metadata only and never a path. Rejected uploads leave no asset or
  derivative. Uploaded assets use the
  synthetic `Upload` volume identity and have no source path to revalidate.
  The UI exposes it in the new-draft form.
- **Idempotent upload retries (#109)**: the browser client sends
  `x-idempotency-key: sha256-<hex>` (SHA-256 of the file bytes) with every
  upload. The server hashes the streamed body, refuses a malformed or
  mismatching key with 400 before anything is stored, and answers a repeated
  upload of already accepted bytes with the existing asset (200, same
  `assetId`) instead of a second ingest - a retry after a lost response never
  duplicates an asset. Without the key (e.g. an insecure context without
  `crypto.subtle`) the previous behavior is unchanged. The key is never
  persisted; the name stays metadata of the first registration.
- **MCP endpoint over Streamable HTTP (#54)**: `POST /mcp` on the existing app
  server speaks JSON-RPC MCP with the same bearer capability tokens as the
  Agent API. `tools/list` is filtered by capabilities and every `tools/call`
  is forwarded to the loopback Agent API, so the route checks stay the source
  of truth. Tools are read-only draft reads plus comment and suggestion
  writing; there is no approval, publish, scheduling, settings or
  source-expansion tool. Responses never contain the capability token, and
  the stateless request model works behind the #51 proxy.
- **Opt-in reverse-proxy mode for the remote UI (#51)**: `igplan serve
  --public-host <hosts> --trust-proxy` (or `IGPLAN_PUBLIC_HOSTS`/
  `IGPLAN_TRUST_PROXY`) accepts an exact allowlist of public hostnames while
  the listener stays on loopback. `X-Forwarded-Proto/Host` and the forward-auth
  identity header (default `x-authentik-username`) are honoured only from a
  loopback peer; spoofed headers from elsewhere are rejected. Human sessions
  are now server-side and per identity (bound to the proxy identity, 12 h
  absolute / 30 min idle, bounded in total and per identity), the cookie is
  `HttpOnly`/`SameSite=Strict`/`Secure` over HTTPS, and cookie-authenticated
  mutations need a per-session CSRF token in addition to the Origin check. A
  proxied request without an asserted identity gets no session, and `Host` is
  parsed as a bare authority. The default loopback-only behaviour is
  unchanged.
- **Agent-prepared draft proposals (#55)**: a new `draft:propose` capability
  lets an agent prepare the base content of a draft (format, existing asset
  IDs, caption, target account, optional time suggestion) with an
  idempotency key and a hashed token attribution. A proposal is not a draft:
  the human confirms it in the UI (`POST /api/v1/draft-proposals/:id/confirm`),
  only then does a draft exist. Approval, scheduling a publish job and
  publishing remain human Mac actions; policy is re-checked at confirmation,
  and open proposals plus the per-minute rate are bounded per token.
- **Website posts as a draft-proposal source (#56)**: `igplan sources fetch
  --url <feed>` reads a public RSS/Atom feed (timeout, size cap, robots.txt,
  no credentials), normalizes title, text and referenced media URLs into
  `source_snapshots` (stable key: canonical URL, else guid) and feeds the #55
  proposal inbox. A re-fetch updates instead of duplicating; an unchanged post
  is never proposed twice and an edited post updates the same open proposal.
  A post without locally available archive media is stored with a warning but
  no proposal, because a media-less proposal could never become a draft.
  `igplan sources list` shows the stored posts and their proposal state.
- **Account login and disconnect in the web UI (#36)**: `igplan serve` reads
  `IGPLAN_APP_ID`/`IGPLAN_APP_SECRET` (plus optional
  `IGPLAN_OAUTH_LOGIN_METHOD`, `IGPLAN_OAUTH_REDIRECT_URI`,
  `IGPLAN_OAUTH_CONFIG_ID`) into the process only. The human session gets
  `POST /api/v1/accounts/oauth/start|cancel`, `GET
  /api/v1/accounts/oauth/status` and `POST
  /api/v1/accounts/:id/disconnect` (typed username as confirmation), backed by
  one background `connectAccount` flow with a loopback callback (port 8090) or
  the registered HTTPS tunnel URI. The browser never receives the app secret
  or a token; without the app credentials the routes stay disabled with a
  clear message.
- **Draft creation in the UI (#35)**: human-session-only `POST /api/v1/drafts`
  validates format, account, series reference and asset ids against the trusted
  register (red/unknown blocked, yellow keeps the post-wide handle rule) and
  returns a revision-0 draft. The gallery form selects format, caption, account
  and media; archive series cards offer "Aus Serie Entwurf erstellen" linked to
  the series. The agent still cannot create drafts.
- **Source revalidation before publish (#33)**: the publish job and target
  pipelines accept a host-supplied revalidation hook and run it before any
  graph call or image session. `run-due --volume-root <r> --profile
  <profile.json>` (the profile flag was later replaced by the SQLite
  classification config, see #67/#71) re-checks every draft image against its mounted source,
  path containment and stored hash; red/unknown/ejected sources fail closed,
  a green unchanged draft publishes. The profile never reaches the agent.
- **Account avatar route (#37)**: `GET /api/v1/accounts/:id/avatar` resolves
  the profile picture through the server-side Graph client, caches the URL for
  an hour and degrades to initials on failure. Only the public CDN URL reaches
  the browser; the account chip shows it.
- **Target publish pipeline**: `runPublishTarget` (approval verified before
  lease/Graph, CAS lease, persisted intent before every publish POST, ambiguous
  outcomes parked as `needs_reconcile`) with Instagram feed/carousel/story via
  the shared container phase and Facebook Page single-photo feed posts; the
  due-target scheduler pass and CLI wiring run targets beside jobs, with one
  delivery authority per draft (a draft with targets never delivers through
  its job; `next-due --json` now prints `{ job, target }`) (#29 increment 2).
- **Dual-target delivery model**: `publish_targets` (migration V4) with a
  per-target state machine, CAS leases, terminal-state guard and a derived
  `needs_reconcile` mirror; stop-all and the operator overview cover targets
  (#29 increment 1).
- **tear property tests** for the image capability ids, tunnel route names,
  the canonical approval payload binding and the target lifecycle/pipeline
  boundaries (`@anomaly/tear`, dev-only).

### Fixed

- **Upload revalidation under a changed policy (#78)**: revalidating an
  accepted upload now re-checks its stored original name against the current
  policy - a later forbidden marker turns it red, while a non-red result
  (including the default hold and yellow) keeps the accepted classification
  but stores the current policy version, so approvals do not stay
  `stale_policy` after a policy change. A restored history row without a
  reason is reported as `history_restored` instead of the misleading
  `derivative_unchanged`.
- **Photo-classification follow-ups (#75)**: stored asset decisions are now
  compared against the *current* classification policy, so `classification
  set`/`hold-unlabeled` invalidates older approvals instead of keeping them
  silently valid; the eligibility version starts with a matcher-semantics
  number (now `3`), so decisions from an older matcher are stale too, and
  legacy decisions without a comparable version are treated as stale (both
  heal through `ingest revalidate`). `run-due --volume-root` re-evaluates the
  assets only when verification would otherwise refuse an approval, never
  fails a job because a source is transiently unavailable, and skips the
  duplicate pipeline revalidation. `serve` re-reads the settings per upload
  (no restart), `classification reset` writes config and hold atomically, and
  `classification show --json` is accepted by `classification set`. Filename
  markers and XMP labels are normalized the same way (Unicode dashes,
  surrounding whitespace), removed `--profile`/`--export-profile`/
  `IGPLAN_EXPORT_PROFILE` spellings are now usage errors instead of silently
  ignored, and the duplicated filename helpers were consolidated.
- **IG account selection review follow-ups (#92)**: `--ig-user-id`/
  `IGPLAN_IG_USER_ID` now only feeds the OAuth identity lookup on
  `unified_login`; on `instagram_login` (the default) `accounts connect` is a
  usage error and the identity fetcher rejects the combination, so the
  discovery path keeps `account_type`. The same environment variable stays the
  Graph target for sync and jobs, and its value is validated as digits-only at
  the `serve` sync and `run-due` boundaries before any Graph path is built. The
  UI login passes it through only for `unified_login`, and
  `docs/architecture.md` now says that exactly one discovered account or an
  explicit IG user id connects, since a Unified Login user token may see none.
- **Image isolation in production (#85)**: the publish job and target
  pipelines now default to the image child, OS-sandboxed where available
  (`sandbox-exec` on macOS, bubblewrap on Linux when installed; without
  `bwrap` it runs unsandboxed with a stderr warning). `inProcess: true` is an
  explicit test-only opt-in and no production caller sets it. The old default
  was in-process, so `run-due` and the CLI target pass bypassed the child
  confinement that the docs and `image-session.ts` already claimed. Both
  pipelines gained a `startSession` test seam that pins the production default.
- **Test-only session overrides enforced, sandbox claims scoped (#94)**:
  `sessionOptions`/`startSession` are refused unless the node test runner
  context is present (`NODE_TEST_CONTEXT`; a tripwire against accidental
  misuse, not a trust boundary), so a production caller cannot silently
  replace the image child with the in-process listener. The scheduler and
  seam tests are renamed and commented to say what they prove (pipeline
  behaviour, not OS sandboxing), and `docs/security-model.md` states that the
  child is OS-isolated only where a sandbox applies - on Linux without
  `bwrap` it runs unsandboxed with a stderr warning.
- **Unified Login identity for user tokens (#90)**: `accounts connect` no
  longer insists on exactly one assigned Instagram account. `--ig-user-id
  <id>` (default `IGPLAN_IG_USER_ID`, the flag wins; digits only) reads the
  identity directly from `/{id}?fields=id,username` with the token in the
  Authorization header, rejects a returned id that differs from the requested
  one and a missing username, and records `accountType: null`. Without it the
  assigned-accounts lookup keeps its exactly-one rule but names the count
  (0/multiple) and points at the new option. serve's UI login passes
  `IGPLAN_IG_USER_ID` through the same path.
- **Empty environment values count as unset (#86)**: `IGPLAN_APP_ID`/
  `IGPLAN_APP_SECRET` (and other optional serve values) treat an empty string
  like an unset variable, so `IGPLAN_APP_ID=`/`IGPLAN_APP_SECRET=` from the
  Docker env template no longer block startup. One real value and one empty
  still fail as a half configuration (both-or-neither). The template
  `ops/docker/.env.docker.example` comments out the optional Meta/login
  variables instead of setting them empty and explains why.
- **Token-store review follow-ups (#72)**: the encrypted file store refuses a
  master key that belongs to another user or is readable by group/others
  (constant error, never a path), and detects a key or directory that resolves
  into the token directory through a symlink by comparing physical paths.
  Temporary token files are fsynced before the rename (and the directory
  afterwards), so a crash cannot publish an unflushed token; `status()` is a
  pure probe that no longer creates or chmods the directory. Account metadata
  records `file:<sha256>` for the file store instead of the misleading
  `memory` (Keychain stays `keychain:<service>/<id>`), non-ENOENT read errors
  stay `unavailable`, and the docs describe the Linux store and its same-user
  limit.
- **Hostile feed input parses linearly (#63)**: the website source scans
  markup, tags and attributes with single-pass index scans instead of
  backtracking regexes, so a public feed full of unclosed tags or `<` without
  `>` can no longer block `igplan sources fetch` for minutes.
- **Modal keyboard behaviour (#39)**: Escape closes the agent and approval
  sheets, Tab/Shift+Tab stay inside the open dialog, and focus returns to the
  trigger.
- **Favicon 404 (#38)**: the document links an inline PNG icon and
  `/favicon.ico` answers 204, so page loads no longer log a 404.
- **Badge contrast (#40)**: the yellow badge token is darkened to 5.41:1 on
  its soft background; red, orange and white-on-red already met WCAG AA.
- **Archive series counts**: the "Weitere Aufnahmen verfügbar" badge and the
  "ungenutzt" thumbnails now count per article and per asset instead of
  globally, so carousel photos are not marked unused.

## [0.1.2] - 2026-12-17

### Fixed

- **macOS image-child sandbox**: the SBPL profile is now valid on macOS 27
  (`network-bind`/`network-inbound` with `localhost:*`, no unknown
  operations) and the child actually starts: dyld's root lookup and Node's
  ancestor `lstat()`s are granted metadata-only without exposing home
  contents. The darwin canary proves a `$HOME` file stays unreadable and all
  transport child tests pass on macOS (#3).
- **Sandbox helper hardening**: `childSandboxProfile` fails closed on
  relative or root-level entry paths instead of looping forever or granting
  `(subpath "/")` (#32).

### Added

- `accounts connect` supports HTTPS OAuth redirects (`--redirect-uri
  <registered URI>` or `--tunnel` with a fixed `igplan-oauth` route on the
  persistent profile) and Facebook Login for Business (`--config-id`); a
  system-user token resolves the Instagram account via
  `/me/assigned_instagram_accounts` (exactly one required).
- `.env.example` template for local secrets. The CLI does not auto-load
  `.env`; use `node --env-file=.env src/cli.ts ...`.

### Changed

- Removed the obsolete local code-index tooling from the repository.

## [0.1.1] - 2026-12-17

Bugfix release on top of 0.1.0.

### Fixed

- **Embedded UI script**: a nested-quote syntax error in the operator panel
  line aborted the whole German UI script in real browsers (no draft list, no
  preview, no interactions). Found by the new screenshot harness; a
  regression test now compiles the embedded script so the browserless CI
  catches this class of bug.

### Added

- Real UI screenshots (`docs/assets/`) captured from a fully synthetic fixture
  world by `scripts/screenshots.ts` (`pnpm screenshots`, `playwright-core`
  as a dev-only dependency), embedded in the README with alt text.
- A darwin-only canary test: a probe under the image child's real sandbox
  profile cannot read a file in `$HOME`, while the unsandboxed control run and
  a granted-path run under the same profile both succeed (skipped on Linux).

### Hardened

- Image-server rejection tests now send encoded traversal variants
  (`%2e%2e`, `..%2f`, null bytes, backslash) as raw HTTP paths, because `fetch`
  normalises dot segments client-side before sending.

## [0.1.0] - 2026-12-17

First public preview: a local-first Instagram planner for macOS. This release
is the bugfix-stabilized result of the initial implementation phase (every
commit passed an independent review round before merge).

### Added

- **Local app**: CLI (`igplan`) and loopback-only HTTP server with an embedded
  German UI (no build step, no external assets), session-bound API with
  same-origin mutations and revision CAS (`If-Match`).
- **Private store**: SQLite schema with migrations, assets, drafts, comments,
  suggestions, links, publish jobs, approvals, sync state, change events,
  backup/restore/erase.
- **Protection model**: red/yellow/green eligibility with a publish gate,
  yellow post-wide rules (no names, handles, tags, co-authors, identifying
  locations), sanitizing JPEG ingest without private metadata, opaque asset
  IDs, private original-name views for the host only.
- **Archive**: read-only Meta Graph sync with resumable checkpoints,
  article/post matching with evidence levels, coverage overview with separate
  data-quality states, seasonal ideas with cooldown and dedupe.
- **Editorial**: draft workspace, 2x2 contact sheets, analysis cache keyed by
  content hash, caption validation, field-level suggestions, comments with
  idempotency.
- **Preview**: feed, carousel and story phone previews, risk zones, profile
  grid, cover selection, aspect warnings, person tagging with confirmation,
  polling/conflict display.
- **Agent API**: capability tokens (read, comment, suggest, archive read/
  propose/sync) that can never approve, publish, edit drafts, add people or
  accept their own suggestions, plus an OpenCode skill.
- **Offline path**: `check --offline`, sanitized `export`, `simulate`, manual
  archive links that never count as verified published.
- **Transport**: per-job minimal image listener serving only approved JPEG
  bytes at opaque IDs, run as a scrubbed-env child process with a
  best-effort macOS sandbox profile, OpenTunnel SDK integration with a
  persistent tool profile and explicit removal command.
- **Publishing**: Meta container workflow for feed, carousel and per-page
  stories with quota check, bounded polling, publish CAS (`claimStepFlag`),
  `status_unknown` without automatic retry, honest reconciliation, story
  partial resume, crash recovery and archive feedback with `own_publish`
  links.
- **Approval**: canonical Ed25519-signed approval records bound to revision,
  account, media hashes, caption, alt texts, people, format and schedule,
  verified before any network step; CLI-only approval/export/stop-all in the
  private host terminal; operator overview; stop-all for pending and unknown
  jobs plus image sessions.
- **Scheduler**: launchd-friendly due-job runner with tolerance window,
  missed-run state requiring fresh approval, atomic directory lock,
  DST warnings and consent gates.
- **Rights**: per-asset/article rights, accreditation, embargo and
  external-processing decisions with import proposals that need human
  confirmation.
- **Accounts**: OAuth for both login paths, Keychain token storage via
  `security`, refresh rules per login path, account switching and isolation.
- **Acceptance**: mock Meta/OAuth/OpenTunnel harness, acceptance matrix B–D,
  release report template, golden projections, operator guide and README.

### Security

- The control server is never tunnelled; only the per-job image listener is.
- Secrets never appear in URLs, logs or API projections; tokens are stored in
  the macOS Keychain (documented `security` argv limitation).
- Agent capability separation and human-only approval are covered by tests.

### Known limitations

- Real Meta publishing, OpenTunnel relay and Keychain behavior still require
  the operator's Mac, a real account and explicit consent (issues #1, #3, #6,
  #18).
- The macOS sandbox profile for the image child is plausibly sufficient but
  not yet proven by a runtime canary test.
- Pixel screenshots of the UI are not included (no browser in the release
  environment); golden JSON projections and CLI transcripts are provided
  instead.
