# Deployment

This is the operator checklist for taking the planner live. It builds on the
[guide](guide.md) (commands), the [security model](security-model.md) (trust
boundaries) and the [architecture](architecture.md). Nothing here grants new
permissions: approval, publishing and scheduling stay terminal actions on the
Mac.

## 1. Picture

| Piece | Where | What it does |
| --- | --- | --- |
| Publisher + archive | Mac (one machine, one process) | Owns the SQLite data directory, media, the approval key and the Instagram account. Runs `serve`, the launchd scheduler and the approval CLI. |
| Web UI | same Mac, loopback listener | Served by `serve`; optional reverse proxy with forward auth makes it reachable from other devices. |
| Proxy | same Mac, loopback peer | Authentik (or equivalent) forward auth. Asserts identity and groups; terminates TLS. |
| Phones / other devices | browser only | Prepare drafts, comment, upload JPEGs. Never publish. |
| Agents | MCP or Agent API | Capability bearer tokens; propose drafts, never confirm or publish. |

SQLite stays local on the Mac (single writer, one process). The remote UI is a
client of that process, not a second instance.

## 2. Prerequisites

- macOS on the publishing Mac, Node >= 24, pnpm.
- A verified classification config (`pnpm cli classification show`; turn
  `hold-unlabeled` off only after you checked red, yellow and unmarked
  exports).
- An Instagram app with the connected account and consent for the actions you
  will use (`pnpm cli consent list`).
- A reverse proxy with forward auth that can send an identity header, a groups
  header and `X-Forwarded-Proto/Host`.

## 3. Rollout order

1. **Mac base.** Clone, `pnpm install`, `pnpm check`. Ingest the source
   locations, connect the account, run `pnpm cli check --offline`.
2. **Local UI.** `pnpm start`, open `http://127.0.0.1:<port>`, create one test
   draft, approve it in the terminal and export it without publishing.
3. **Proxy mode.** Start with the allowlist, trust and headers:

   ```sh
   pnpm cli serve --public-host planer.example --trust-proxy \
     --identity-header x-authentik-username \
     --groups-header x-authentik-groups \
     --role-map admins=operator,editors=editor
   # or: IGPLAN_PUBLIC_HOSTS=... IGPLAN_TRUST_PROXY=1 IGPLAN_ROLE_MAP=... pnpm cli serve
   ```

   The proxy must forward to `127.0.0.1:<printed port>`, overwrite (never
   append) `X-Forwarded-*`, identity and groups headers, and send at least one
   of them. A request that looks entirely local receives the local operator
   session, so do not expose the loopback port directly.
4. **Roles.** Map real directory groups. Unmapped people are read-only
   viewers. Verify with one person per role: a viewer cannot create a draft
   (403), an editor cannot open account OAuth (403). A group change applies on
   the next request; a mapping change needs a restart.
5. **Uploads from other devices.** Only if needed; the upload route uses the
   stored classification config (`classification show`) and is human-only,
   accepting JPEG only (see the guide).
6. **Agent access.** Issue capability tokens per integration in the terminal:
   `pnpm cli agent token create --name <n> --capability <c> …` stores them
   hashed in the local database and `agent token revoke <id>` cuts access
   immediately; `IGPLAN_AGENT_TOKENS` / `IGPLAN_AGENT_TOKEN` still work for
   ephemeral setups. For OpenCode register the MCP endpoint as described in
   the guide. Agents can propose drafts; confirmation is a human web action.
7. **Scheduler.** Install the launchd template from
   [scheduler.md](scheduler.md). Approval and publishing stay in the terminal:
   `pnpm cli approve`, `export`, `stop-all`.
8. **Go-live check.** See section 6.

## 4. Operations

- **Backup:** stop `serve` and the LaunchAgent, then copy the data directory
  (or `VACUUM INTO` + `media/`). Keep `keys/` private. Restore with the same
  ownership and 0700 modes and verify with `pnpm cli status` +
  `pnpm cli check --offline`.
- **Upgrade:** `git pull`, `pnpm install`, `pnpm check`, restart `serve` and the
  LaunchAgent. Migrations run on start and do not back up automatically: take
  the backup yourself before pulling the new version.
- **Rollback:** stop the new process, restore the previous checkout and the
  backed-up data directory. In-memory sessions are gone after a restart, so
  everyone re-authenticates through the proxy.
- **Revocation:** remove the person from the proxy group (next request) or
  restart `serve` (all sessions). There is no session-revoke command on
  purpose - sessions live in process memory.
- **Audit:** readable at `GET /api/v1/audit` (every role) and in the database.
  It is append-only; prune or export it manually outside the app if it grows.

## 5. Limits to communicate

- No multi-tenant isolation: one instance, one archive, one Instagram account.
- Only JPEG uploads, 8 MiB by default (`serve --upload-max-bytes` /
  `IGPLAN_UPLOAD_MAX_BYTES`), only through a human session.
- Viewers can read the audit trail and previews by design.
- The proxy is trusted to assert identities; TLS ends there.
- Approval and publishing are never available from a browser.

## 6. Go-live checklist

- [ ] `pnpm check` green on the deployed commit.
- [ ] `pnpm cli check --offline` green with the real data directory.
- [ ] Backup taken and restored once into a scratch directory.
- [ ] Proxy rejects a spoofed `X-Forwarded-*` from a non-loopback client.
- [ ] Proxy overwrites (never appends) identity and groups headers; a
      client-sent groups value does not change the resolved role.
- [ ] Viewer / editor / operator each verified against one operator-only and
      one editor-only route.
- [ ] Demotion verified: remove a test user from the editor group, next
      request is read-only.
- [ ] Audit shows allowed and denied mutations with subjects and roles.
- [ ] Approval + export work in the terminal; publishing disabled or tested
      with a private target.
- [ ] Scheduler installed and a scheduled job observed in a dry run.
- [ ] Restart clears sessions (everyone re-authenticates).
