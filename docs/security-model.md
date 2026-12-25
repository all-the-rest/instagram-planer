# Security model and threat notes

**Status:** Partly implemented — `serve` can listen on a Unix socket instead of TCP for a proxy in a bridge network (#86, socket permissions are the boundary), and the interactive OAuth callback can bind its own Unix socket (#88); transport (#18) ships a per-job image listener (OS-isolated only where a platform sandbox is available), simulated tunnel and CLI profile removal; approval/version pinning, human-only routes and stop-all (#20) ship with a local Ed25519 file key; multi-account OAuth, per-account Keychain or encrypted-file token storage and login-path refresh (#9, #69) ship against mocks. Persistent agent/MCP tokens with revocation, throttling and per-call audit (#66) ship as well, alongside copyable capability URLs derived from a local HMAC key (#120). The macOS image-child sandbox is runtime-verified on macOS 27 (#3); on Linux it is best-effort bubblewrap - without bwrap the child runs unsandboxed and says so on stderr (#69, no runtime proof in this repository); a multi-OS user-presence signing key (#31: the platform-neutral signer interface and the macOS `keychain-prompt` signer ship; the Secure-Enclave backend needs an Apple Developer provisioning profile), real Meta consent/account verification (#1, operator-blocked) and a real Meta/OpenTunnel consent test remain open. #30 is decided: App Sandbox was evaluated and rejected for Keychain exposure; `sandbox-exec` stays with explicit Keychain/trust denies and a documented residual risk.

This file records the planned trust boundaries and the most important
constraints. Detailed implementation requirements and tests are in the linked
GitHub Issues.

## Assets to protect

- Original photos and private archives (especially red-marked and
  yellow-marked/sensitive motifs).
- Original filenames, paths, volume identities, private blocklists, provenance
  and policy decisions.
- Meta/Instagram OAuth tokens and app configuration.
- Local application control (drafts, archive, settings, approval, scheduling)
  and the rest of the user's Mac.
- Integrity of published content: no unintended or duplicate publication.

## Trust boundaries

| Boundary | Trusted side | Untrusted / restricted side | Core rule |
| --- | --- | --- | --- |
| Private host ↔ agent/OpenCode | Local host services, policy plugin, private UI/approval verifier, Keychain | Agent session, shell, browser automation, subprocesses | Agent sees only opaque IDs, sanitized derivatives and released fields; human-only actions are enforced outside the agent capability. |
| Control server ↔ public tunnel | Loopback control/preview API (never routed) | Internet / OpenTunnel | Only the separate per-job image listener and the one-shot OAuth callback (interactive connect only) are routed; no path, port or header turns a public request into a local/trusted one. |
| Reverse proxy ↔ app (#51) | Loopback or Unix-socket proxy on the same machine, exact Host allowlist | Internet clients, spoofed `Host`/`X-Forwarded-*` | Forwarded host/proto/identity count only from a local peer (loopback TCP or Unix socket); they select context but are never authentication. |
| Image listener ↔ host | Minimal child process holding only allowlisted in-memory JPEG bytes | Public URL holders, compromised tunnel path | No secrets or app logic, fixed method/ID allowlist, short enforced lifetime; filesystem confinement comes only from the OS sandbox where available - on Linux without bwrap the child runs as the operator user, unsandboxed (best effort, see below). |
| Local app ↔ Meta API | Private host service with OAuth tokens | Public endpoints / untrusted API responses | Official endpoints only, validated responses, no tokens in URLs/logs/frontend/args, never trust a response without status/reconciliation. |
| Eligibility plugin ↔ core | Trusted host plugin with versioned decision + reason | Agent, draft JSON, imported captions, image EXIF/text | Only decisions from the trusted checker count; agent-supplied `allowed=true` is ignored; classification is revalidated at every handoff. |

The publish job and target pipelines always request the image child; no
production caller sets `sessionOptions`, and the test-only overrides are
refused unless the node test runner context is present (`NODE_TEST_CONTEXT`) -
a tripwire against accidental misuse, not a trust boundary. OS isolation is
best effort: `sandbox-exec` on macOS, bubblewrap on Linux only when installed -
without `bwrap` the child runs unsandboxed with a stderr warning (#69, #85).
`sessionOptions.inProcess: true` keeps the listener in the parent process for
tests, never as a deployment mode.

## Attacker stories and mitigations

### Someone who obtains an image URL from the tunnel

- Can reach only the isolated image listener for the current job, not the
  control/preview/agent API (which is on another local port and never routed).
- Can fetch only registered opaque IDs, only via `GET`/`HEAD`, only the
  approved JPEG bytes; no directory listings, diagnostics, writes, redirects,
  uploads or path parameters.
- URLs contain ≥32 random bytes per asset, are not reusable across jobs, and
  are invalidated at job end/deadline/abort/sleep/restart.
- If a URL leaks, the images in that one job are exposed; already fetched bytes
  cannot be recalled. This is an explicit accepted limit.

### A compromised tunnel SDK / relay / network attacker

- The relay is a dependency; TLS terminates locally, but availability and
  domain acceptance by Meta must be tested. A failure keeps draft/export/job
  intact and never falls back to another service without consent.
- The tunnel identity is stored in a dedicated tool profile; loss/compromise is
  handled by explicit removal (`client.tunnel.remove(...)`) and fresh routes/
  IDs per job. Foreign/OpenCode-Desktop profiles are never touched.
- The OAuth callback is routed only during an interactive connect. The relay
  can reach it, but the callback is one-shot, checks a 256-bit `state` in
  constant time, accepts only the exact path and an allowlisted `Host`, and a
  wrong state cannot abort the pending flow. A leaked redirect URI exposes no
  token or secret; the code is exchanged locally.
- The image child process must run with minimal privileges and no access to
  user home, Keychain, Meta tokens or control state. On macOS, `sandbox-exec`
  is the accepted boundary (deprecated, residual risk documented in the
  process-isolation section) with explicit Keychain/trust IPC denies; both
  the `$HOME` boundary and the Keychain IPC deny are verified with runtime
  canaries.

### Someone reaching the UI through the reverse proxy (#51)

- The proxy mode is opt-in (`--public-host`, `--trust-proxy`). Without it only
  loopback `Host` names are accepted, exactly as before.
- `Host` is matched against an exact allowlist and parsed as a bare authority
  (`host[:port]` or `[v6][:port]`). Userinfo, paths, fragments, whitespace or a
  malformed value are rejected with 421 - never normalized into a host.
  `X-Forwarded-Host/Proto` and the identity header are read only when the
  peer is local - loopback TCP or a Unix socket (#86); a request from any
  other address is rejected even with perfect spoofed headers. The proxy must
  strip inbound `X-Forwarded-*` and
  identity headers: an identity header with more than one value is treated as
  no identity.
- Forwarded values are context, not authentication: the app derives the
  effective origin and the proxy-asserted identity, then binds a server-side
  session to that identity. A request that came through the proxy without an
  asserted identity gets no session at all - never the local operator session.
  A cookie from one identity is never accepted for another, and a wrong
  identity does not end the other session.
- The session cookie is `HttpOnly`, `SameSite=Strict`, has a `Max-Age`, and is
  `Secure` when the proxy terminates HTTPS (`X-Forwarded-Proto: https`; a
  proxy that forgets it gets no `Secure` flag). Cookie-authenticated mutations
  additionally need the per-session CSRF token from the page; the `Origin`
  check stays. An explicit `x-session-token` header (non-browser client) is
  not cookie-authenticated and keeps working without the CSRF token.
- Sessions expire (12 h absolute, 30 min idle) and are bounded (1000 total, 50
  per identity; the least recently seen are evicted). `serve` persists them in
  the private SQLite database (`ui_sessions`, migration V13, #124), so a server
  restart/deploy does not log out an already-open UI or invalidate its CSRF
  token; without a database (tests) they stay in memory. SQLite stores only the
  SHA-256 hash of the opaque session token (a database copy never yields a
  usable cookie), while the CSRF secret stays reproducible for the loaded page.
  Identity binding, expiry, CSRF and `Origin` checks apply unchanged after a
  restart.
- **Unix socket instead of TCP (#86):** with `serve --unix-socket <path>` (or
  `IGPLAN_UNIX_SOCKET`) the listener is a Unix-domain socket. Such a peer has
  no IP address and is treated as host-local, exactly like a loopback peer:
  `--trust-proxy` is still required before any forwarded or identity header is
  honoured, and the Host allowlist still applies. The boundary is the socket
  file: **any process that can open it is inside** - the mode is `0660`
  (owner/group only, created under umask `0077`), so the proxy user must share
  the serving group, and the parent directory must be traversable for it.
  Keep the directory at `0755` (or `0750` with a shared group), never
  group-/world-writable: write access to the directory would let a process
  replace the socket. There is no per-request authentication on the socket
  itself; file permissions plus the proxy's forward auth are the control. The
  mode is set with `chmod(2)` by path - a socket inode cannot be opened for a
  no-follow `fchmod` - and the path is verified (socket, dev/ino) before and
  after, so the directory rule above is what bounds the remaining swap window.
  The temporary `0077` umask is process-global: it covers the whole
  asynchronous bind (the UI login binds during normal request handling) and is
  serialized between binds, so unrelated files created by this process during
  that window get the stricter mode - fail-safe, never looser. On
  start a stale socket (no listener) is replaced via an atomic rename after a
  failed bind, while a live socket or a non-socket file is never deleted -
  serve refuses to start. MCP `tools/call` forwards back through the same
  socket, so the inner Agent API request stays local too.
- **OAuth callback socket (#88):** `serve` can bind the interactive OAuth
  callback on its own Unix socket (`IGPLAN_OAUTH_CALLBACK_SOCKET`; the CLI
  equivalent is `accounts connect --callback-socket`). It follows the same
  rules as the serve socket: umask `0077`, mode `0660`, a stale socket is
  replaced only when proven dead, a live socket or non-socket file is refused,
  and close removes only the bound inode (a foreign file that replaced the
  path is restored when possible; if the path cannot be preserved the listener
  close still wins and libuv unlinks it). The socket is the boundary: any process
  that can open it is host-local. The browser/phone never opens it - Meta
  redirects to the registered public HTTPS URI and the proxy forwards
  `/callback`. The callback keeps its exact-path check, its Host allowlist
  (exactly the redirect URI's host, derived from the operator-configured
  public host when no redirect URI is given) and the 256-bit `state` compared
  in constant time. A wrong Host or state is rejected without settling the
  pending flow. No token or code is logged; the socket path is not a secret.
- Residual risks, documented rather than hidden: the proxy is trusted to
  assert identities (its compromise is out of scope here); any local process
  can spoof forwarded headers because the listener is loopback or a local
  socket (local processes are already inside the operator boundary); TLS ends
  at the proxy. Approval and publishing have no HTTP route at all.

### Roles and audit trail (#53)

- Every proxy identity is mapped to `viewer` < `editor` < `operator` by the
  operator-maintained group mapping (`IGPLAN_ROLE_MAP`); unmapped identities
  are read-only viewers. The role is resolved on every request from the groups
  the proxy asserts on that request - never from the session or a request body
  - so a demotion applies on the next request. The mapping is read at start.
- Reads default to `viewer`; mutations fail closed to `operator` unless a
  route explicitly allows `editor`. There is no web route for approval,
  export, private preview, stop-all or publishing for any role.
- Mutating requests that reach an API route are appended to `audit_events`
  (actor kind, subject, role, action, target, outcome, request id) after the
  handler; refused attempts are recorded as `denied`. Requests rejected earlier
  (bad Host, malformed target, unknown route) are not audited; MCP `tools/call`
  is audited by the MCP endpoint itself (#66) and the forwarded Agent API call
  keeps its own row. The trail is readable by every role and has no
  update/delete route. It never stores tokens, cookies, CSRF secrets, captions
  or file paths. Pruning is a manual database action outside the app.
- The local loopback operator session is an operator; agent capability tokens
  are a separate actor kind and never gain a human role.
- Residual risk: the groups header is a list by nature (comma/pipe separated),
  so the app cannot distinguish proxy-added groups from client-supplied ones.
  The proxy must overwrite (never append) identity and groups headers; a
  misconfigured proxy that appends lets a client add a group that the mapping
  turns into a role. The proxy is already trusted to assert identities, but
  this failure mode is worth checking during rollout.

### MCP endpoint (#54, #66, #120)

- `POST /mcp` is a transport adapter over the Agent API: it authenticates the
  same capability token, filters `tools/list` by that token's capabilities, and
  forwards each tool call with that token to the local Agent API (the loopback
  port, or the same Unix socket the request arrived on). It adds no permission
  of its own and has no approval, publish, scheduling, settings or
  source-expansion tool.
- **Token sources:** persistent opaque bearer tokens in `agent_tokens`
  (`kind='bearer'`, migration V10), capability URLs (`kind='url'`, migration
  V12) and the environment map `IGPLAN_AGENT_TOKEN[S]` (resolved first, kept
  for compatibility). A bearer token is 32 random bytes behind a fixed prefix;
  the plaintext is shown once at creation/rotation and never persisted. A
  capability URL secret (`agurl_` + 32-byte HMAC-SHA256 of the row id) is
  derived from a 32-byte private key at `<dataDir>/keys/agent-url.key` (keys
  dir 0700, file 0600 or stricter, owner-only, no symlinks, atomically
  published on first use). Its secret can therefore be copied repeatedly from
  `igplan agent connect list|show`, while SQLite stores **only**
  `hashAgentToken(secret)` - neither the secret nor the HMAC key is in the
  database. A missing, corrupt or too-open key fails closed when displaying
  links (no silent key creation and no silent chmod); already-copied URLs keep
  authenticating by hash until revoked or expired, and revocation stays
  available by row id. Both kinds are looked up by hash and re-checked with a
  constant-time comparison; revocation and expiry are evaluated on every
  request (no cache), so they act immediately without a restart; the row id is
  the non-secret identity used by listings and the audit trail.
- **Credential forms and precedence:** on `/mcp` and the Agent API
  (`/api/v1/*?access=…`), `Authorization: Bearer` takes precedence whenever the
  header is present; only when no Authorization header exists is
  `?access=<secret>` read from the request URL query. An invalid Bearer never
  falls back to a valid `access`. MCP additionally enforces `McpGuard`,
  `auditToolCall` (with the row id, never the secret) and one constant `401` for missing,
  unknown, expired or revoked credentials. The `access` query value in a
  capability URL **is a credential**: the reverse proxy must delete `access`
  from `request>uri` query *and* `request>headers>Referer` in access logs (the
  companion planner Caddy config uses `format filter`), otherwise copied URLs
  leak into plaintext logs.
- **Cookie chain excluded:** neither `Authorization` nor `?access` accepts a
  browser session. A browser cookie (`igplan_session`) or the UI
  `x-session-token` header never authenticates MCP, even alongside an invalid
  bearer; the human session and the agent client stay separate.
- **Throttling and brute-force lockout (in memory, bounded):** 60
  authenticated requests per minute per token answer `429` with
  `Retry-After`; 10 invalid credentials from one source address within 5
  minutes block that address for 5 minutes. The source check runs before the
  credential lookup, so a blocked source receives the same `429` for valid and
  invalid tokens. A successful credential does **not** clear the failure
  history - failures age out with the 5-minute window - so a caller holding one
  valid token cannot interleave bad guesses with successes and never reach the
  limit (#80). The source is the TCP peer - normalized so the whole
  `127.0.0.0/8` (all loopback per RFC 1122), `::1` in every written form and
  IPv4-mapped/compatible/translated loopback forms are one bucket - and never a
  forwarded header. Over a Unix socket there is no peer address, so every
  socket client shares the `unknown` source bucket; behind the #51 reverse
  proxy every MCP client shares the proxy's loopback bucket. One client with
  invalid credentials can therefore lock out all MCP clients; when the block
  expires, the counter starts over and `failureLimit` new failures re-block it
  immediately, so an ongoing flood keeps the lockout alive. That over-throttling is deliberate - the transport exposes no per-client identity
  and the source check must stay before the credential lookup (a forwarded
  header must never select or reset a bucket); outside a block, authenticated
  clients are still separated by the per-token limit. Both maps evict their
  oldest entry, so a flood cannot grow memory. A restart clears the counters -
  this is abuse control, not authorization, and the availability trade-off is
  accepted for a loopback/local-first deployment.
- **Audit:** every `tools/call` that reaches dispatch appends exactly one
  `audit_events` row (allowed/denied/failed) with the acting token id, tool
  name, required capability and ok/error. Requests rejected before dispatch -
  missing or invalid bearer/`access`, a blocked source, a throttled token,
  malformed JSON-RPC - are not audited by the MCP endpoint (the same rule as
  #53: rejections before routing are not audited). Arguments, captions, file
  names, tool output and credential values never reach it.
- **`last_used_at`:** updated on successful use, at most once per minute per
  token (the throttle map is bounded too), never a write per request.
- The endpoint accepts no server-initiated stream and keeps no per-client
  state beyond the request, so it works behind the #51 proxy without a session
  store. `Origin`, when present, must match the effective origin.
- **Residual limits:** a bearer token or capability URL is a secret - anyone who
  obtains it has its capabilities until revocation; the hash protects against
  plaintext disclosure of a copied database, not against code execution as the
  same OS user; throttling is per server process, not global across replicas.
  A capability URL travels in the query string, so TLS termination and any
  proxy/reverse proxy log must redact `access` (see above); losing the local
  HMAC key removes the ability to re-display copied URLs but does not revoke
  them.

### Upload from another device (#52)

- `POST /api/v1/assets/upload` accepts a human session (cookie or
  `x-session-token` header, Origin check and, for cookie-authenticated calls,
  the per-session CSRF token - an `x-session-token` caller is exempt as
  elsewhere) or an agent credential carrying `asset:upload` (#121; Bearer or
  `?access=` capability URL, same capability resolution and guards as the rest
  of the Agent API). The response to an agent carries only opaque `assetId`,
  `classification` and a generic `reasonCode` - never client filenames or
  paths. Uploading does not create, confirm or approve a draft.
- The body is streamed to a private temporary file under the staging directory
  with a hard size cap (8 MiB by default; `serve --upload-max-bytes` /
  `IGPLAN_UPLOAD_MAX_BYTES`) and a JPEG magic check; the temporary file is
  removed on every path. Over-limit bodies are drained and discarded rather
  than buffered.
- The client name is reduced to its last path segment and used only as policy
  metadata and register text. No client string ever becomes a filesystem path;
  the temporary path is generated by the server.
- After the stream, the normal ingest pipeline runs (filename rules,
  classification gate, embedded labels, sanitizing). Only an accepted
  green/yellow decision registers an asset; red, unknown, malformed or
  oversized input leaves no asset and no derivative.
- The optional `x-idempotency-key` header is the SHA-256 of the body
  (`sha256-<64 lowercase hex>`), verified against the streamed bytes before
  ingest: a malformed or mismatching key is a 400 and nothing is stored. It is
  a retry aid only and never persisted; when the stored content hash (for
  uploads the sha256 of the sanitized derivative) matches an already registered
  green/yellow asset on the upload volume, that asset is returned (200) instead
  of a second ingest. A red name is decided before the body is hashed. Without
  the header the behavior is unchanged.
- Uploaded assets are bound to a synthetic `Upload` volume identity and have no
  source path. Their stored content hash is the sha256 of the sanitized
  derivative; a later revalidation reads only that file inside the private
  media directory and reports unchanged, `derivative_changed` or
  `derivative_unreadable`. No client path or mounted volume is involved. The
  directory itself must resolve to the expected place (no symlink), exactly one
  `.jpg` may exist, and the file is checked and read through one fd
  (`fstat` + `read`), so a swap between check and read cannot win.
- Revalidating an accepted (green/yellow) upload also runs the policy plugin
  on the stored original name (the sanitized derivative carries no labels).
  Only a red result changes the classification: it is recorded and blocks
  preview/export/publish, while the derivative is kept because it is the only
  copy. Any non-red result - including yellow and the default hold - keeps the
  accepted classification, but its current policy version is stored: the
  approval gate compares the stored asset version with the current plugin
  version, so without that refresh a draft with the upload would stay
  `stale_policy` forever. A plugin failure is a hold, never a pass.
- A held upload with an intact derivative recovers its last non-hold decision
  from the private asset history; without history the policy plugin runs again
  on the original name and the derivative's labels. Recovery follows the
  strictness order (`red` > `unknown` > `yellow` > `green`): a historical entry
  is restored only when it is strictly stricter than the current plugin
  decision, otherwise the current decision wins - so a hold stays a hold, a
  current yellow is never downgraded to a historical green, and red always
  wins. On a tie the current reason and policy version win; a restored legacy
  row without a reason is reported as `history_restored`.
- **Legacy upload hashes (one-time repair):** uploads registered before this
  scheme stored the hash of the original bytes. `ingest repair-uploads
  [--dry-run]` is a human-only CLI command that recomputes the hash from the
  single archived derivative and stores it (trust-on-first-use). It processes
  every upload asset, held ones included, and cannot distinguish a legacy hash
  from a manipulated derivative: it is a deliberate one-time trust decision
  for pre-existing uploads, never a way to silence a hold you do not
  understand.

### Published media thumbnails (#102)

- **Deliberate rule exception:** the profile preview shows the images of
  already published media from the local archive. The bytes are fetched from
  Instagram's CDN - the URL comes from the Graph API for the connected
  account - and cached under `<dataDir>/media-cache/`. Local-first remains the
  operating rule: the archive, the UI and every other asset stay local, no
  host other than Instagram/Meta's CDN is contacted, and nothing is written
  into the repository.
- **Only known media:** `GET /api/v1/archive/media/:id/thumbnail` is a
  human-session, viewer-readable route. It answers 404 unless the id exists in
  `instagram_media`; the graph is never asked for an arbitrary id. Media ids
  are numeric (`^[0-9]{1,64}$`) before they become a cache path, so no id can
  escape the cache directory.
- **Narrow transfer:** the CDN URL must be `https` on `cdninstagram.com` /
  `fbcdn.net` (exact suffix check, no redirects), the request has a 15s
  timeout and an 8 MiB cap (declared and actual size, enforced while
  streaming), and only sniffed JPEG/PNG/WebP bytes are written. Cached files
  are 0600 in a 0700 directory, written via a temporary file and rename; a
  cached file is reused without any network call.
- **Bounded cache:** at most 256 MiB in total (oldest files by mtime are
  evicted, never the file just written), so a long-lived archive cannot fill
  the disk. Failures are remembered per media id for one minute instead of
  hammering the Graph API on every render; a success stays cached for an hour
  (`Cache-Control: private, max-age=3600` on the route).
- **Bounded preview:** the profile projection shows at most 12 published
  archive items **per account** (the filter is applied before the limit), so a
  busy account cannot push another account out of the preview.
- **No secrets, no errors:** the access token stays in the Graph client
  header, never in a URL or the page. Every failure (missing credential,
  permission, network, oversized or foreign content) degrades to "no
  thumbnail" and a placeholder - no raw Graph error reaches the browser.
- **Read-only:** the route writes only the local cache file, never a draft,
  job, target or Instagram state. Approval, publishing and scheduling
  execution are unchanged terminal actions.

### A malicious or prompt-injected agent

- Cannot expand sources, read original paths/names, access the SQLite/private
  mapping, approve, publish, change settings or call human-only endpoints.
- Comment/caption text is data; never executed as shell commands. A command
  embedded in an image description or extra folder cannot expand permissions.
- Agent API allows only field-level suggestions against a known revision,
  comments, reads of allowed sanitized previews and (with `draft:propose`)
  draft proposals that a human must confirm. `PATCH` is reserved for the human
  UI session; capability separation is server-side, not just UI. A proposal is
  not a draft: the agent cannot confirm it, and no approval or publish job can
  reference it.
- Local API binds loopback, checks `Host` and `Origin`, uses per-session
  capability tokens, validates input and only serves restricted media IDs.

### A new/renamed/red image discovered later

- Filename checks run first (case-insensitive, Unicode-normalized, full
  basename, hyphen variants, multiple extensions); embedded metadata is read
  only by the trusted checker using the stored classification config. The
  filename convention is German (`-Rot`, `-Gelb`), the Lightroom XMP label is
  English (`Red`, `Yellow`); both map to the same classes. Red wins over
  anything; unknown/damaged metadata and unmarked images under the hold stay
  private as unknown.
- A classification change never leaves an old decision silently valid:
  approvals store and verify the full policy version (`<semantics>:<config
  hash>@hold|open`) against the current settings, so `classification set`/
  `hold-unlabeled` and a matcher-semantics upgrade make older decisions stale
  and block them. `run-due --volume-root` re-evaluates the assets only when
  verification would otherwise refuse an approval, and `ingest revalidate`
  refreshes one asset. Legacy decisions without a comparable version are stale
  as well and heal through the same revalidation. A source that is merely
  unavailable (ejected volume, unreadable file) skips the pass instead of
  failing the job.
- State is revalidated when a file changes, a volume is ejected/reconnected, a
  draft reopens, and before AI hand-off, export, scheduling and publishing.
- After a later block: remove source from allowed view, invalidate/remove
  contact sheets/previews/copies, revoke active URLs, stop the affected post
  for rework; unrelated jobs may continue.
- Limits stated honestly: a fully removed marker in a renamed foreign copy
  cannot always be reconstructed; known provenance keeps the restriction.

### A public website feed

- Feed XML and HTML are untrusted data: they are parsed, never executed; tags
  are stripped, text is capped, and only http(s) media URLs are kept as
  references. The fetch has a timeout, a byte cap and a robots.txt check.
- The fetch uses no Meta credentials and no agent token. It writes snapshots
  and, only when local archive media already exists, a #55 proposal that a
  human must still confirm.
- A post is keyed by its canonical URL (or guid), so a re-fetch updates
  instead of duplicating and an unchanged post is never proposed twice.
- Media URLs are references, not downloads: images enter the archive through
  the normal policy-checked ingest or upload path, never by trusting the site.

### Yellow/sensitive motifs

- One yellow image makes the whole post sensitive: no person names, handles,
  person tags, co-authors, identifying locations, revealing links/hashtags in
  any public field.
- Advisory automated naming check plus **mandatory manual confirmation** and
  private final visual review (captions, watermarks, faces, tattoos,
  reflections). AI processing of the image requires a separate explicit
  permission.

### Human approval bypass

- A browser button reachable by automation is not sufficient. Approval is a
  private host action bound to exact revision, media hashes, account, texts,
  people and schedule; any change invalidates it. On macOS, a user-presence
  protected signing key or a separately started private process proves the
  human action. If the target OS cannot provide a strong boundary, the
  limitation is documented and the fallback requires a separate process.
- Implemented in #20: approval, private preview, export and stop-all are
  **CLI-only in the private host terminal** (`igplan approve`,
  `igplan approval-preview`, `igplan export`, `igplan stop-all`). The loopback
  HTTP API intentionally has **no** approve/export/approval-preview/stop-all
  routes: only the read-only `GET /api/v1/operator` overview remains. The
  loopback session token identifies the local UI session and is **not** an
  approval credential; an agent can omit its bearer token and present the UI
  session token, so no dangerous action may hang off that session. There is no
  agent capability that can create an executable approval.
- The terminal CLI signs a canonical payload (fixed key order, exact stored
  bytes) with an Ed25519 key under `<dataDir>/keys/` (directory 0700, private
  PKCS8 PEM owner-only and owned by the current user, public SPKI PEM 0644).
  This file check applies to the **file signer**; the Keychain signer keeps no
  private key file once migrated (its item is protected by the OS dialog), and
  its one-time migration read of the plain key uses the same checked reader, so
  a too-open key is refused before it is imported and deleted. The key is
  opened with `O_NOFOLLOW`/`O_NONBLOCK` and checked with `fstat` on that
  descriptor, so a symlink, a FIFO or a path swap between check and read cannot
  redirect or block it. The check reads POSIX mode bits: an ACL (macOS extended
  ACLs in particular) can grant additional read access without changing the
  mode - a deliberate, documented limit. On macOS the Keychain signer is the
  alternative when the file must not be readable by other identities. A key
  file with a foreign owner or group/other access is
  refused with a constant error instead of being silently chmodded - on macOS
  too, deliberately: a too-open key may already have been copied, so
  tightening it silently would hide the exposure (use the Keychain on macOS
  when the file path is unwanted). The first write is atomic and never
  replaces an existing key; a concurrent first start loads the winner's key
  instead of failing. A missing key with a recorded signer - the current pair
  or any per-fingerprint archive - fails closed rather than minting a new
  identity. On non-macOS hosts this file key is the default signer (#69). The
  publish pipeline re-verifies the
  signature and re-binds revision, caption, alt texts, confirmed people,
  format, sanitized media hashes/order, account, schedule (re-derived from the
  current draft) and policy versions **before** acquiring a lease or making any
  network call.
- Implemented boundary and its **limitation**: by default the Ed25519 key file
  is a host-file boundary. The loopback session token only identifies the
  local UI session; a plain UI boolean or agent JSON is never accepted. A
  process running as the operator with filesystem access to the private data
  directory could read the key file and sign. On macOS,
  `IGPLAN_APPROVAL_KEYCHAIN=1` opts into migrating the key into a login
  Keychain item (namespaced per data directory) with an ACL that trusts no
  readable app (`-T ""`), so every read shows the OS confirmation dialog. A
  public marker then makes the item authoritative: a missing item fails
  closed, and an item without its marker is refused rather than adopted, so
  neither deleting the marker nor unsetting the flag silently downgrades.
  This is an OS-mediated authorization, not a guarantee that biometrics were
  used: "Always allow" can make `/usr/bin/security` permanently trusted, after
  which later reads are silent; the PEM is in `-w` argv while the child runs;
  a same-principal attacker can pre-seed before the first migration or delete
  both marker and item. Recovery after losing the item (new Mac, backup
  restore): remove `keys/approval.keychain`, then run once with
  `IGPLAN_APPROVAL_KEYCHAIN=1` to migrate again. Secure Enclave/Touch ID needs
  an Apple Developer provisioning profile and remains open (#31). Do not claim
  a strong OS boundary until that runtime proof exists.
- The signing boundary is platform-neutral (`src/approval/signer.ts`): a
  signer reports its kind, `kind:fingerprint` label and capabilities
  (`userPresence`, `exportable`). The file signer reports
  `userPresence: false` and `exportable: true`. `userPresence: true` means the
  OS authorizes access to the key (the macOS `keychain-prompt` signer, where
  the dialog appears once per key load, not per signature; Secure Enclave
  would be per signature). Login-session stores such as Secret Service or
  DPAPI report `false` because they protect against other users, not against
  an automated process in the operator's session.
  Publish-time verification reads only public keys (`keys/<fingerprint>.pub.pem`
  archive, then `keys/approval.pub.pem`), never the private key, and requires
  the stored label to equal the label recorded beside the key (legacy installs
  without that file are treated as `local-key`), so a relabelled row cannot
  claim an OS boundary and a signer switch keeps old approvals verifiable. Existing
  `local-key:` approvals remain valid.
- CLI action wording is explicit: `igplan approve` means "Jetzt veröffentlichen"
  (signed approval plus a due job), `--schedule-local <iso>` means
  "Terminieren für <local>" (a `scheduled` job), and `--export-only` means
  "Nur exportieren" (exportDraft only, no approval and no job). Approval does
  not send bytes; sending happens in the scheduler/runner process (#21), which
  repeats verification. A story with `manualFinish` is parked in
  `manual_finish` before any tunnel/Graph call so stickers can be inserted by
  a human; other formats store the flag but ignore it.

### Token leakage or expiry

- Implemented (#9, mock-tested): on macOS per-account OAuth tokens are
  generic-password items in the login Keychain under service
  `com.all-the-rest.instagram-planer`, one item per account id; on other hosts
  the encrypted file store below holds them. `src/accounts/token-store.ts`
  talks to `security` through `execFile` argument arrays (no shell, no `-A`,
  errors are constant strings). Non-secret metadata lives separately in DB
  settings under `token.meta.<accountId>`; tokens are never printed, logged or
  returned by the CLI/API. Refresh is proactive (<7 days left) and login-path
  specific: Instagram Login uses `ig_refresh_token` only for tokens ≥24h old,
  unexpired and correctly scoped; Unified Login/BISU tokens are never refreshed
  by this tool. Locked/revoked/expired/missing tokens give an actionable state.
- **Documented argv limitation:** headless `security add-generic-password` has
  no reliable password-from-stdin mode, so the secret is passed as `-w <value>`
  and is briefly visible in the process list. This is a real residual risk, not
  a claim of "no secrets in arguments"; a dedicated Keychain API helper or
  Secure Enclave path is future work. `-A` is never used.
- A LaunchAgent may face a locked keychain: `status()` queries the default
  keychain explicitly, and a lock produces a `locked` state with
  "keychain locked: unlock or reconnect" instead of a silent publish-time
  failure. The unlock/reconnect remains a user action on the Mac.
- **Non-macOS hosts (#69):** with `IGPLAN_TOKEN_KEY_FILE`, a 32-byte
  operator-managed master key outside the data directory enables
  `EncryptedFileTokenStore`: one file per account named
  `token-<sha256(accountId)>.json`, AES-256-GCM with a fresh 12-byte nonce and
  16-byte tag per write, the account id as AAD, 0600 in the 0700 data
  directory, an fsynced temporary file plus rename (directory fsync
  afterwards) and a pure `status()` probe that never creates or chmods. The key
  location is compared by physical path, so a symlink into the data directory
  is refused; the key itself is opened with `O_NOFOLLOW` (and `O_NONBLOCK`), so
  **any** final symlink is refused, including an external one that points at a
  correctly-moded key. Deployments whose secret-manager mount exposes the key
  as a symlink therefore see the store as `unsupported`: point
  `IGPLAN_TOKEN_KEY_FILE` at the real file or bind-mount it. The key file must
  belong to the current user and be accessible only by the owner (0600 or
  stricter, e.g. 0400), otherwise the store fails closed. A
  missing/short/too-open key, unknown envelope version or algorithm, wrong key
  or a flipped ciphertext/tag byte all become the same constant `unavailable`
  error - no plaintext fallback and no automatic key generation. Honest limit:
  this protects tokens at rest (stolen disk, backup, copied file) and binds a
  token file to its account; it is not a boundary against code execution in
  the app process and not against any other process of the same OS user -
  including the agent shell or an OpenCode subprocess - which can read the key
  file and the token files with the user's permissions, nor against a
  compromised operator account. On the same machine the key separates
  copies/backups, not a same-user attacker. Without the variable the store
  stays `unsupported`.
- **Scheduler env file (#82):** `~/.config/instagram-planer/scheduler.env`
  holds the Meta access token for the Linux triggers. It is not sourced by a
  shell: the CLI reads it with `--scheduler-env-file` as plain `KEY=value` (literal
  values, no expansion/quotes/inline comments), so systemd and cron use the
  same format. The app opens it once, checks owner and mode with `fstat`
  (owner-only, 0600 or stricter) and refuses it with a constant error
  otherwise - a group/world-readable file is never trusted as a token source.
  This is still a file boundary: a process of the same OS user can read it.

### Stop control

A single "stop publishing" command locks all not-yet-sent jobs, aborts tunnel
connections/reconnects, invalidates image IDs, terminates the image listener/
child process and closes only this tool's routes. Originals, album contents and
already published posts are untouched.

Implemented in #20 as the CLI-only `igplan stop-all` command (no HTTP route and
no browser button): jobs in `approved`/`scheduled`/`publishing`/
`status_unknown` become terminal `stopped` with their leases cleared in one
transaction, and publish targets are parked beside them – unsent ones become
`cancelled`, a target that was publishing becomes `needs_reconcile` (unknown
external outcome) and is never touched again by stop-all. Every image session
in that process is stopped first (ids dropped, reconnect aborted,
listener/child killed), so an error while parking rows can never leave routes
open. Stopped jobs cannot be resumed or reconciled. The CLI only changes the database; it has no live sessions, so it
cannot close a running server's routes. Approvals and published rows remain as
records.

## Rights, accreditation, embargo and external processing (#27)

Colour is not permission: a green image with unknown rights is held locally.
Rights decisions are append-only (`rights_decisions`, migration V3) and tracked
per asset and per article/series independently of red/yellow/green. Only the
latest **confirmed** decision is effective; external scripts and mounts may
insert `proposed` rows only, and a human must confirm them in the trusted host
layer. Proposals and rejections never reach an export, approval or publish
gate. A public website appearance is not Instagram or AI permission: the
Instagram, AI and external-processing flags are separate.

- Unknown rights block export, approval and Instagram publishing for every use
  case; denied/restricted rights, a future embargo and missing flags block too.
- Instagram upload is external processing, so `externalProcessing` must be
  `allowed` there (and for AI); `unknown` fails closed. A local export writes
  files only and does not require it — posting is a later manual step.
- The publish pipeline re-evaluates rights at run time before any graph, quota
  or tunnel call, so a later denial blocks an already approved job with zero
  external calls. Approval binds a signed `rightsAcknowledged` boolean; it only
  documents that the operator cleared unknown rights externally and never
  overrides a recorded denial, restriction, embargo or flag.

### Operator consent before consequential changes

Six actions require explicit operator consent and are enumerated for the
operator guide (#23): `link_meta_account`, `start_tunnel`,
`first_external_transfer`, `mount_source`, `change_os_permissions` and
`create_recurring_cost`. `requireConsent` persists a grant in the private
settings store only after a stored grant, `--yes`, or an interactive `y` answer;
otherwise it throws `AppError(policy)` in a non-interactive context. The CLI
`igplan consent list|grant <action>|revoke <action>` manages these grants.
`igplan run-due` requires both `start_tunnel` and `first_external_transfer`
consent when Meta credentials are present (checked before any Graph client is
created). The agent-accessible `POST /api/v1/archive/sync` route checks
`first_external_transfer` before touching the Graph client and returns 403 until
the operator grants it. `igplan serve` never starts a tunnel or transfers
archive data. An agent or imported script cannot grant consent by itself.
`mount_source`, `change_os_permissions` and `create_recurring_cost` have no call
sites yet; they will be enforced at the respective CLI/UI boundaries when those
features exist (operator guide, #23).

## Non-goals / irreducible limits

- Already transmitted or scraped image bytes cannot be made invisible
  retroactively.
- A public old Instagram post does not lift today's red block; the tool notes
  it privately and does not delete it automatically.
- No face recognition or biometric identity; no claim of full anonymity for
  yellow motifs.
- No hosted multi-tenant isolation; the tool is single-tenant and, with the
  opt-in proxy mode, multi-user with per-request roles (#53).
- Preview safe areas are approximations, not guaranteed organic reach masks.

## Security invariants and their evidence

Each invariant is either covered by an automated test now or tracked by the
named issue for the stage that can prove it.

| ID | Invariant | Evidence |
| --- | --- | --- |
| I1 | A red filename is blocked before metadata read, decoding, hashing, thumbnailing or model call. | `tests/policy.test.ts` (metadata getter not called), `tests/ingest.test.ts` |
| I2 | Red wins over any other marker, in any field combination. | `tests/policy.test.ts` |
| I3 | Damaged metadata, unknown provenance, an unreadable source or an unmarked image under the classification hold is held as unknown (fail closed). | `tests/policy.test.ts`, `tests/ingest.test.ts`, `tests/classification.test.ts` |
| I4 | An agent-supplied `allowed=true`/approval boolean is ignored by the gate. | `tests/policy.test.ts` |
| I5 | Yellow needs a human confirmation bound to draft revision and every yellow asset version. | `tests/policy.test.ts`, `tests/approval.test.ts`, `tests/publish.test.ts` |
| I6 | A yellow post carries no person tags, handles or collaborators; conflicts stop instead of renaming. | `tests/policy.test.ts` |
| I7 | The control/preview/agent API is never routed through OpenTunnel; only a separate per-job image listener and the one-shot OAuth callback (interactive connect, fixed path, exact Host allowlist, constant-time state) are. | #18 (transport tests), `tests/accounts.test.ts` |
| I8 | `Host`, forwarding headers and local peer are never trusted as authentication. | `tests/server.test.ts` (Host check), `tests/unix-socket.test.ts` (socket peer, trust only with `--trust-proxy`); #18 |
| I9 | The image listener serves only registered opaque IDs, GET/HEAD, approved JPEG bytes, and dies with the job. | #18, `tests/approval.test.ts` (stop-all closes sessions) |
| I10 | Tokens/secrets never appear in frontend, process arguments, chat, logs or Git. | #9 (OAuth tests + secret scan) |
| I11 | The agent cannot create an executable approval; approval is bound to the exact revision/hashes/account/schedule. | `tests/approval.test.ts`, `tests/publish.test.ts` |
| I12 | Order is never identity: reordering preserves alt text, tags and comments. | `tests/store.test.ts` |
| I13 | Stale revisions are rejected, never silently merged over a human edit. | `tests/store.test.ts`, `tests/approval.test.ts` |
| I14 | "Stop publishing" locks all unsent jobs and closes only this tool's image routes. | `tests/approval.test.ts` |
| I15 | Once a later red/unknown finding is recorded, it revokes derivatives and blocks the post; active media URLs are torn down by the operator's `stop-all`. Detection before every publish is #33: `run-due --volume-root <r>` revalidates each draft image before any graph call or tunnel session. | `tests/acceptance-a.test.ts` (source revalidation via `ingest revalidate`), `tests/publish.test.ts` and `tests/target-publish.test.ts` (red/ejected after approval, zero graph calls); active URL teardown via `stop-all` (#18) |
| I16 | The darwin image child cannot read files outside its granted source dirs: no `$HOME`, Keychain or token access, even though it runs as the operator. | `tests/transport.test.ts` darwin canary + transport tests (macOS 27, #3); Keychain/trust mach services explicitly denied and runtime-proven by the keychain canary (#30, App Sandbox rejected) |
| I17 | The human role is resolved per request from the proxy groups, never stored in the session; a demoted subject loses access on the next request, a viewer cannot mutate, and an editor cannot reach operator-only routes. Mutations are audited append-only without secrets. | `tests/roles-audit.test.ts` (demotion, viewer 403, editor 403 on OAuth, audit contents/redaction); `tests/proxy-access.test.ts` |
| I18 | MCP accepts only `Authorization: Bearer` or `?access=<secret>` (never a cookie/UI session; Bearer takes precedence with no fallback); stored tokens and derived capability URL secrets are hash-only, with the URL HMAC key kept owner-only outside SQLite; revocation/expiry apply on the next request; throttling/lockout are bounded and a success cannot reset the failure count; every dispatched `tools/call` is audited without arguments, secrets or content; the proxy deletes `access` from access logs. | `tests/mcp-tokens.test.ts`, `tests/agent-connect.test.ts`, `tests/agent-tokens.test.ts`, `tests/mcp.test.ts`, `conf/60-planner.caddy` (companion caddyfile repo) |
| I19 | On Linux with bwrap the image child receives no host environment beyond `PWD=/` (bwrap `--clearenv`), no `IGPLAN_*` or canary values, no writable host path, a mask over every existing standard host path with only the node/entry directories rebound read-only, and an explicit mask over the private data directory. | `tests/sandbox.test.ts` (constructed arguments), `tests/transport.test.ts` (stderr warning, spawned environment) |

### Acceptance A-D coverage (reviewed 2026-12-17)

Each acceptance criterion was checked against the attacker stories and invariants
above; no new gap beyond the tracked issues was found.

| Acceptance | Security-relevant part | Covered by |
| --- | --- | --- |
| A (suite A, #6) | red/yellow/unknown never read, decoded or thumbnailed; private-name handling; held unlabeled image; volume eject; re-export after scheduling; forged approval/unassigned ID/arbitrary path | I1-I3, I6, I8-I11, I15; `tests/acceptance-a.test.ts` (A1–A10 automated, A11 manual, see docs/acceptance.md) |
| B (B1-B8) | archive provenance and decisions survive re-import/moves; no duplicate after own publish | "Local app ↔ Meta API" boundary, I12, I13 |
| C (C1-C10) | agent suggestions preserve human edits; order is never identity; browser automation cannot approve; no credentials means local-only approval; publish once on partial success; export leaks no names/paths/tokens | I5, I10-I14 |
| D (D1-D6) | no public route outside a due job; only opaque IDs/methods; invalidation on success/abort/deadline/sleep/restart; first real run is a separate consent | I7-I9; D6 is a manual prerequisite in `docs/acceptance.md` |

## macOS process isolation (design; sandbox-exec verified)

Code runs in the user's normal Mac session, so the image child is the only
component whose compromise could be reached from the internet. Goal: the child
must not be able to read the user's files, Keychain, tokens or control state.

Options, strongest practical first:

1. **App Sandbox entitlements** for a minimal helper app/executable: no file
   access except inherited pipes, no network (the tunnel client stays in the
   parent), no Keychain access. Requires an app bundle/launchd Mach service and
   code signing; genuinely restrictive but the most setup.
2. **Dedicated low-privilege user + launchd job**: the child runs as a
   separate macOS user with no access to the operator's home, Keychain or
   volumes; IPC via a pre-opened socketpair/pipe.
3. **`sandbox-exec`**: simplest to prototype but deprecated/unsupported. It
   is kept as the boundary after App Sandbox was rejected for Keychain
   exposure (#30, see below); deprecation is the documented residual risk.
4. **VM/container for the child**: strong but heavyweight; not the default.

Design directive: the child receives only in-memory approved JPEG buffers over
a pipe, binds an ephemeral loopback port, runs the tunnel SDK? No - the tunnel
connection should be owned by the parent (which holds the profile), with only
the image port routed. The child must never see the tunnel token or Meta
tokens. The exact macOS mechanism was evaluated on the target Mac (#30):
App Sandbox (option 1) was rejected for Keychain exposure, so the verified
`sandbox-exec` profile stays with explicit Keychain/trust denies (see below).
On Linux CI we can only test the application-level boundary.

- **Verified on macOS 27 (#3, 2026-12-17):** the `sandbox-exec` profile starts
  the child, serves loopback and cannot read a canary file in `$HOME`
  (`tests/transport.test.ts`; `pnpm check`: 313 tests, 312 pass, 0 fail,
  1 skipped). `sandbox-exec` is the accepted boundary despite its
  deprecation (residual risk documented below, #30); the approval boundary's
  user-presence key is #31.
- **App Sandbox evaluated and rejected as the sole boundary (#30,
  2026-12-19, macOS 27.2.1/arm64; host-observed, no repo fixture):** a minimal
  signed helper bundle
  (`com.apple.security.app-sandbox`, `network.server`, read-only temporary
  exceptions for the node install and the source dirs) was built and run. It
  confines the filesystem (`$HOME` canary read denied, project sources
  readable, loopback server reachable from the parent), but a probe could
  still read a generic-password item from the login Keychain. Adding
  `keychain-access-groups` without a team-signed provisioning profile makes
  the process die at exec. App Sandbox therefore does not meet the Keychain
  criterion here.
- **Decision (#30):** keep `sandbox-exec` as the mechanism and narrow it
  further: `com.apple.securityd`, `com.apple.securityd.xpc`,
  `com.apple.trustd`, `com.apple.trustd.agent` and `com.apple.SecurityServer`
  are explicitly denied after the broad `mach-lookup` grant (SBPL is
  last-match-wins, so the denies are placed last). The child can only
  execute the node binary, receives no tokens, and cannot read `$HOME`
  (runtime canary). The Keychain deny is runtime-proven by the darwin
  canary: a sandboxed probe reads an item from a throwaway keychain when the
  deny lines are removed and cannot when they are present (the decisive
  service is `com.apple.SecurityServer`, manually probed; the other denies
  cover the modern Keychain/XPC paths). The probe is granted full file access and exec of
  `security` so that it isolates the IPC deny - the file boundary is the
  separate `$HOME` canary. Residual risk: `sandbox-exec` is deprecated and
  unsupported; Keychain denial rests on the IPC deny plus file restrictions;
  a dedicated low-privilege user plus launchd job (option 2) would need an
  admin-created account and remains future work. The user-presence key for
  approvals is #31.

## Linux process isolation (bubblewrap, best effort)

On Linux the image child is wrapped with [bubblewrap](https://github.com/containers/bubblewrap)
when `bwrap` is available - `IGPLAN_BWRAP` or the first executable `bwrap` on
`PATH`; there is no npm dependency. The pure builder is
`buildBubblewrapCommand` in `src/transport/sandbox.ts`:

- New mount, PID, IPC and UTS namespaces, a minimal `/dev`, a fresh `/proc`,
  a read-only bind of `/` and a tmpfs on `/tmp`. There is no writable host
  path: `/tmp` is a private tmpfs, never the host's.
- Empty tmpfs masks are mounted over the read-only root bind: `/run` (also
  covers `/var/run` via its usual symlink), `/home`, `/root`, `/mnt`,
  `/media` and `/srv` - every one that exists on the host. A mask is never
  dropped because the child lives below it. When the node binary, the entry
  module or the entry's sibling `core` source directory lies below a mask,
  only those directories are bound back read-only *after* the mask (bwrap
  applies mounts in order), never the mask root itself: a checkout below
  `/home` keeps the rest of the operator home empty. `/run` hides the
  D-Bus/systemd sockets; `/home` and `/root` hide operator homes (SSH keys,
  browser profiles, `keys/`, token stores, master keys).
- The private data directory (`--data-dir`: database, `media/`, `keys/`,
  token store) is masked explicitly when it is not already below one of the
  standard masks - for example `/data` in the shipped Docker deployment. The
  image child never needs it. The mask is applied after the read-only root
  bind and before the node/entry rebinds.
- Omitted or partial masks are never silent: `buildBubblewrapCommand`
  returns them in `WrappedCommand.warning` with path and reason, and
  `spawnImageChild` prints that on stderr.
- No capabilities (`--cap-drop ALL`), `--die-with-parent`, `--new-session`,
  a cleared environment (`--clearenv`) and only `PWD=/` set explicitly: no
  `HOME`, no `NODE_OPTIONS`, no Meta/agent token and no `IGPLAN_*` state. The
  parent already passes only `PATH` to `spawn`; bwrap keeps a `PWD` value of
  its own, so it is pinned to `/` instead of leaking the host directory.
- `--` terminates bwrap's own options before the child command, so a command
  or argument starting with `-` is never parsed as a bwrap flag.
- The network namespace is deliberately **not** unshared. The child serves the
  tunnel's upstream on `127.0.0.1:<port>` and the parent dials that port; in a
  private network namespace the child has its own (unconfigured) loopback and
  is unreachable from the parent, so image jobs would fail. The builder can
  emit `--unshare-net` for children without that loopback handoff, but the
  image child does not use it. Residual risk: a compromised child can open
  outbound connections as the operator user, and it shares loopback with the
  parent and the reverse proxy.

Honest limits:

- `--ro-bind / /` still exposes every host path outside the masks read-only.
  A compromised child can read world-readable files under `/etc`, `/var`,
  `/opt`, `/usr` and the project checkout. The private data directory is
  masked explicitly even when it lies outside the standard masks (`/data` in
  Docker), but other deployment-specific secrets outside the masks remain
  readable: the mask list is a fixed policy, not a general secret scanner.
  `/proc` is fresh and `/dev` minimal, so process and device state are not
  exposed.
- The masks do not narrow the read-only root, and the network namespace stays
  shared: a compromised child can still read what remains visible and connect
  out as the operator. Because it shares loopback with the parent, a request
  it sends to the control server looks like the reverse proxy's loopback peer
  when `--trust-proxy` is enabled - the child can forge `X-Forwarded-Host`/
  `Proto` and the proxy identity/group headers and thereby claim any
  proxy-asserted subject, including an operator role mapped from groups. The
  cleared environment blocks passing tokens via the environment; it does not
  stop reading a file that remains reachable or impersonating the proxy over
  loopback.
- bwrap needs unprivileged user namespaces (or a setuid bwrap). The shipped
  Docker container runs non-root with `cap_drop: ALL`,
  `no-new-privileges:true` and a read-only root; Docker's default seccomp
  profile blocks the user-namespace `clone`, so bwrap inside that container
  needs extra privileges (for example a relaxed seccomp/AppArmor profile) and
  is not installed in the image.
- Without `bwrap` the child runs exactly as before, unsandboxed, and
  `spawnImageChild` prints a warning on stderr naming the reason
  (`IGPLAN_CHILD_SANDBOX=off` is the deliberate, silent opt-out). Fail-closed
  was rejected as the default because the shipped Linux/Docker setup does not
  install bwrap, so every image job would fail; the warning keeps the gap
  visible. If bwrap exists but cannot start (blocked namespaces), the image
  job fails loudly instead of silently falling back. A configured
  `IGPLAN_BWRAP` whose basename is not `bwrap` is still used but reported in
  the same warning.
- The Linux sandbox is best-effort and has no runtime proof in this
  repository: the darwin canary cannot execute it and CI has no bwrap. Unit
  tests cover the constructed arguments (mask-before-rebind order, data mask,
  no writable bind, `--` terminator, `PWD`), the warnings for omitted/partial
  masks, the selection and the warning (`tests/sandbox.test.ts`,
  `tests/transport.test.ts`).

## Acceptance gate

Before any real photos are used, acceptance suite A (protection + tunnel +
separation) must pass with harmless, artificially named test files from the
real agent/user context. Real Meta/OpenTunnel interaction requires separate
consent with an uncritical own test image; a public test post needs its own
approval.
