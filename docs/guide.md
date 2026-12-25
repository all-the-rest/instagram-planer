# Operator guide

**Status:** In Arbeit — describes the shipped CLI/UI and scheduler; a real
Meta/OpenTunnel publish, the macOS sandbox canary and a user-presence signing
key remain open prerequisites. Commands below match `igplan help` (`pnpm cli
help`) at this revision.

This is the practical companion to [architecture.md](architecture.md) and
[security-model.md](security-model.md). All examples use synthetic data; no
private filenames, paths or tokens appear here.

## 1. Prerequisites and setup

- **macOS and Linux** are supported hosts. macOS is the primary platform:
  Keychain token storage, `launchd` and the sandbox proof are Mac-specific. On
  other hosts (for example a Linux VPS) token storage works with the encrypted
  file store: set `IGPLAN_TOKEN_KEY_FILE` to a 32-byte key file outside the
  data directory (without it the token store fails closed as `unsupported`).
  The approval key is the Ed25519 file key there, and the scheduler runs as a
  systemd user timer or cron ([scheduler.md](scheduler.md)). The per-job image
  child is confined with `sandbox-exec` on macOS; on Linux install
  `bubblewrap` to get the best-effort bwrap sandbox (`IGPLAN_BWRAP` selects a
  binary, `IGPLAN_CHILD_SANDBOX=off` disables it). Without bwrap the child runs
  unsandboxed and prints a warning - see [security-model.md](security-model.md).
- **Node >= 24** and **pnpm**. No external image tools (ImageMagick, ExifTool,
  RAW converters) are required by the core: JPEG inspection, metadata stripping
  and sanitized derivatives are built in. A private classification checker or
  protection mount may live outside this repository.
- Install and verify:

  ```sh
  git clone <this-repo> instagram-planer && cd instagram-planer
  pnpm install
  pnpm check                 # strict TypeScript + full test suite
  pnpm start                 # same as: node src/cli.ts serve
  ```

- `serve` prints `Local review: http://127.0.0.1:<port>` (or `unix:<path>` with
  `--unix-socket`). The control/UI/agent API is loopback-only (or a local Unix
  socket) and is never routed through the tunnel. Stop it with Ctrl-C. An
  optional `.app` launcher is not shipped; for macOS scheduling use the
  `launchd` template in [scheduler.md](scheduler.md).
- **Data locations** (default `~/Library/Application Support/instagram-planer/`,
  override with `--data-dir <path>`; on non-macOS `XDG_DATA_HOME` is honoured):

  | Path | Contents |
  | --- | --- |
  | `planer.sqlite` (+ WAL/SHM) | Drafts, assets, links, jobs, approvals, settings, sync state. Private — never given to the agent. |
  | `media/<assetId>/` | Sanitized derivatives (only allowlisted JPEG bytes). |
  | `previews/`, `exports/` | Generated preview images; ordered manual-post bundles. |
  | `staging/`, `scheduler.lock` | Per-job temporary exports and the scheduler lock. |
  | `keys/` | Approval signing key (0700 dir). The private Ed25519 key is owner-only (0600 or stricter, e.g. 0400), owner-checked and read without following symlinks; on macOS it may live in the login Keychain instead. Public verification keys are archived here per fingerprint. |
  | `token-<sha256>.json` | One encrypted token file per account, only with `IGPLAN_TOKEN_KEY_FILE` on non-macOS hosts (AES-256-GCM, 0600 in the 0700 data directory). The key file itself lives outside this directory. |

- **Backup / restore / delete.** Stop `serve` and the scheduler trigger
  (LaunchAgent, systemd timer or cron) first, then
  copy the whole data directory (e.g. with `cp -a` or `tar`) to a private
  location. For a consistent copy while the app is running, use SQLite's
  `VACUUM INTO` (the library helper is `backupDatabase` in `src/store/db.ts`)
  and copy `media/` separately. The token key file is deliberately **not** in
  the data directory: back it up separately (or accept that encrypted token
  files become unreadable and accounts must reconnect). Restore by copying the
  directory back with the same ownership and 0700 modes; verify with
  `pnpm cli status` and `pnpm cli check --offline`. To delete everything:
  remove the data directory (including `keys/` and encrypted token files) and
  each Keychain item via
  `security delete-generic-password -a <accountId> -s com.all-the-rest.instagram-planer`.
  `igplan consent revoke` only removes consent grants; it does not delete data.
  Deletion is irreversible and never touches originals on your source volumes.

- **Docker / VPS.** The planner can run as a container on the Linux VPS
  (`Dockerfile`, `ops/docker/`). The image runs `serve` on loopback by default
  and uses host networking, because a published Docker port would appear as a
  non-loopback peer and be rejected. A proxy in a bridge network can instead
  connect over a Unix socket (`IGPLAN_UNIX_SOCKET`). Build, migration and the
  Caddy hand-off are in [deployment.md](deployment.md); the container
  scheduler trigger is in [scheduler.md](scheduler.md).

## 2. First run

1. **Configure photo classification.** The mapping lives in SQLite, not in a
   JSON profile:

   ```sh
   pnpm cli classification show
   pnpm cli classification set --file <classification.json>
   pnpm cli classification hold-unlabeled on|off
   ```

   Each class (`forbidden`, `anonymous`) lists `filename` and `lightroomLabel`
   markers. Lightroom writes **English** XMP labels (`Red`, `Yellow`); the
   filename convention is **German** (`-Rot`, `-Gelb`). The defaults cover both.
   `hold-unlabeled` (default `on`) keeps an image without a mapped marker
   `unknown`; only turn it off after *you* verified that red, yellow and
   unmarked exports are distinguishable. There is no separate classification
   test command: run `ingest` on harmless synthetic copies and read the counts
   (`tests/helpers/jpeg.ts:testClassification` shows a config).

   `serve` re-reads the config and hold for every upload, so `set`/`reset`/
   `hold-unlabeled` from another terminal apply without a restart. `ingest`,
   `ingest revalidate` and `run-due` read them once at start.

   **Two version strings.** `classification show` prints the 16-hex
   `classification version` (a hash of the config) and the full
   `eligibility version` `<semantics>:<that hash>@hold|open` (e.g.
   `3:1a2b3c4d5e6f7788@hold`). The leading number is the matcher-semantics
   version: a change to how markers are matched bumps it, so decisions from an
   older release are stale even if the config text is unchanged. Assets store
   exactly the full eligibility version, so a stored asset version can be
   traced back to a config by the hash it contains. A policy change makes
   older asset decisions **stale**: `approve` and `run-due` refuse them (fail
   closed) until `ingest revalidate --asset <id> --volume-root <root>` (or
   `run-due --volume-root`) re-evaluates them under the current policy. Assets
   recorded before versioned decisions (no or an opaque version) are treated
   as stale too - revalidate them once after upgrading. A yellow confirmation
   is bound to the signed approval: after a policy change it must be given
   again in a new approval. `classification show --json` can be fed
   straight back into `classification set`; the display versions are verified,
   not trusted.

   **Migration from the old `export-profile.json`** (the pre-#67/#71 format):
   map its custom `redLabels` to `forbidden.lightroomLabel`, `yellowLabels` to
   `anonymous.lightroomLabel` and keep the German filename markers in
   `*.filename` unless your naming convention differs. The old `confirmed`
   flag becomes the hold: `confirmed: false` corresponds to `hold-unlabeled on`
   (fail closed), `confirmed: true` to `off` only after you re-checked the
   mapping. **Do not turn the hold off while a formerly red label is not
   mapped** - an unmapped label would become green. Verify with
   `classification show` and a test ingest before publishing:

   ```json
   {
     "forbidden": { "filename": ["Rot", "Red"], "lightroomLabel": ["Red", "Rot"] },
     "anonymous": { "filename": ["Gelb", "Yellow"], "lightroomLabel": ["Yellow", "Gelb"] }
   }
   ```
2. **Ingest image locations.** Run once per location (article export folder,
   extra-image folder, mounted source). `--volume-root` is the stable root and
   `--volume-label` the human label; original names and paths stay in the DB:

   ```sh
   pnpm cli ingest --path <folder> --volume-root <root> --volume-label <label> \
     --data-dir <dataDir>
   ```

   Counts such as `accepted:green:no_labels 1`,
   `accepted:yellow:filename_anonymous 1`, `blocked:red:filename_forbidden 1`
   are the expected shape (with the hold on, an unmarked file is
   `held:unknown:unlabeled_held`). A red file is blocked before metadata is
   read and never enters the register; a changed/unreadable file is held as
   `unknown`. Mounting a new source is a consequential action
   (`mount_source` consent).
3. **Choose a source for a draft:** an article from the synced archive, a folder
   or a file list, with extra images from another ingest. Red/unknown assets
   never appear; cover images count once even when also in a gallery.
   There is still no `igplan draft` command. The web UI creates drafts with
   the gallery form (`Neuer Entwurf`) or directly from an archive series card
   (`Aus Serie Entwurf erstellen`); both call the human-session-only
   `POST /api/v1/drafts`. Agents may only read and propose.
4. **Private original-name check (host terminal only):**

   ```sh
   pnpm cli private list          # assetId, class, original name, source path
   pnpm cli private diagnose      # counts by classification and reason only
   pnpm cli approval-preview --draft <id>
   ```

   `approval-preview` puts the private originals beside the planned public
   caption/alt texts. None of these exist on the HTTP API.
5. **Archive sync (needs a Meta account).** Connect with
   `pnpm cli accounts connect --app-id <id> --app-secret-env <NAME>
   --login-method instagram_login|unified_login [--no-browser]`; check
   `pnpm cli accounts status`. Meta rejects plain-HTTP loopback redirects for
   newer apps: add `--tunnel` and register the printed HTTPS redirect URI in
   the Meta app once (or pass an already registered one with
   `--redirect-uri <url>`). With Unified Login a user token often sees no
   assigned Instagram account even though it can read the account itself:
   pass the account id explicitly with `--ig-user-id <id>` (default
   `IGPLAN_IG_USER_ID`, the flag wins) and the identity is read directly from
   `/{id}?fields=id,username`. Then set `IGPLAN_IG_USER_ID` and
   `IGPLAN_META_ACCESS_TOKEN` on the `serve` process, grant
   `first_external_transfer` consent, and let an agent with `archive:sync`
   call `POST /api/v1/archive/sync`. `serve` itself never syncs or opens a
   tunnel. Note: account linking/token handling is mock-tested (#9); the env
   variables are the current Graph credential path for sync.

   The web UI can also connect and disconnect the account (#36) when `serve`
   starts with `IGPLAN_APP_ID` and `IGPLAN_APP_SECRET` (optional
   `IGPLAN_OAUTH_LOGIN_METHOD`, `IGPLAN_OAUTH_REDIRECT_URI`,
   `IGPLAN_OAUTH_CALLBACK_SOCKET`, `IGPLAN_OAUTH_CONFIG_ID`, `IGPLAN_IG_USER_ID`
   – the latter only for `unified_login`).
   Without them the account panel falls back to the terminal commands above;
   the secret never reaches the browser.
6. **Review matching and ideas.** `POST /api/v1/archive/matching` proposes
   links; a human confirms or rejects them (agents cannot claim
   `confirmed`/`manual`/`own_publish` evidence). The UI's `Archiv` tab shows
   coverage (*Archiv-Abdeckung*) and seasonal ideas (*Ideen*). "No hit in the
   checked range" is not "never posted".
7. **Preview and iterate.** Open the printed local URL: `Entwürfe` → a draft
   gives the phone preview, caption/alt-text fields, image order, comments and
   agent suggestions. Direct edits are human changes; notes are internal work
   orders. An agent reads with `draft:read`, writes comments with
   `comment:write`, proposes field changes with `suggest:write` and whole
   draft proposals with `draft:propose`; you accept, confirm or discard in
   the UI. Stale revisions produce a conflict banner, never a silent overwrite.
8. **Export, approval, scheduling** (all in the private terminal):

   ```sh
   pnpm cli check --offline --draft <id>
   pnpm cli export --draft <id>
   pnpm cli approve --draft <id> --account <id> --export-only        # Nur exportieren
   pnpm cli approve --draft <id> --account <id>                       # Jetzt veröffentlichen
   pnpm cli approve --draft <id> --account <id> --schedule-local 2026-12-20T09:30
   pnpm cli approve --draft <id> --account <id> --yellow-confirmed \
     --manual-finish --rights-unverified                              # only when applicable
   ```

   Approval signs an exact record (revision, media hashes, account, texts,
   people, format, schedule, policy); any change invalidates it. Use
   `--rights-unverified` only for otherwise externally cleared *unknown*
   rights. Install exactly one trigger per [scheduler.md](scheduler.md) - a
   LaunchAgent on macOS, a systemd user timer or cron on Linux; it calls
   `run-due --once` every minute, with no tunnel while waiting.

### Optional: remote UI through an SSO reverse proxy (#51)

Default `serve` stays loopback-only. To use the UI from another device, put a
reverse proxy with forward auth (for example Authentik) in front of it on the
same machine:

```sh
pnpm cli serve --public-host planer.example --trust-proxy \
  --identity-header x-authentik-username
# or: IGPLAN_PUBLIC_HOSTS=planer.example IGPLAN_TRUST_PROXY=1 pnpm cli serve
```

- `--public-host` is an exact allowlist (comma-separated, optional port). Any
  other `Host` is still rejected with 421, and a malformed `Host` (userinfo,
  path, broken brackets) is rejected instead of being interpreted.
- `--trust-proxy` makes the server honour `X-Forwarded-Proto/Host` and the
  identity header, but only from a local peer - loopback or a Unix socket
  (#86). A request from anywhere else is refused even if it spoofs those
  headers. The proxy must overwrite
  (never append to) incoming `X-Forwarded-*` and identity headers; a
  multi-valued identity header counts as no identity.
- The proxy must forward to `127.0.0.1:<printed port>`, should set the
  identity header only after a successful login, and should send
  `X-Forwarded-Proto: https` when it terminates TLS - otherwise the cookie
  gets no `Secure` flag. It must also send at least one forwarding header
  (`X-Forwarded-Host/Proto/For`, `X-Real-IP`, `Forwarded` or the identity
  header): a request that looks entirely local receives the local operator
  session. `HttpOnly` and `SameSite=Strict` are always set.
- A proxied request without an identity header is answered with 401; it never
  falls back to the local operator session. Each identity gets its own
  server-side session. A cookie from one identity is never accepted for
  another, and cookie-authenticated mutations need the per-session CSRF token
  the page carries (the UI sends it automatically).
- The server keeps binding loopback; never expose its port directly.
- If the proxy cannot reach host loopback (Caddy in a Docker bridge network),
  use a Unix socket instead of TCP: `serve --unix-socket <path>` or
  `IGPLAN_UNIX_SOCKET=<path>`. The socket is created mode 0660, so the proxy
  process must share the serving group (and the directory must be traversable
  for it - `0755`, or `0750` with a shared group, never group-writable). A
  Unix-socket peer counts as host-local, exactly like loopback:
  forwarded and identity headers are still honoured only with `--trust-proxy`,
  and the `Host` allowlist still applies. `--port`/`IGPLAN_PORT` are ignored in
  this mode (serve prints a notice). See [deployment.md](deployment.md) for the
  Caddy hand-off.
- For the account login from a phone, register a public HTTPS redirect URI
  (`IGPLAN_OAUTH_REDIRECT_URI`) and let the proxy forward that callback path to
  the Mac's callback listener. Without a proxy the browser calls the loopback
  port directly (8090 by default); otherwise the phone redirects to its own
  localhost. On a host whose proxy cannot reach loopback, point the callback at
  a Unix socket with `IGPLAN_OAUTH_CALLBACK_SOCKET=<path>` (or
  `accounts connect --callback-socket <path>`): the socket is created like the
  serve socket (umask `0077`, mode `0660`, stale-only replacement), while the
  redirect URI stays the registered public HTTPS URL (`/callback`). With
  exactly one `--public-host` and no explicit redirect URI, serve derives
  `https://<host>/callback`; with several public hosts (or none) set the
  redirect URI explicitly. The callback accepts exactly the redirect URI's
  host - never every configured public host.
- Roles (#53): `--role-map admins=operator,editors=editor` (or
  `IGPLAN_ROLE_MAP`) maps proxy groups to `viewer`/`editor`/`operator`;
  everyone authenticated but unmapped is a read-only viewer. The role is
  resolved on every request from the groups the proxy asserts, so removing a
  person from a group takes effect on the next request; changing the mapping
  needs a restart. Reads, previews and the audit trail are open to every role;
  editing drafts, comments, people, archive links and uploads needs `editor`;
  account OAuth/disconnect and archive sync need `operator`; settings and
  source expansion are CLI-only, not web routes.
  Approval and publishing stay CLI-only on the Mac for every role.

### Optional: MCP endpoint for remote agents (#54, #66, #120)

`serve` answers MCP over Streamable HTTP at `POST /mcp` with exactly the same
capability tokens as the Agent API (no new permission system). Tools cover a
subset of the agent surface: draft reads and changes, comments and suggestions
(archive tools are not exposed). There is no approval, publish, scheduling,
settings or source-expansion tool.

#### Recommended: `igplan agent connect` capability URL (#120)

Run this on the private host (where the SQLite store lives). The interactive
form asks for a name, a permission preset (or numbered/comma-separated custom
capabilities) and an optional expiry in days:

```sh
pnpm cli agent connect
# or non-interactive:
pnpm cli agent connect --name opencode --preset propose --expires-in-days 90
```

Permission presets (grant the minimum the task needs):

| Preset | Capabilities |
| --- | --- |
| `read` | `draft:read`, `archive:read` |
| `propose` | `draft:read`, `draft:propose`, `suggest:write`, `comment:write`, `asset:upload` |
| `all` | all eight capabilities |
| custom | `--capability <c>` (repeatable or comma-separated), optionally combined with `--preset` |

The command prints a random-looking MCP URL -
`https://<public-host>/mcp?access=agurl_…` - and a ready-to-paste OpenCode MCP
config with **no `headers` and no environment variable**:

```json
{
  "mcp": {
    "servers": {
      "igplan": {
        "type": "remote",
        "url": "https://planer.example/mcp?access=agurl_…",
        "oauth": false,
        "protocol": "legacy"
      }
    }
  }
}
```

`oauth: false` stops the client from probing for an OAuth flow this endpoint
does not have, and `protocol: "legacy"` selects the classic `initialize`
handshake it speaks. Through the proxy the endpoint is
`https://<public-host>/mcp?access=…`; locally it is
`http://127.0.0.1:<IGPLAN_PORT or 5173>/mcp?access=…` (override with
`--base-url <url>`; base URL resolution is `--base-url`, then the first
`IGPLAN_PUBLIC_HOSTS` entry, then the local fallback, always normalized to the
path `/mcp`; `list`/`show` use the same resolution, so set `IGPLAN_PUBLIC_HOSTS`
or repeat `--base-url` when you used an override at creation). On macOS
`agent connect show <id> --copy` puts the URL on the
clipboard.

The URL is **not** shown once: only the SHA-256 hash is stored in SQLite, and
the `agurl_…` secret is derived from the row id via a local HMAC key
(`<dataDir>/keys/agent-url.key`, owner-only 0600 in a 0700 directory), so the
same URL can be copied repeatedly until it is revoked or expires:

```sh
pnpm cli agent connect list           # id, name, capabilities, expiry, status, last-used, URL
pnpm cli agent connect show <id>      # print the copyable URL again
pnpm cli agent connect revoke <id>    # immediate, no server restart
```

**Security:** the `access` query value *is* the credential. Treat the full URL
like a password (do not paste it into chats, issues or screenshots) and make
sure the reverse proxy deletes `access` from `request>uri` query in its access
log - the planner Caddy config does this with `format filter`. If the key file
is lost or damaged, `list`/`show` fail closed instead of silently generating a
new key; already-copied URLs keep working until revoked, and revocation remains
available.

**Agent upload and Blood CLI (#121).** A URL with `asset:upload` also works on
the Agent API (`/api/v1/*?access=…`), not just `/mcp`: an agent may upload JPEGs
and prepare draft proposals, but never confirm, approve or publish. The standalone
Blood CLI in `instagram-planer-blood-cli` uses `IGPLAN_ACCESS_URL` (or `--url`)
for `upload`, `propose` and `drafts`; MCP stays a fallback for compatible agents.
The full ingest classification applies to uploads (red/unknown refused) and the
answer exposes only opaque ids and generic policy codes.

#### Backwards-compatible alternative: bearer tokens (#66)

Persistent bearer tokens live in the local SQLite database. Only the SHA-256
hash is stored: the plaintext token is printed exactly once at creation or
rotation. Manage them in the private terminal (never over the web UI):

```sh
pnpm cli agent token create --name opencode --capability draft:read \
  --capability comment:write --expires-in-days 90
pnpm cli agent token list          # id, name, capabilities, expiry, last use, revocation
pnpm cli agent token rotate <id>   # new secret, the old one stops working
pnpm cli agent token revoke <id>   # immediate, no server restart
```

The printed `agtok_…` secret is the only copy. Put it in the environment the
MCP client starts with - never in the config file:

```sh
export IGPLAN_AGENT_TOKEN="agtok_…"   # shell profile or a secret manager
```

For this legacy setup, put `"headers": { "Authorization": "Bearer {env:IGPLAN_AGENT_TOKEN}" }`
in the OpenCode server entry; it sends whatever value is set when the client
starts. The environment map is resolved
before the database: an old environment token shadows a newly created DB
token, so replace or unset it. After `agent token rotate` the old secret is
dead immediately - update the environment and restart the client. After
`agent token revoke` the client has no usable token at all: the next request
is rejected, and it needs a newly created token in its environment (the config
file itself stays unchanged).

Known capabilities are `draft:read`, `draft:propose`, `comment:write`,
`suggest:write`, `archive:read`, `archive:propose` and `archive:sync`; a token
only sees and calls the tools its capabilities cover. `--capability` may be
repeated (or comma-separated) and `--expires-in-days` is optional. Revocation
and expiry are checked on every request, and `last_used_at` is refreshed at
most once per minute. The environment tokens `IGPLAN_AGENT_TOKEN` /
`IGPLAN_AGENT_TOKENS` keep working and are resolved first - use them for
ephemeral setups, the database tokens for anything long-lived.

`/mcp` throttles per token (60 requests per minute, then `429` with
`Retry-After`) and blocks a source address for 5 minutes after 10 invalid
credentials within 5 minutes. Both counters are in memory and reset on
restart. Every `tools/call` appends one audit row with the token id, tool,
capability and ok/error - never arguments, captions or file names. Only
`Authorization: Bearer` (when the header is present) or `?access=<secret>`
authenticates MCP; Bearer takes precedence with no fallback. A browser cookie or
UI session header is never accepted.

### Optional: images from another device (#52)

If the UI runs on a phone or laptop but the images live there, upload them
instead of copying them to the Mac first:

```sh
pnpm cli serve
```

The upload policy is the stored classification config (`classification show`),
re-read for every upload. Upload is deliberately always enabled: since #67/#71
there is no per-serve profile opt-in any more, because a policy always exists
(the validated defaults fail closed) and the route is still a human-session
route with a size cap and the full ingest pipeline. With `classification
hold-unlabeled on` an unmarked upload stays `unknown` and is refused. In the UI
open **Neuer Entwurf**
and use **Bild vom Gerät hochladen** (multiple JPEGs are uploaded one after the
other, with per-file progress; after a failure the button retries exactly the
failed files). The endpoint is `POST /api/v1/assets/upload`
(human session; cookie-authenticated calls need the CSRF token, never an agent
capability).

- The bytes stream into a private temporary file (max 8 MiB by default,
  `image/jpeg` only - the archive, export and publishing pipeline is
  JPEG-based; a PNG or other type is refused with a clear error) and then run
  through the same ingest pipeline: filename rules, the classification hold,
  embedded label mapping, metadata stripping and the JPEG sanitizer. Raise or
  lower the cap with `serve --upload-max-bytes <n>` or
  `IGPLAN_UPLOAD_MAX_BYTES` (positive byte count; anything else is a usage
  error). Chunking is deliberately not implemented: the server already accepts
  chunked transfer encoding and streams the body to disk, and the cap is a
  size policy, not a transport limit - resumable chunks would need a session
  protocol with its own cleanup and would still not lift the cap.
- A file is only registered after an accepted decision. Red, unknown,
  oversized, wrong-MIME or malformed uploads leave no asset and no derivative
  behind; the temporary copy is always removed.
- Retries are safe in a secure context (the browser exposes `crypto.subtle`
  there): the UI sends the SHA-256 of the file as `x-idempotency-key`, so
  uploading the same file again (for example after a lost response) returns the
  existing asset instead of creating a duplicate. Without `crypto.subtle` the
  key is omitted and a retry creates a second asset. The key is only computed up
  to the default cap: with a raised `--upload-max-bytes` a larger file uploads
  without a key, so a retry may create a duplicate.
- The client file name is metadata for the policy check only (reduced to its
  last path segment); it is never used as a filesystem path.
- Uploaded assets belong to the synthetic source volume `Upload`
  (`upload:<data-dir>`). Their stored content hash describes the sanitized
  derivative - the only copy that remains - so `ingest revalidate --asset <id>
  --volume-root <data-dir>` re-checks exactly that file: an intact copy is
  `unchanged` with its classification kept, a modified copy is held as
  `derivative_changed` and a missing/unreadable one as `derivative_unreadable`.
  No client path or mounted volume is touched. Keep the originals on the
  device if you need them again.
- An accepted upload is also re-checked against the current policy by its
  stored original name: a later classification change that forbids that name
  turns it red on revalidation. Only a red result changes the classification -
  the default hold (and a yellow result) never downgrades an unchanged upload.
  The current policy version is stored either way, so approvals no longer stay
  `stale_policy` after a policy change.
- A held upload whose derivative is intact again recovers its previous
  classification from the private asset history (or a fresh policy check if
  no history exists); a forbidden file name always stays red. On equal
  strictness the current decision wins, so reason and policy version stay
  current; a restored legacy row without a reason is reported as
  `history_restored`. A directory with more than one `.jpg` is ambiguous and
  stays held, because the export serves the first entry.
- Uploads registered before the derivative hash was stored carry the old
  original-bytes hash and look changed. Repair them once with
  `pnpm cli ingest repair-uploads --dry-run` and then without `--dry-run`.
  This trust-on-first-use repair recomputes the hash from the single archived
  derivative for every upload asset, held ones included: it trusts the archive
  and cannot tell a legacy hash from a manipulated copy. Run it once
  deliberately, never to clear a hold you do not understand. The output is
  counts only.
- The UI ships a web app manifest (`/manifest.webmanifest`, icon `/icon.svg`)
  and an `apple-touch-icon` PNG (`/apple-touch-icon.png`, 180x180), so it can
  be installed as a standalone app - iOS ignores the SVG and uses the PNG for
  the home screen. There is deliberately no service worker: no offline mode is
  offered, and avoiding caches keeps private API responses and media off the
  device's disk after logout.

## 3. Daily flow

1. Start `pnpm start` when you want to review; keep exactly one scheduler
   trigger installed for publishing (LaunchAgent, systemd timer or cron).
   Check `pnpm cli consent list`.
2. Configure the private source/mount or plugin. External scripts and mounts
   **only propose** evidence (rights proposals, candidate links); a human in
   the trusted host confirms. `mount_source`, `change_os_permissions` and
   `create_recurring_cost` are consent-gated; the first two have no CLI call
   sites yet, so configure them deliberately outside the agent.
3. Re-ingest changed folders and run `private diagnose`; sync the archive via
   the consented API route when credentials are configured.
4. Review `Archiv` coverage and open link suggestions; decide what is eligible.
5. Start a draft from an article/folder/extra selection, use contact sheets or
   the agent for a caption, and resolve comments/suggestions in `Entwürfe`.
6. Inspect the phone preview (including yellow risk notes and story
   *Risikobereiche*), then `approval-preview`, `check --offline` and `export`.
7. Approve in the terminal: `--schedule-local` (*Terminieren für*) or default
   immediate approval (*Jetzt veröffentlichen*). A story with
   `--manual-finish` is parked before any network call for manual stickers.
8. Next morning: `pnpm cli status`, `pnpm cli next-due`, and
   `pnpm cli run-due --json` (or the trigger's logs: launchd, journal or
   `scheduler.log`). Attention items include
   `missed`, `status_unknown`, `failed`, `stopped` and `manual_finish`; a
   `status_unknown` post is never retried automatically.

### Profile preview in the drafts tab (#102, #110)

The drafts tab shows a read-only profile preview above the gallery: a
3-column grid with 1:1 center-cropped tiles (like the real Instagram profile),
a badge with symbol and text per tile (planned, scheduled, running, published,
failed, needs reconcile, ...), day and time, and the account filter when more
than one account is connected. Stories appear separately as ring avatars with
date/time and thumbnail; clicking a tile opens the draft (stories open the
story preview). Published posts from the local archive appear too (up to 12
per account) - their images are loaded from Instagram and cached (see below).

Stage 2 (#110) adds more read-only views on the same delivery data: a
seven-day "Demnächst" timeline (only future, still-actionable states - a
failed or stopped entry with a future time is terminal and stays out), format
chips next to the account filter, an optional "Nach Konto gruppieren" toggle,
a per-draft progress stepper (images, people, caption, approval terminal), a
"Zuletzt veröffentlicht" strip with neutral permalink labels, and a mini
contact sheet on tiles backed by several local draft images. Archive tiles
keep their single cover, because each extra archive thumbnail would hit the
on-demand thumbnail route (and possibly a Graph call); no extra query is made
per entry. Filtering re-renders keep keyboard focus on the equivalent chip and
announce the result through a polite live region. Nothing here approves,
schedules or publishes.

- Rescheduling is the only write path: drag a future tile onto another (or
  use the ◷ button / the `t` key) to open the dialog. It offers the new time
  for that one post or an automatic redistribution of **all** future posts
  over the configured weekday/time slots (defaults are neutral, Insights can
  suggest better hours). Only `scheduleLocal`/`scheduleUtc` are patched
  through the existing `PATCH /api/v1/drafts/:id`; `igplan approve` in the
  terminal takes the saved time over. Approval and publishing are still not
  reachable from the web UI.
- "Neuer Beitrag" creates a draft from existing **local** images (with an
  optional time); it never picks from the Instagram archive.
- When the Graph connection and the `online_followers` permission exist,
  best hours are shown; otherwise the grid says honestly that no Insights
  are available and uses neutral slots.
- Images of already published media are fetched from Instagram's CDN via the
  Graph API on demand and cached under the private data directory
  (`media-cache/`, 8 MiB per file, 256 MiB in total with the oldest files
  evicted, Instagram/Meta hosts only). Failed lookups are remembered for one
  minute instead of retried on every render. They are never committed to the
  repository; a failed fetch shows a placeholder.

## 4. Website posts as draft proposals

`pnpm cli sources fetch --url https://example.test/feed.xml` (or
`IGPLAN_WEBSITE_FEED_URL`) reads a public RSS/Atom feed with polite limits
(timeout, size cap, robots.txt). Each post is stored once, keyed by its
canonical URL (or guid), and appears as a proposal when the archive already has
confirmed media for it. Re-running is safe: unchanged posts are not proposed
again, an edited post updates its open proposal. A post without local media is
stored with a warning only - ingest or upload its images first, then fetch
again. `pnpm cli sources list` shows the stored posts. Proposals are never
published automatically: you confirm them in the UI, and approval/publishing
stay terminal Mac actions.

## 5. Blocking an already scheduled motif

1. **Revalidate:** re-ingest the source, run `private list` / `private diagnose`
   and `approval-preview`. A new red/unknown finding removes derivatives and
   revokes media URLs for the affected post.
2. **Invalidate approval:** any edit to the draft bumps its revision and clears
   `approved_revision`; the scheduler re-verifies the signature and binding
   before acquiring a lease, so the old approval cannot publish. A job late by
   more than the tolerance becomes terminal `missed` with its approval
   detached — it needs a brand-new approval and job.
3. **Revoke routes:** `pnpm cli stop-all` parks unsent jobs as terminal
   `stopped`, parks publish targets (`cancelled`; a target that was publishing
   becomes `needs_reconcile` for a human check), clears leases and closes this
   tool's image routes *in the server process*. A separate CLI invocation only
   changes the DB; follow with
   `launchctl bootout gui/$UID/com.all-the-rest.instagram-planer.scheduler` to
   remove the trigger. Stop first, then unload.
4. **Remove tunnel identity (different action):**
   `pnpm cli tunnel remove-profile` deletes only this tool's dedicated
   OpenTunnel profile; foreign/OpenCode-Desktop profiles are never touched.
   Stopping a job does not remove the profile, and removing the profile does
   not park jobs. `stop-all` never deletes originals or published posts.

## 6. Accounts

| Command | Meaning |
| --- | --- |
| `pnpm cli accounts list` | Connected accounts and token states (no secrets). |
| `pnpm cli accounts status` | Login-path capability matrix (`publish`, `insights`, `refresh`) and token states. |
| `pnpm cli accounts connect --app-id <id> --app-secret-env <NAME> [--login-method instagram_login|unified_login] [--config-id <id>] [--ig-user-id <id>] [--no-browser] [--port <n>] [--callback-socket <path>] [--tunnel | --redirect-uri <url>]` | Official OAuth connect (loopback by default); requires `link_meta_account` consent, plus `start_tunnel` for any non-loopback redirect. `--tunnel` opens the fixed `igplan-oauth` route and binds the local callback on port 8090, printing the exact HTTPS redirect URI to register at Meta. `--redirect-uri` uses an already registered URI: a loopback URI binds its own port, a public one defaults to 8090 (incompatible with `--tunnel`). `--callback-socket` (or `IGPLAN_OAUTH_CALLBACK_SOCKET`) binds a Unix socket instead of the TCP port and therefore requires `--redirect-uri`; it is incompatible with `--tunnel` and replaces `--port`. `--config-id` is the Facebook Login for Business configuration for `unified_login` (it replaces the scope list; the app's configuration id is shown in the dashboard). `--ig-user-id` (`unified_login` only; digits only; default `IGPLAN_IG_USER_ID`) reads the identity directly from `/{id}?fields=id,username` instead of requiring exactly one assigned Instagram account. Secret read from the named env variable, never argv. |
| `pnpm cli accounts switch <id>` | Select the active account. |
| `pnpm cli accounts refresh <id>` | Proactive refresh where the login path allows it. |
| `pnpm cli accounts disconnect <id>` | Delete token/metadata; drafts and jobs are kept. |

Token states: `ok`, `expiring_soon` (refresh < 7 days before expiry), `expired`,
`revoked`, `missing`, `locked` (unlock or reconnect). The store state is
`available`, `locked` or `unsupported`. Tokens are generic Keychain
passwords under service `com.all-the-rest.instagram-planer`, one item per
account id; non-secret metadata is in the SQLite settings store. **Instagram
Login** (Graph Instagram) can refresh long-lived tokens with
`ig_refresh_token` when at least 24h old, unexpired and correctly scoped;
**Unified Login / BISU** (Graph Facebook) token lifetime is managed through
Meta's token API and is never refreshed by this tool. Do not mix tokens or
login paths. Known limitation: headless `security add-generic-password -w` briefly exposes the secret in the process list; `-A` is never used.

On non-macOS hosts (for example the Linux VPS) the store is `available` only
when `IGPLAN_TOKEN_KEY_FILE` points at a 32-byte key file outside the data
directory that is owned by the current user and accessible only by the owner
(mode 0600 or stricter, e.g. 0400); otherwise it stays `unsupported` (fail
closed). Create the key once and keep it private:

```sh
umask 077; head -c 32 /dev/urandom > ~/.config/instagram-planer/token.key
IGPLAN_TOKEN_KEY_FILE=~/.config/instagram-planer/token.key pnpm cli accounts status
```

Each account token is an AES-256-GCM file named `token-<sha256(accountId)>.json`
(0600 in the 0700 data directory); the account id is authenticated, so a
copied token file does not decrypt for another account. There is no plaintext
fallback and the key is never generated automatically - losing it means
reconnecting the accounts.

## 7. Rights (`rights set|import|confirm|reject`)

Colour is not permission. Rights are append-only, per asset **and** per
article/series; only the newest **confirmed** decision counts.

```sh
pnpm cli rights list [--asset <id>|--article <id>]
pnpm cli rights set --asset <id> --rights cleared --instagram --ai \
  --external allowed [--accreditation <text>] [--embargo-until <iso>] [--note <text>]
pnpm cli rights import --file <json>     # proposals only, never effective
pnpm cli rights confirm <decisionId>
pnpm cli rights reject <decisionId>
```

States: `unknown | cleared | restricted | denied`; external processing:
`unknown | allowed | denied`. Unknown, denied or restricted rights, a future
embargo or a missing flag block export/approval/publish. Instagram upload is
external processing (`--external allowed` plus `--instagram`); AI processing
needs `--ai`; a local export writes files only and does not need the external
flag. `approve --rights-unverified` only records that an operator cleared
*unknown* rights externally; it never overrides a recorded denial,
restriction, embargo or flag.

## 8. Exit codes and structured errors

`ERROR_CODES` are stable strings; `EXIT_CODES` are the process exits. Errors on
stderr are `<code>: <message>`; API errors are
`{ "error": { "code", "message", "details" } }` with HTTP status 401
(unauthorized), 404 (not found), 409 (conflict), 403 (policy/blocked), 400
(validation/usage), 503 (unavailable) or 500 (internal).

| Code | Exit | Typical cause |
| --- | --- | --- |
| `internal` | 1 | Unexpected failure; check logs, do not retry blindly. |
| `usage` | 2 | Missing/unknown command or flag. |
| `validation` | 3 | Offline check failed, bad ID/JSON, DST gap. |
| `not_found` | 4 | No DB/draft/article/media yet. |
| `conflict` | 5 | Stale revision, scheduler already running, link conflict. |
| `policy` | 6 | Consent missing, red/yellow/rights block, agent on human-only route. |
| `blocked` | 7 | Asset blocked by the trusted checker. |
| `unavailable` | 8 | Keychain locked/unsupported, tunnel SDK missing, Graph unavailable. |
| `unauthorized` | 9 | Missing/invalid session or agent token. |

## 9. Troubleshooting

| Symptom | What to do |
| --- | --- |
| `keychain locked: unlock or reconnect` | Unlock the login Keychain on the Mac, then `accounts refresh`/reconnect. A LaunchAgent may start locked; the run is skipped, never silently published. |
| Token store `unsupported` on non-macOS | `IGPLAN_TOKEN_KEY_FILE` is unset or unreadable. Point it at a 32-byte key file outside the data directory; without it the CLI fails closed. |
| `token key file is missing, unreadable or not exactly 32 bytes` | Restore the key file or create a new one (`umask 077; head -c 32 /dev/urandom > token.key`) and reconnect the accounts. The key is never generated automatically, and a symlink is never followed. |
| `token key file must be owned by the current user and readable only by the owner (mode 0600 or stricter)` | `chmod 600 <key>` (and fix the owner); 0400 is accepted too. A group/world-accessible key is refused, not silently tightened. |
| `stored token could not be decrypted; reconnect the account or restore the token key` | Key and token file do not match (wrong or rotated key, tampered or copied file). Restore the original key or reconnect the account; there is no plaintext fallback. |
| `token key file must not live inside the token directory` | Move the key out of the data directory - a backup of the data must not contain its own decryption key. |
| `local approval signing key is unavailable` | `keys/approval.key.pem` is unreadable, corrupt, a symlink (never followed) or not a key. Restore it from a backup; an existing key is never replaced automatically. |
| `approval key file must be owned by the current user and readable only by the owner (mode 0600 or stricter)` | `chmod 600 <dataDir>/keys/approval.key.pem` and fix the owner; 0400 is accepted too. A group/world-accessible key is refused, not silently tightened. |
| `approval key file is missing; …` | Restore the key from a backup. If it is truly lost, move the current pair (`keys/approval.pub.pem`, `keys/approval.signer`) **and** every per-fingerprint archive (`<fingerprint>.pub.pem`, `<fingerprint>.signer`) aside to create a new key: old approvals stay verifiable with their archived public keys but need a fresh approval. |
| `scheduler env file must be owned by the current user and readable only by the owner (mode 0600 or stricter)` | `chmod 600 ~/.config/instagram-planer/scheduler.env` and fix the owner; 0400 is accepted too. The app refuses to run with a group/world-accessible env file instead of trusting a possibly leaked Meta token. |
| `scheduler env file must contain one KEY=value per line (no shell syntax)` | Remove shell syntax from `scheduler.env`: no `export`, no quotes, no `$VAR`, no inline `#` comments (see the template). |
| `expired` / `revoked` token | Run `accounts refresh <id>` where supported; revoked or expired needs a fresh `accounts connect` and `link_meta_account` consent. Instagram Login refresh only for ≥24h old unexpired tokens; BISU is not refreshed here. |
| Tunnel/Meta failure | No fallback service is used. Keep the draft/export/job intact, check logs and `status`; re-consent with `start_tunnel` / `first_external_transfer` if revoked; remove only this tool's profile with `tunnel remove-profile`. A leaked image URL exposes at most the current job's images; a leaked OAuth redirect URI exposes no token (the code exchange needs the app secret). |
| Missed schedule | Late beyond tolerance is terminal `missed`; `status` shows it under *Aufmerksamkeit nötig*. The old approval is detached — create a new draft revision/approval/job. |
| Locked/unmounted volume | Ingest holds the file as `unknown`; re-mount and re-ingest. Identity revalidation blocks a changed file between check and copy; derivatives of later-blocked assets are revoked. |
| Incomplete archive coverage | Sync errors, missing video links or partial carousel children lower data quality; a "no hit" means "no match in the checked range". Complete the sync or make a conscious manual decision. |
| `conflict: scheduler already running` (exit 5) | Another pass holds `<dataDir>/scheduler.lock`; wait or check `owner.json`. Never run a second trigger; a stale lock is renamed aside after twice the lease. |
| `policy: operator consent required for …` (exit 6) | `pnpm cli consent grant <action>` or re-run interactively/with `--yes`. An agent cannot grant consent. `run-due` needs `start_tunnel` + `first_external_transfer` when credentials exist. |

## 10. Limitations and consent

- **Simulated vs real:** all automated acceptance checks use synthetic fixtures
  and mocks — no real credentials, Meta calls, relay traffic or private media
  ([acceptance.md](acceptance.md)). A
  first real Meta/OpenTunnel publish is a separate, consented manual step; no
  production post during development.
- **Open prerequisites:** real Meta/OpenTunnel consent and domain-reachability
  test. The image-child `sandbox-exec` canary passed on macOS 27 (#3); #30 is
  decided (App Sandbox rejected for Keychain exposure, `sandbox-exec` kept with
  explicit Keychain/trust denies and a documented residual risk). Approval
  signing (#31): the default Ed25519 file key is a host-file boundary on every
  platform (on Linux it is the only backend: owner-only mode, owner-checked,
  created once and never replaced). On macOS
  `IGPLAN_APPROVAL_KEYCHAIN=1` migrates it into a login-Keychain item whose ACL
  forces an OS confirmation on every read (afterwards the item stays
  authoritative: a missing item fails closed). Secure Enclave/Touch ID still
  needs an Apple Developer provisioning profile, and Linux/Windows
  user-presence backends remain open.
- **Six consent actions** (`pnpm cli consent list`): `link_meta_account`,
  `start_tunnel`, `first_external_transfer`, `mount_source`,
  `change_os_permissions`, `create_recurring_cost`. The last three have no
  enforcing call site yet and must be handled deliberately by the operator.
  No publish happens without a separate signed human approval.
- **Irreducible limits:** already transmitted bytes cannot be recalled; no face
  recognition or anonymity guarantee for yellow motifs; preview overlays and
  safe areas are approximations; sRGB cannot be verified locally; Instagram
  history is limited to the most recent ~10k media and stories to ~24h;
  containers expire after 24h and quotas come from the API.
- **One deliberate exception to "no external assets" (#102):** images of
  already published media are fetched from Instagram's CDN (the URL comes from
  the Graph API for the connected account) and cached locally under the data
  directory. The rule stays: local-first for the archive and the UI, no
  asset host other than Instagram/Meta's CDN, no Instagram archive selection
  for new posts. A failed fetch is a placeholder, never an error page.
- **Costs and dependencies:** the OpenCode subscription runs the agent; the
  OpenTunnel relay is opened only for a due job or an interactive OAuth
  connect (relay minutes are the real variable cost); Meta API itself is free
  but quota-limited (`content_publishing_limit`, never hardcoded). External
  dependencies are Meta Graph endpoints, the OpenTunnel client/relay, macOS
  Keychain, `launchd` and Node/pnpm. No hosted backend, no second chat, no
  automatic posting.
