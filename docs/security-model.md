# Security model and threat notes

**Status:** Plan — planning only; no implementation yet.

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
| Control server ↔ public tunnel | Loopback control/preview API (never routed) | Internet / OpenTunnel | Only the separate per-job image listener is routed; no path, port or header turns a public request into a local/trusted one. |
| Image listener ↔ host | Minimal child process holding only allowlisted in-memory JPEG bytes | Public URL holders, compromised tunnel path | No filesystem access, no secrets, no app logic, fixed method/ID allowlist, short enforced lifetime. |
| Local app ↔ Meta API | Private host service with OAuth tokens | Public endpoints / untrusted API responses | Official endpoints only, validated responses, no tokens in URLs/logs/frontend/args, never trust a response without status/reconciliation. |
| Eligibility plugin ↔ core | Trusted host plugin with versioned decision + reason | Agent, draft JSON, imported captions, image EXIF/text | Only decisions from the trusted checker count; agent-supplied `allowed=true` is ignored; classification is revalidated at every handoff. |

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
- The image child process must run with minimal privileges and no access to
  user home, Keychain, Meta tokens or control state. On macOS, use the
  strongest practical process sandbox/launch constraints; do not rely on
  deprecated `sandbox-exec` alone, and verify the boundary with tests.

### A malicious or prompt-injected agent

- Cannot expand sources, read original paths/names, access the SQLite/private
  mapping, approve, publish, change settings or call human-only endpoints.
- Comment/caption text is data; never executed as shell commands. A command
  embedded in an image description or extra folder cannot expand permissions.
- Agent API allows only field-level suggestions against a known revision,
  comments and reads of allowed sanitized previews. `PATCH` is reserved for the
  human UI session; capability separation is server-side, not just UI.
- Local API binds loopback, checks `Host` and `Origin`, uses per-session
  capability tokens, validates input and only serves restricted media IDs.

### A new/renamed/red image discovered later

- Filename checks run first (case-insensitive, Unicode-normalized, full
  basename, hyphen variants, multiple extensions); embedded metadata is read
  only by the trusted checker using the confirmed export profile; red wins over
  anything; unknown/damaged metadata holds privately.
- State is revalidated when a file changes, a volume is ejected/reconnected, a
  draft reopens, and before AI hand-off, export, scheduling and publishing.
- After a later block: remove source from allowed view, invalidate/remove
  contact sheets/previews/copies, revoke active URLs, stop the affected post
  for rework; unrelated jobs may continue.
- Limits stated honestly: a fully removed marker in a renamed foreign copy
  cannot always be reconstructed; known provenance keeps the restriction.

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

### Token leakage or expiry

- Planned storage: per-account OAuth tokens in macOS Keychain via `security`
  generic-password items (never in args/logs/frontend/Git; no keychain `-A`).
  Refresh is proactive according to the actual login path (Instagram Login
  60-day token refresh vs Unified Login/BISU token management). Locked/revoked/
  expired tokens give a clear reconnect state; scheduled jobs recheck token
  validity before due time.
- A LaunchAgent may face a locked keychain; handle failure explicitly and
  document a user-chosen unlock path, never silently fail during publish.

### Stop control

A single "stop publishing" command locks all not-yet-sent jobs, aborts tunnel
connections/reconnects, invalidates image IDs, terminates the image listener/
child process and closes only this tool's routes. Originals, album contents and
already published posts are untouched.

## Non-goals / irreducible limits

- Already transmitted or scraped image bytes cannot be made invisible
  retroactively.
- A public old Instagram post does not lift today's red block; the tool notes
  it privately and does not delete it automatically.
- No face recognition or biometric identity; no claim of full anonymity for
  yellow motifs.
- No hosted multi-tenant isolation; the local tool is single-operator.
- Preview safe areas are approximations, not guaranteed organic reach masks.

## Acceptance gate

Before any real photos are used, acceptance suite A (protection + tunnel +
separation) must pass with harmless, artificially named test files from the
real agent/user context. Real Meta/OpenTunnel interaction requires separate
consent with an uncritical own test image; a public test post needs its own
approval.
