# Design: multi-user separation for a shared instance

**Status:** In Arbeit (roles, audit trail and UI hints implemented; publisher split still a plan)

Issue: #53. This document decides the model; implementation follows in separate
issues. It builds on the opt-in reverse-proxy mode (#51) and the authenticated
upload endpoint (#52).

## 1. Problem

The app started as a single-operator tool. There is no users table, and since
#51 the human has a server-side session per proxy identity rather than one
process-wide operator session (`src/app/server.ts`, `src/app/sessions.ts`).
Without roles, every authenticated person behind an SSO proxy would inherit
full operator rights, including `POST /api/v1/accounts/oauth/start` and
the irreversible `POST /api/v1/accounts/:id/disconnect`. Approval and publishing
are already CLI-only on the Mac, but the web session can still change drafts,
confirm people, and connect or disconnect the Instagram account.

## 2. Goals and non-goals

**Goals**

- Identify each person who reaches the UI and give them an explicit role.
- Enforce roles server-side on every route, not in the UI.
- Attribute mutating actions in an append-only audit trail.
- Keep approval and publishing a human terminal action on the Mac.
- Keep one authoritative SQLite database on the Mac.

**Non-goals**

- Moving approval, signing or publishing off the Mac.
- A multi-tenant hosted service, organisation administration or billing.
- Per-user Media or token access: Meta tokens stay machine-owned.
- Real-time collaboration (the existing revision/ETag conflict model stays).

## 3. Deployment picture

```text
remote browser (phone/laptop)
   │  HTTPS, Authentik login
   ▼
reverse proxy + Authentik forward-auth        ← only public entry point
   │  loopback HTTP + identity headers
   ▼
UI/API instance on the Mac  ──►  SQLite (local, single writer)
   │
   ├─ media derivatives (local)
   ├─ approval key + signed approvals (local)
   └─ scheduler ──► image listener ──► OpenTunnel ──► Meta Graph API
```

- **One instance, one database.** The UI/API instance runs on the Mac that owns
  the media, the SQLite database, the Keychain, the approval key and the tunnel.
  Remote devices are clients through the proxy; they never open the database.
  SQLite on a network share is explicitly rejected (locking and corruption
  risk), which is also the reasoning behind the upload path in #52.
- **Publisher split: no.** There is no separate publisher service and no
  "publisher" web role in this design. Publishing stays the existing Mac-local
  CLI/scheduler path. The reason is concrete: a publish run needs the approved
  media bytes, the approval private key (or the Keychain prompt), the Meta
  token and an OpenTunnel, all of which live on the Mac. Splitting the UI away
  from that machine would only add a second state store without removing any of
  those dependencies.
- **Uploads.** Images from another device arrive through the authenticated
  upload endpoint (#52) into the same Mac instance, where the normal policy
  pipeline classifies them before they can enter a draft.
- **Operator note (2026-12-20).** A self-hosted single container with SQLite in
  WAL mode is acceptable; the Mac co-location is driven by media, the Keychain
  and the approval key, not by SQLite's locking.

## 4. Identity

- **Source of identity is the forward-auth proxy** (#51), not a second login in
  the app. The proxy asserts an identity and optionally groups. #51 reads it
  from one configurable header (`--identity-header`, default
  `x-authentik-username`); the deployment must point that header at a stable
  subject id (for example `x-authentik-uid`), because that value is the session
  and audit key. Headers are trusted only when the TCP peer is the loopback
  proxy and the request `Host` is on the configured public-host allowlist.
- **Session binding.** The app keeps a server-side session per person
  (`session id → subject, CSRF secret, created/last-seen`) in process memory,
  like #51: expired entries are dropped on access, entries are bounded, and a
  restart logs everyone out. The cookie carries only the opaque session id. A
  session is bound to the proxy subject at creation and never silently
  re-bound: API requests with a different subject are rejected, and the UI
  issues a fresh session for a new identity instead of reusing the old one.
- **The role is not stored as authority.** It is resolved on every request from
  the session subject and the groups the proxy asserts on that request -
  `access.groups` of the current request, never the `groups` captured in the
  session at creation (the group header is re-read each time; missing groups
  mean `viewer`) - against the current group mapping. Removing a subject from a
  group therefore takes effect on the next request instead of waiting for the
  12 h session lifetime. The mapping itself is read at server start, so changing
  the mapping needs a restart.
- **Revocation is a restart.** Sessions live only in process memory, so a
  separate CLI process cannot reach them: there is no
  `igplan sessions revoke --subject <id>` command. Stopping and starting
  `serve` drops every session and the operator re-authenticates through the
  proxy. If sessions ever become persistent, revocation must be a persisted
  epoch row checked per request - not a command that talks to nothing.
- **No header, no session.** A request through a public host without trusted
  identity headers is refused. A loopback request without a proxy keeps the
  existing single-operator session so local work and tests are unchanged.
- **Role mapping is explicit configuration**, for example
  `IGPLAN_ROLE_MAP="igplan-admins=operator,igplan-editors=editor"`; everyone
  authenticated but unmapped gets `viewer`. Unknown groups never grant a role,
  a subject in several mapped groups gets the highest mapped role, and unknown
  role names in the mapping are rejected at startup. The mapping is read at
  server start; because the role is resolved per request from the proxy's
  current groups, a *group* change applies immediately, while a *mapping*
  change needs a restart (which also clears the sessions).

## 5. Role matrix

Roles are ordered `viewer < editor < operator`. A lower role never inherits a
higher role's action.

| Action | viewer | editor | operator |
| --- | --- | --- | --- |
| List/read drafts, archive, coverage, ideas, comments, suggestions | yes | yes | yes |
| Read preview images (registered green/yellow assets) | yes | yes | yes |
| Create/delete a draft, reorder images, edit caption/alt/format/schedule | no | yes | yes |
| Add/remove people, confirm a public handle | no | yes | yes |
| Write comments, accept/discard suggestions | no | yes | yes |
| Upload an image through the authenticated endpoint (#52) | no | yes | yes |
| Confirm or reject archive links, run matching | no | yes | yes |
| Trigger archive sync (external transfer, consent-gated) | no | no | yes |
| Start/cancel OAuth, connect/disconnect the Instagram account | no | no | yes |
| Read the non-secret operator overview and account status | yes | yes | yes |
| Read the audit trail | yes | yes | yes |
| Change settings, expand sources, manage consent | no | no | yes |
| Approve, export, private preview, stop-all | *never in the web UI* | *never* | *never* |
| Publish | *never* | *never* | *never* |

The last two rows are the point of the design: they are not "operator-only"
web actions, they do not exist as HTTP routes at all. The approval key is not
reachable from any browser role.

### Agent tokens

Agent capability tokens stay a separate actor kind. They are never a human
role, never gain a role from proxy headers, and keep their existing
capability-scoped routes. An MCP adapter (#54) is only a transport over that
same model.

## 6. Trust boundary

| Boundary | Trusted side | Untrusted side | Rule |
| --- | --- | --- | --- |
| Proxy ↔ app | Loopback peer with allowlisted Host | Internet, any other client | Forwarded identity/proto/host headers count only from the loopback proxy; they are never authentication by themselves. |
| Person ↔ role | Operator-maintained group mapping | SSO user, browser | The server resolves the role from the session subject and the current request's proxy groups, never from a request body or query. |
| Web ↔ approval | Private CLI terminal on the Mac | Every browser role | No HTTP route for approve/export/stop-all; the session cookie is not an approval credential. |
| App ↔ publisher | Mac-local scheduler/runner | Remote UI | Remote users can prepare drafts; only the Mac delivers. |
| Upload ↔ archive | Policy pipeline | Uploaded bytes and client filenames | Client paths are data, never filesystem paths; red/yellow/unknown gate before storage. |

## 7. Audit trail

- Append-only table `audit_events`: `id`, `at` (UTC), `actor_kind`
  (`human`/`agent`/`system`), `actor_subject` (proxy subject for a human,
  `local` for the loopback operator, a non-secret token label or hash prefix
  for an agent), `actor_role` (`viewer`/`editor`/`operator` for a human, the
  granted capability summary for an agent, null for system), `action`,
  `target_kind`, `target_id`, `outcome`
  (`allowed`/`denied`/`failed`), `detail_json` (non-secret, e.g. revision or
  changed field names), `request_id`.
- Agent-token mutations are audited too, as `actor_kind = agent`; the token
  itself never appears, only its label or hash prefix. The local single-operator
  session is `subject = local`, `role = operator`.
- Written right after the state change for allowed mutations (the HTTP
  handlers can stream uploads or wait on the account login, so one shared
  transaction is deliberately not used); an audit-write failure is logged and
  never hides the already-sent response. Denials are written separately so a
  refused attempt is still visible.
- Never recorded: tokens, cookies, CSRF secrets, file paths, original
  filenames, image bytes, captions' full text (only field names and lengths).
- **Decided:** readable by every authenticated role (transparency), never
  editable or deletable through the app. Retention is an operator decision:
  a SQLite backup or an audit export run outside the app (CLI/SQLite). Pruning
  old rows is a manual operator action on the database file outside the app
  (documented in the operator guide); there is no in-app delete or archive
  command. The web "export" in the role matrix is the approval export, a
  different thing.
- The existing per-draft `changes` history stays; the audit trail is the
  cross-draft, per-person record.

## 8. Threat model

| Threat | Mitigation |
| --- | --- |
| Spoofed `Host`/`X-Forwarded-*` from the internet | Reject unless the peer is the loopback proxy and the host is allowlisted (#51); covered by tests. |
| Stolen session cookie | `HttpOnly`, `SameSite=Strict`, `Secure` under HTTPS, short idle/absolute lifetime, bounded store, restart-based revocation, CSRF token bound to the session. |
| CSRF against a logged-in operator | Per-session CSRF token required for cookie-authenticated mutations (in addition to Origin); custom-header agent tokens are not cookie-authenticated. |
| SSO user with a crafted role header | Role comes from the server-side group mapping of the session subject, not from a forwarded role header. |
| Proxy compromise | The proxy can impersonate any subject and therefore exercise the whole operator **web** surface: OAuth start/cancel, disconnect, settings, sync, and reading drafts, previews and the audit trail; it can also forge audit attribution. It still cannot reach approval/publishing routes (they do not exist), read Meta tokens or the approval key. Compensating controls: typed-username confirmation for irreversible account actions, the audit trail, optional step-up re-authentication, and keeping irreversible actions CLI-first where practical. Accepted residual risk: TLS terminates at the proxy. |
| Audit tampering by a web user | No write/delete route; the SQLite database file is owned by the Mac operator. |
| Malicious upload | #52: MIME/size limits, filename policy, no client paths, no partial asset. |
| Replay of an old request | Revision/ETag checks stay; audit records `request_id`. |

## 9. Storage

SQLite stays local on the Mac (`sqlite3` via Node's built-in module, WAL,
single writer). Multi-user access is serialized in one process; no network
share. If the operator later wants a second UI host, it must be a client of
this instance through the proxy, not a second database.

## 10. Phased implementation (follow-up issues)

1. **Identity and session foundation** (#51): proxy mode, per-user sessions,
   CSRF, secure cookie, host allowlist.
2. **Roles and enforcement**: role mapping, role checks on every route,
   `viewer`/`editor`/`operator`, tests proving a lower role cannot call
   operator-only routes (account OAuth, disconnect, sync, settings) and that a
   demoted subject loses operator access on the next request (role resolved,
   not stored).
3. **Audit trail**: `audit_events` migration, writer in the route layer,
   read endpoint, retention note.
4. **UI affordances**: hide or disable actions by role (defense in depth only;
   the server check is authoritative) and show the acting identity.
5. **Upload integration** (#52): remote images enter through the policy
   pipeline and appear for editor/operator roles.

Each issue is independently reviewable and must keep the default
single-operator behaviour green.

### Migration and rollout

- Everything stays behind the existing opt-in proxy mode: without
  `--public-host`/`--trust-proxy` there is one local operator session and
  today's behaviour.
- Enabling proxy mode starts with fresh in-memory sessions (a restart clears all
  of them). There is no bootstrap account: proxy sessions are created lazily on
  the first request, so the first request from any subject whose groups map to
  `operator` gets operator-level access. The role mapping must name at least one
  operator group, otherwise nobody can administer the instance remotely
  through the proxy. The separate local loopback operator session is recreated
  on demand and stays available for work at the Mac itself.
- The audit table arrives by migration with no backfill: earlier history stays
  in the per-draft change events.
- Rollback is turning proxy mode off (sessions are in memory, so a restart is
  the whole reset); drafts, media and approvals are untouched.
- The same issue that lands roles updates `docs/security-model.md` and
  `docs/architecture.md`, which still call the tool single-operator. Use
  **single-tenant, multi-user** explicitly - this design is not multi-tenant
  isolation.

## 11. Open decisions

- Exact role names for the German UI (`Betrachter`/`Redakteur`/`Betreiber`) are
  a UI wording decision, not a model change.
- Session lifetime defaults (keep the #51 defaults - 12 h absolute, 30 min
  idle - unless tuned) are fine to tune during implementation.
