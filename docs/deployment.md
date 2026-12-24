# Deployment

This is the operator checklist for taking the planner live. It builds on the
[guide](guide.md) (commands), the [security model](security-model.md) (trust
boundaries) and the [architecture](architecture.md). Nothing here grants new
permissions: approval, publishing and scheduling stay terminal actions on the
publisher host (the Mac or a Linux VPS).

## 1. Picture

| Piece | Where | What it does |
| --- | --- | --- |
| Publisher + archive | Mac or Linux VPS (one machine, one process) | Owns the SQLite data directory, media, the approval key and the Instagram account. Runs `serve`, the scheduler trigger and the approval CLI. |
| Web UI | same host, loopback listener | Served by `serve`; optional reverse proxy with forward auth makes it reachable from other devices. |
| Proxy | same host, loopback peer | Authentik (or equivalent) forward auth. Asserts identity and groups; terminates TLS. |
| Phones / other devices | browser only | Prepare drafts, comment, upload JPEGs. Never publish. |
| Agents | MCP or Agent API | Capability bearer tokens; propose drafts, never confirm or publish. |

SQLite stays local on the publisher host (single writer, one process). The
remote UI is a client of that process, not a second instance.

## 2. Prerequisites

- macOS or Linux on the publishing host, Node >= 24, pnpm. On Linux the
  encrypted token store needs `IGPLAN_TOKEN_KEY_FILE` and the scheduler runs
  as a systemd user timer or cron (see [scheduler.md](scheduler.md)). On the
  VPS the app can also run as a Docker container (see "Docker on the VPS"
  below); the token-store and scheduler rules are the same.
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
7. **Scheduler.** Install exactly one trigger from
   [scheduler.md](scheduler.md): launchd on macOS, systemd user timer or cron
   on Linux. Approval and publishing stay in the terminal:
   `pnpm cli approve`, `export`, `stop-all`.
8. **Go-live check.** See section 6.

### Linux (VPS) variant

Same order, with these differences:

- **Host:** Linux, Node >= 24, pnpm, and a systemd user session (or cron).
  `loginctl enable-linger <user>` keeps the timer running without an SSH login.
- **Token store:** set `IGPLAN_TOKEN_KEY_FILE` to a 32-byte key file outside
  the data directory (owner-only, 0600 or stricter). Without it the store
  stays `unsupported`.
- **Approval key:** non-macOS uses `<dataDir>/keys/approval.key.pem` by
  default (owner-only mode, owner-checked, never replaced automatically);
  there is no Keychain. Approval stays a human terminal action over SSH.
- **Scheduler:** copy `ops/systemd/igplan-scheduler.service` and `.timer`
  (or the cron example) and fill the placeholders; secrets live in
  `~/.config/instagram-planer/scheduler.env` (owner-only, 0600 or stricter),
  never in the unit. The unit and the cron line pass it with `--scheduler-env-file`; the
  app checks its owner/mode and reads it as plain `KEY=value`.
- **Data:** move the data directory only with a backup on the Mac and the same
  ownership/0700/0600 modes. Migrating the existing data and account is its
  own reviewed step, not part of this rollout.
- **UI:** `serve` stays on loopback; Caddy/Authentik is the loopback proxy
  peer, so no reverse tunnel is needed for the UI.

### Docker on the VPS (#69)

The container replaces the native Node install on the VPS; the Mac keeps its
native setup. Docker Engine with the Compose plugin is enough - Node and pnpm
stay inside the image.

| Path | Purpose |
| --- | --- |
| `Dockerfile`, `.dockerignore` | Multi-stage image: Node 24, non-root `igplan` (uid/gid 10001), `/api/health` healthcheck, no compile step (Node runs the TypeScript sources directly). Builds from the repo alone - no `.env` or host files. |
| `.github/workflows/image.yml` | Builds the image after a green CI run on `main` (the `latest` channel), for `v*` tags and manual dispatch; pushes to GHCR. |
| `.github/workflows/auto-deploy.yml` | Waits for a successful CI-gated `Image` run on `main` and dispatches `deploy.yml` with its exact `sha-<full commit>` tag. |
| `.github/workflows/deploy.yml` | Manual/GitHub-Actions entry point for the deploy-agent: requires an explicit `image_tag` and sends it in the OIDC POST. |
| `ops/docker/docker-compose.yml` | Host networking, data and token-key mounts, read-only root filesystem, fixed user; pulls `ghcr.io/all-the-rest/instagram-planer:${IGPLAN_IMAGE_TAG:-latest}`. |
| `ops/docker/.env.docker.example` | Template for `ops/docker/.env` (fill in on the host, never commit). |
| `ops/systemd/igplan-scheduler-docker.service` / `.timer` | Systemd trigger for `run-due` inside the container. |

**Image from GHCR (#104).** The VPS pulls the image instead of building it.
`.github/workflows/image.yml` builds the root `Dockerfile` with Buildx and
pushes to `ghcr.io/all-the-rest/instagram-planer` with `contents: read` +
`packages: write`; the only credential is the workflow's `GITHUB_TOKEN` for the
push, and no secret enters the build. It never runs for pull requests, and
`latest` is produced only through the `workflow_run` gate: when the `CI`
workflow finished successfully for a push on `main`, the image job checks out
that exact commit. A red commit therefore never moves `latest` - migrations run
on container start. `v*` tags and manual dispatches build directly: they are
deliberate operator actions and produce immutable tags, so they cannot move
`latest` either. Runs are serialized per ref (`cancel-in-progress: false`): an
in-progress push is never cancelled (no half-pushed tag set), and the last run
leaves `latest` on the newest commit.

| Image tag | Created | Use |
| --- | --- | --- |
| `sha-<full commit>` | every build | deployment tag of the auto-deploy chain (propagated via Image `run-name` -> `display_title`); exact pin/rollback |
| `latest` | green CI on `main` | default for the manual host compose; Watchtower follows it |
| `X.Y.Z`, `vX.Y.Z` | git tag `vX.Y.Z` | releases |

**Mandatory serial rollout (#117).** The chain is strictly
`CI` green -> `image.yml` publishes `sha-<full commit>` ->
`auto-deploy.yml` -> `deploy.yml` with that exact tag:

1. `ci.yml` (`CI`) runs `pnpm check` and the agent-rule budget on a push to
   `main`.
2. `image.yml` (`Image`) triggers on `workflow_run` of `CI` and runs only for
   `event == 'push'`, `head_branch == 'main'` and `conclusion == 'success'`,
   checking out `workflow_run.head_sha`. It aborts before publishing if `main`
   moved on in the meantime, then pushes `sha-<full commit>` (and `latest` for
   that CI-gated run). Its `run-name` is `images:sha-<full commit>` so the
   exact built commit survives the second `workflow_run` hop.
3. `auto-deploy.yml` triggers on `workflow_run` of `Image` and runs only for a
   successful CI-gated `main` build (`workflow_run.event == 'workflow_run'` in
   `Image`, so `v*` tag builds and manual `Image` dispatches never auto-deploy).
   It reads `display_title` (the Image run's `run-name`), validates the exact
   `images:sha-<40 hex>` form, strips the `images:` and `sha-` prefixes to get
   the commit, checks via the GitHub API that `main` still points at that exact
   commit (skips with a notice if `main` advanced in the meantime) and
   dispatches `deploy.yml` with `-f image_tag=sha-<full commit>`. The second
   hop's `head_sha` is main's tip at run creation and is never used as a tag.
4. `deploy.yml` (`Deploy`) has **no `push` trigger**: it accepts only
   `workflow_dispatch` with a **required** `image_tag`, validates it against
   the Docker tag grammar and always sends
   `{"stack":"all-the-rest_instagram-planer","image_tag":"..."}` via OIDC to
   the deploy-agent, which pins `DEPLOY_IMAGE_TAG` for the rollout.

No push-triggered deploy can roll out untested code or a missing image: the
exact tag is published before any deploy request is made. Manual
`workflow_dispatch` of `Deploy` with an explicit `image_tag` remains for
deliberate rollouts and rollbacks to an already published tag.

`IGPLAN_IMAGE_TAG` in `.env` selects the tag (`latest` by default) for the
manual host compose. The deployed stack under
`/opt/stacks/all-the-rest_instagram-planer` does not
use it: the deploy-agent always injects `DEPLOY_IMAGE_TAG` from the request's
`image_tag` (mandatory - normally the exact `sha-<full commit>` of the CI-green
build) and `ops/docker/compose.deploy.yaml` references exactly that variable,
so the deployed stack is pinned to that sha and Watchtower does not move it.
`docker compose pull && docker compose up -d` applies it (add
`--force-recreate` if Compose keeps the old container); keep a backup before
every upgrade, since migrations run on start.

- **Watchtower:** it watches running containers and pulls when the registry
  digest for their tag changes, then recreates the container with the same
  mounts and environment. With `latest` a new `main` build arrives
  automatically; a pinned `sha-`/version tag never moves on its own, so
  Watchtower leaves it alone. It does not prune old images unless cleanup is
  configured.
- **Public package:** after the first push the GHCR package is **private**.
  Make it public once (GitHub -> Packages -> `instagram-planer` -> Package
  settings -> Change visibility -> Public); then pulls need no login. If it
  stays private, log in on the VPS with a PAT that can read packages
  (`docker login ghcr.io -u <user>`; classic PAT scope `read:packages`, or a
  fine-grained PAT with "Packages: read", plus SSO authorization when the org
  enforces SAML SSO). `docker login` stores the PAT base64-encoded - not
  encrypted - in `~/.docker/config.json` (or in a configured credential
  helper): treat that file as a secret (0600). Watchtower uses the same Docker
  credentials; a containerized Watchtower needs the config mounted read-only
  (e.g. `-v /root/.docker/config.json:/config.json:ro -e DOCKER_CONFIG=/`), or
  it cannot pull a private image.
- **Rollback:** for the manual host compose, set `IGPLAN_IMAGE_TAG` to the
  last good `sha-...` or version tag, then `docker compose pull && docker
  compose up -d --force-recreate`. For the deploy-agent stack, dispatch the
  Deploy workflow with that tag as `image_tag` - the agent then pins
  `DEPLOY_IMAGE_TAG` for the run (a later dispatch with `image_tag: latest` can
  move it again). Pin it until the next deliberate upgrade. For a digest instead of a tag,
  replace the `image:` line temporarily with
  `ghcr.io/all-the-rest/instagram-planer@sha256:<digest>` (see
  `docker buildx imagetools inspect ghcr.io/all-the-rest/instagram-planer:sha-<commit>`).
  Restore the data backup when the rollback crosses a migration.

**Why host networking and not `ports:`** - `serve` accepts a request only when
its TCP peer is loopback ([security model](security-model.md), invariant I8):
the loopback peer is the reverse-proxy trust boundary. A published Docker port
is DNAT'ed, so the container sees the bridge gateway as its peer and the app
answers 421 - even for a browser on the host. With `network_mode: host`,
`serve` binds `127.0.0.1:8091` on the host itself: Caddy stays the loopback
peer and nothing is exposed on a network interface. Do not replace this with a
port mapping.

**Two listeners.** `serve` uses `8091` (`IGPLAN_PORT` in
`.env.docker.example`); the UI login ("Instagram verbinden") binds the fixed
OAuth callback port `8090` (`DEFAULT_OAUTH_CALLBACK_PORT`) unless a callback
Unix socket is configured (#88, below). Keep them distinct: with both on 8090
the callback fails with `EADDRINUSE`. Never leave `IGPLAN_PORT` empty
in the container - serve would take an OS-assigned port that the healthcheck
cannot find (`0` is rejected as a usage error for the same reason).

**Alternative: Caddy over a Unix socket (#86).** A Caddy that runs in a
bridge network cannot reach host loopback either; instead of host networking
for `igplan`, `serve` can listen on a Unix-domain socket:

- Set `IGPLAN_UNIX_SOCKET=/run/igplan/igplan.sock` in `.env` and mount a
  shared directory into both containers - for example
  `/srv/instagram-planer/run:/run/igplan` for igplan and the same host
  directory at `/etc/caddy/run` for Caddy.
- The socket is created by uid 10001 with mode `0660` (under a `0077` umask).
  The Caddy process must therefore have the supplementary group `10001`
  (`group_add: ["10001"]` in Compose) or the socket's group must be a shared
  one. The directory only needs traversal for Caddy and write access for uid
  10001, e.g. `install -d -m 0750 -o 10001 -g 10001 /srv/instagram-planer/run`
  (`0755` when Caddy runs in another group). Do not make it group- or
  world-writable (`0770`/`0777`): directory write access allows replacing the
  socket, and the socket permissions are the boundary.
- Caddy then proxies `reverse_proxy unix//etc/caddy/run/igplan.sock`.
- With a socket configured, `--port`/`IGPLAN_PORT` are ignored (serve prints a
  notice) and the Docker healthcheck probes the socket instead of the port.
- On start, serve replaces a stale socket left by a crash, but never deletes a
  socket that still has a listener or any non-socket file - it refuses to
  start instead.
- Access model: any process that can open the socket is host-local, like a
  loopback client. `IGPLAN_TRUST_PROXY=1` plus the identity/groups headers is
  still required for Caddy's forwarded identity; without it, a socket client
  is the local operator. Socket and directory permissions are the boundary
  (see [security model](security-model.md)).
- The OAuth callback ("Instagram verbinden") is a separate listener: TCP
  `127.0.0.1:8090` by default, or its own Unix socket with #88 (next section).
  Caddy forwards `/callback` to whichever one is configured.

**OAuth callback over a Unix socket (#88).** The phone/browser never opens the
socket: Meta redirects to the registered public HTTPS URI and Caddy forwards
`/callback` to it. Configure:

- `IGPLAN_OAUTH_REDIRECT_URI=https://planner.reisinger.pictures/callback` (the
  exact URI registered in the Meta app). With exactly one
  `IGPLAN_PUBLIC_HOSTS` entry and no explicit URI, serve derives
  `https://<host>/callback`; several public hosts (or none) are ambiguous and
  require the explicit URI.
- `IGPLAN_OAUTH_CALLBACK_SOCKET=/run/igplan/oauth-callback.sock` (same shared
  directory as the serve socket; the CLI equivalent for a one-off connect is
  `accounts connect --callback-socket <path> --redirect-uri <url>`).
- `IGPLAN_IG_USER_ID=<numeric id>` when the Unified Login user token sees no
  assigned Instagram account (`/me/assigned_instagram_accounts` stays empty
  even though `/{id}` is readable): the identity lookup then reads exactly
  that id (`/{id}?fields=id,username`, token in the Authorization header).
  The same value is the default for `accounts connect --ig-user-id <id>` and
  remains the Graph target for sync and jobs. If even `/{id}` is not readable,
  the Instagram account or its Page is not shared with the app in the Meta
  dashboard - fix that asset access first.
- The callback socket is created the same way as the serve socket: umask
  `0077`, mode `0660`, only a verified-dead stale socket is replaced; a live
  socket or non-socket file stops the start. Caddy needs the same shared group
  and a traversable, non-writable directory (see above).

Caddy (site block, same host as the UI):

```caddyfile
handle /callback* {
    reverse_proxy unix//etc/caddy/run/oauth-callback.sock
}
```

The callback still requires the exact `/callback` path, a Host that equals the
redirect URI's host, and the 256-bit `state` in constant time. Only the
transport changed.

1. **Configure and pull.**
   ```sh
   git clone <repo> /srv/instagram-planer && cd /srv/instagram-planer/ops/docker
   cp .env.docker.example .env && chmod 600 .env   # edit hosts, port, proxy, Meta values
   docker compose pull
   ```
2. **Host directories.** The container runs as uid/gid 10001, so ownership is
   fixed:
   ```sh
   install -d -m 0700 -o 10001 -g 10001 /srv/instagram-planer/data
   install -d -m 0700 /srv/instagram-planer/secrets
   umask 077; head -c 32 /dev/urandom > /srv/instagram-planer/secrets/token.key
   chown 10001:10001 /srv/instagram-planer/secrets/token.key
   chmod 600 /srv/instagram-planer/secrets/token.key
   ```
   To keep existing encrypted account tokens, copy the Mac's key file instead
   of generating a new one (see "Migration Mac -> VPS").
3. **Start and verify.**
   ```sh
   docker compose up -d
   docker compose ps          # health becomes healthy after ~30s
   docker compose logs -f igplan
   docker compose exec -T igplan node src/cli.ts status --data-dir /data
   curl -fsS http://127.0.0.1:8091/api/health
   ```
4. **Scheduler.** Install exactly one trigger. Copy
   `igplan-scheduler-docker.service` and `.timer` to `/etc/systemd/system/`,
   replace the placeholder path, then:
   ```sh
   systemctl daemon-reload
   systemctl enable --now igplan-scheduler-docker.timer
   ```
   Do not install the native systemd, cron or launchd trigger in parallel.
5. **Caddy (last step, not configured by this repo).** Forward the public site
   to `127.0.0.1:8091` and the OAuth callback path to `127.0.0.1:8090` (or to
   the callback Unix socket, #88), and run Authentik forward auth there. Caddy
   must reach the app over host loopback - run Caddy with host networking (or
   on the host); a Caddy container on a bridge network is not a loopback peer.
   In that case use the Unix socket variant above
   (`reverse_proxy unix//etc/caddy/run/igplan.sock`) and route `/callback` to
   the callback socket (`reverse_proxy unix//etc/caddy/run/oauth-callback.sock`,
   see #88). Set `IGPLAN_PUBLIC_HOSTS` to exactly the forwarded host and enable
   `IGPLAN_TRUST_PROXY` plus the identity/groups headers in `.env`
   (section 3).

Operation: upgrade with `git pull && docker compose pull && docker compose up -d`
(backup first; `--force-recreate` if Compose keeps the old container); logs with
`docker compose logs -f igplan`; terminal actions
stay `docker compose exec -T igplan node src/cli.ts <command> --data-dir /data`;
stop with `docker compose down` (data and keys stay on the host).

## 4. Operations

- **Backup:** stop `serve` and the scheduler trigger (LaunchAgent, systemd
  timer or cron), then copy the data directory
  (or `VACUUM INTO` + `media/`). Keep `keys/` private; a `tar` archive gets
  `umask 077` because it contains keys and tokens. Restore with the same
  ownership and 0700 modes and verify with `pnpm cli status` +
  `pnpm cli check --offline`.
- **Upgrade:** `git pull`, `pnpm install`, `pnpm check`, restart `serve` and the
  scheduler trigger. Migrations run on start and do not back up automatically:
  take the backup yourself before pulling the new version.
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
- Scheduled delivery is time-boxed: a job found more than two hours late is
  parked as `missed` (never published) and needs a fresh approval - see
  [scheduling.md](scheduling.md).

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

## 7. Migration Mac -> VPS

This moves the publisher host, not just files. Prepare and test the VPS
deployment with an empty data directory first ("Docker on the VPS"), and keep
the Mac installation untouched until the VPS is verified.

1. **Stop the writers on the Mac.** Ctrl-C `serve`, unload the scheduler
   (`launchctl bootout gui/$UID/com.all-the-rest.instagram-planer.scheduler`),
   and wait until no `run-due` process is left (`pgrep -fl run-due`). Never copy
   a database that is still being written.
2. **Back up on the Mac.**
   ```sh
   DATA="$HOME/Library/Application Support/instagram-planer"   # or --data-dir
   umask 077                    # the archive contains keys and tokens
   tar -czf ~/igplan-backup-$(date +%F).tgz -C "$DATA" .
   if [ -n "${IGPLAN_TOKEN_KEY_FILE:-}" ]; then
     cp "$IGPLAN_TOKEN_KEY_FILE" ~/igplan-token.key
   else
     echo "no IGPLAN_TOKEN_KEY_FILE (Keychain token store): nothing to copy"
   fi
   ls -l "$DATA/keys"           # approval.keychain => Keychain approval key
   ```
   The archive contains the approval key (file case: `keys/approval.key.pem`),
   the account token files and the database - keep it private (`umask 077`
   gives mode 0600). The token key lives outside the data directory and must be
   backed up separately; without it the encrypted token files are unreadable.

   Two macOS Keychain cases are not in the backup:
   - **Token key** (`IGPLAN_TOKEN_KEY_FILE` empty: the default Keychain token
     store). There is no key file and no Keychain export, so skip the `cp`.
     The encrypted token files in the backup stay unreadable on the VPS;
     reconnect the account there (`accounts connect`, with `--ig-user-id`
     when Unified Login lists no assigned account).
   - **Approval key** (`keys/approval.keychain` exists: opt-in
     `IGPLAN_APPROVAL_KEYCHAIN=1`). The private key lives only in the login
     Keychain, never in the backup. On the VPS the file signer sees the
     archived signer in `keys/` but no private key and refuses to start (fail
     closed) - it does not silently mint a new identity. Deleting every
     recorded signer (the current pair and the per-fingerprint archives) would
     create a new file identity and invalidate every existing approval, so
     decide deliberately: keep approving on the Mac, or re-approve after the
     migration. Approvals signed with the Keychain key
     cannot be verified on the VPS.
3. **Stop the VPS writers, then transfer into a staging directory** (not over
   the live one), and the token key separately:
   ```sh
   ssh vps 'cd /srv/instagram-planer/ops/docker && docker compose stop'  # no-op if nothing runs
   rsync -a --delete "$DATA/" vps:/srv/instagram-planer/data.incoming/
   scp ~/igplan-token.key vps:/srv/instagram-planer/secrets/token.key    # only with a key file
   ```
   Never put the token key inside the data directory (the store refuses it).
   Without a Mac key file (Keychain token store) skip the `scp`: the VPS key
   from the initial setup stays and the account is reconnected after the
   container starts - the backed-up token files were encrypted with the
   Keychain key and stay unreadable.
   Keep the container stopped until step 5 is green: serve and the scheduler
   are the writers, and `rsync --delete` or a key swap under a running
   container can corrupt the database or the token store.
4. **Ownership and modes on the VPS** (container uid/gid 10001):
   ```sh
   install -d -m 0700 -o 10001 -g 10001 /srv/instagram-planer/data
   rsync -a --delete /srv/instagram-planer/data.incoming/ /srv/instagram-planer/data/
   chown -R 10001:10001 /srv/instagram-planer/data
   chmod -R u=rwX,go= /srv/instagram-planer/data
   chown 10001:10001 /srv/instagram-planer/secrets/token.key
   chmod 600 /srv/instagram-planer/secrets/token.key
   rm -rf /srv/instagram-planer/data.incoming
   ```
5. **Verify inside the container before starting it.**
   ```sh
   cd /srv/instagram-planer/ops/docker
   docker compose run --rm -T igplan status --data-dir /data
   docker compose run --rm -T igplan check --offline --data-dir /data
   docker compose run --rm -T igplan accounts status --data-dir /data
   ```
   `run --rm` starts a one-off container with the same image, environment and
   mounts while serve stays down: the checks see exactly the migrated data and
   there is no second writer. `status` and `check --offline` must be green with
   the real data. `accounts status` shows whether the token store is
   `available` and whether the active account's token can be read; a token
   copied from a Keychain-backed Mac is unreadable and needs `accounts
   connect` on the VPS.

   Only then start serve:
   ```sh
   docker compose up -d
   docker compose ps            # health becomes healthy after ~30s
   curl -fsS http://127.0.0.1:8091/api/health
   ```
   `docker compose up -d` does not restart an unchanged, already running
   container; after `stop` it just starts it again. A changed `.env` or image
   needs `docker compose up -d --force-recreate` (a process-only restart is
   `docker compose restart igplan`). Do not expect a plain `up -d` to pick up
   code or environment changes.
6. **Switch over.** Only after step 5 is green: enable the Docker scheduler
   timer and keep the Mac trigger unloaded. Approval and publishing remain
   terminal actions over SSH (`approve`, `run-due`, `stop-all` in the
   container).
7. **Rollback.** Disable the Docker trigger first, then stop the container and
   move its data aside:
   ```sh
   systemctl disable --now igplan-scheduler-docker.timer    # on the VPS
   cd /srv/instagram-planer/ops/docker && docker compose down
   mv /srv/instagram-planer/data /srv/instagram-planer/data.failed-$(date +%F)
   ```
   Restore the backup on the Mac with its original ownership and modes
   (`chmod -R u=rwX,go= "$DATA"`, owned by the Mac user), reload the Mac
   scheduler and start `serve`. The Mac's original token key was never touched
   by the migration, so keep using it. Do not delete the VPS data directory on
   rollback; keep it as a private copy until the Mac works again.

The Meta account and the file-backed keys stay in the data directory and are
part of the backup; Keychain-held keys are not (see step 2). Do not regenerate
the approval key or the token key during migration: a new key invalidates
approvals or stored tokens.
