# Decisions and open points

**Status:** Partly implemented — planning decisions settled; transport (#18) implementation in progress; consent-based Meta/OpenTunnel test still open (the macOS sandbox runtime proof passed on macOS 27, #3).

## Settled planning decisions (from user clarification)

1. **Repository:** `all-the-rest/instagram-planer`, public, English docs/issues.
2. **Core is generic.** Personal website layout, private media, paths and
   filesystem filtering scripts stay outside this repository. They connect
   through explicit source/eligibility plugin contracts. Red-image filtering can
   be implemented by a plugin/mount (possibly developed here independently, or
   supplied externally).
3. **Runs directly on the Mac**, not inside a mandatory VM. The threat focus is
   that someone reaching the machine via OpenTunnel cannot get access to the
   host or control app. Keep the design as portable as practical; macOS first
   for keychain, scheduler and launcher.
4. **Tiny "dumb" image server.** Use the smallest practical technology for the
   temporary web server to avoid exposing a complex/outdated server stack.
5. **Official OAuth only, multi-account capable.** Login happens through the
   official Meta/Instagram OAuth API; accounts can be selected if more than one
   is connected. Tokens must be stored and refreshed; the plan uses macOS
   Keychain per account plus login-path-specific refresh and explicit reconnect.
6. **AI integration is a fixed OpenCode skill + CLI/local API** using the
   existing OpenCode/opencode-go setup. An MCP adapter was evaluated and
   implemented as a thin Streamable-HTTP adapter over the same Agent API (#54).
7. **Eligibility behaviour.** Red blocks a post; yellow or green can be drafted;
   a yellow post requires explicit manual confirmation that depicted persons
   are not named. An advisory decision model/rule check may assist, but manual
   review is always required.
8. **No human login for the local tool.** The local UI/CLI need no user account
   login; only the temporary image endpoint is publicly reachable and uses
   unguessable per-file IDs. Loopback binding, Host/Origin checks and capability
   tokens remain engineering safeguards, not a user-facing login.

## Technology choices derived from org conventions and hidden skills

- **TypeScript on Node** for portability and the local bundle requirement.
- **pnpm with version ranges and a lockfile; no exact pins** (`node-deps`).
- **SQLite** for local state; allowed copies and large previews separate.
- **Minimal Node `http`** (or comparably minimal built-in server) for both
  loopback app and isolated image listener; no static directory serving.
- **React + Vite + Lingui** if React materially simplifies the preview
  (`react-i18n`: German UI, English code/docs, compiled catalog, extract/
  compile gate); otherwise embedded HTML/JS. Decided in the scaffold issue.
- **macOS Keychain via `security`** (avoid archived `keytar`; avoid `-A`).
  Implementation note (#9): headless `security` has no reliable stdin password
  mode, so `add-generic-password -w <secret>` briefly exposes the value in the
  process list. We use `execFile` with argument arrays, never log arguments and
  never use `-A`; the residual argv exposure is documented in
  docs/security-model.md and is not claimed as solved.
- **`launchd`** as the single reliable scheduler trigger on macOS; optional
  `.app` launcher per `macos-launcher`.
- **Tests per stack** (backend/logic and UI E2E), canonically gated with
  ratchet gates (`project-gates`) and `AGENTS.md`/skills marker when code work
  starts.

## Dual-target publishing model (#29, decided 2026-12-17)

- **Delivery ledger (decided target architecture, staged):** `publish_targets`
  is decided to be the authoritative record for delivery (one row per
  destination and approved revision: Instagram and/or Facebook Page).
  Increment 1 added the store, the emergency-stop coverage and the operator
  view. Increment 2 moves execution onto target rows (one execution per
  target) while the job path still exists: the scheduler enforces one delivery
  authority per draft (see below), so a delivery decision is never executed
  twice. The full job↔target link – `publish_jobs` derived from targets – is a
  later slice; until then jobs and targets stay separate rows with the
  scheduler precedence rule as the bridge.
- **State mapping** (target ↔ job): `planned` = prepared, not yet approved
  (never in the due list),
  `approved` ≈ `scheduled`/approved, `publishing` ≈ `publishing`,
  `published` ≈ `published`/`published_with_warnings`, `failed` ≈ `failed`,
  `needs_reconcile` ≈ `status_unknown`, `missed` ≈ `missed`,
  `cancelled` ≈ `stopped`. `manual_finish` has no target equivalent (a story
  needing manual stickers stays a job-level state). Targets never auto-retry an
  unknown outcome: `needs_reconcile` requires a human reconcile, exactly like
  `status_unknown` for jobs. A NULL `due_at` means "due immediately", the same
  as a NULL `scheduled_utc` for jobs – never "never due".
- **Leases:** targets are claimed with a compare-and-set
  (`acquirePublishTargetLease`), never by an unconditional write; `approved`,
  `publishing` and `failed` (explicit retry) are leasable, nothing else.
- **Terminal states:** `published`, `cancelled`, `missed` – a later transition
  may only re-set the same state, and terminal rows are never due again.
- **One fact, two mirrors:** the `needs_reconcile` integer column mirrors the
  `needs_reconcile` state and is enforced by a CHECK; it is never set
  independently. Stop-all parks every target that is neither terminal nor
  already `needs_reconcile`, beside the jobs: one that was publishing becomes
  `needs_reconcile` (its external outcome is unknown and a later reconcile may
  still record the true result), everything else unsent becomes `cancelled`.
  An uncertain target is never touched again by stop-all – it is already
  locked against automatic publishing and must stay reconcilable.
- **Store primitive vs execution contract:** `createPublishTarget` is a store
  primitive like `createJob`. It starts only at `planned` or `approved` and
  binds a cited approval to draft, revision, account and media hashes, but the
  approval gate itself (signature and active-approval check) is enforced by
  the pipeline before leasing, exactly as `verifyApproval` does for jobs.
  `setPublishTargetState` accepts an optional lease fence: the executor
  always passes it, while human actions (retry/confirm) do not. A
  `needs_reconcile` target is resolved by a human confirming it as
  `published`; setting it back to `approved` never clears its guards, so it
  can only proceed when no publish was attempted (otherwise a fresh approval
  is needed). A dedicated reconcile routine is increment-2 work.
- Only the draft's current `approved_revision` is due or leasable: older
  target revisions stay as history but can never execute again. The same
  guard applies to lease renewal.
- Stop-all parks `planned`/`approved`/`publishing` targets only. A `failed`
  target stays parked for a human retry decision, exactly like a failed job,
  and appears in the operator overview's attention list beside `missed` and
  `needs_reconcile`.
- A terminal target (published/cancelled/missed) is never revived; retrying
  the same destination and revision needs a new draft revision/approval.
  Rebinding an approval on the same row is increment-2 work.
- V4 was extended (extra CHECKs, dropped draft index) before this series was
  ever pushed or released: no database outside local development applied the
  earlier text, and local DBs from the series must be recreated. From the
  first release on, the persisted V4 schema is frozen (snapshot test).
- **Captions and scope** (user decisions 2026-12-17): mirror the base caption
  with an optional per-target override; Instagram is the primary platform and
  the Facebook Page a downstream separate target; the first scope is feed
  photo, feed carousel and story with realistic preview overlays; media
  delivery for both targets goes through the short-lived tunnel URL (one code
  path).

- **Target pipeline contract (#29 increment 2):** `runPublishTarget` verifies
  the signed approval and its binding (draft, revision, account, media hashes)
  BEFORE any lease or Graph call, then claims the lease with the store CAS.
  It re-evaluates export hashes, the policy gate and rights at run time, and
  persists an intent (attempt flag) before every publish POST; container ids
  are persisted after their creation POST (a crash can leave an orphan
  container, never an unrecorded publish). A clear pre-publish failure becomes
  `failed`; an ambiguous outcome becomes `needs_reconcile` and is never
  retried automatically. Collected warnings are kept in
  `steps_json.warnings`; `container_id` stays unused because `steps_json` is
  the complete container record (drop it in a later migration), and archive
  feedback for target publishes is a later increment. Parking a target from
  outside its lease (`failed`/`missed`) is lease-aware (`parkPublishTarget`)
  and only touches not-yet-sent rows (`planned`/`approved`/`failed`): a
  concurrent publisher is never overwritten, and an in-flight or uncertain
  outcome is never hidden behind a terminal state. A human setting a
  `failed` target back to `approved` (with no active lease) clears the attempt
  guards and containers only when nothing was published; with published
  evidence (e.g. a story page) the guards stay and the run resumes. A
  `needs_reconcile` retry never re-arms: uncertainty is resolved by
  confirming the post or by a fresh approval.
- **Platform scope of increment 2:** Instagram supports feed, carousel and
  story through the shared container phase (the same double-publish guards as
  jobs). Facebook Page supports single-photo feed posts; other formats fail
  closed with an explicit message until they are implemented.
- **One delivery authority per draft (increment 2, first slice):** while both
  paths exist, the scheduler enforces that a draft with a live publish target
  never delivers through its job. Live means: not `cancelled`, not `planned`
  (a planned target has no delivery path yet), and approved for the draft's
  current revision. A pending job is parked as `stopped` (never an in-flight
  one), and a target is not run while any of the draft's jobs is
  `publishing`/`status_unknown` (lease or not) or holds recorded published
  evidence; an Instagram target is also not run when the job already
  published the same revision. The authority is draft-wide while delivery is
  platform-scoped, so a Facebook-only target also suppresses an Instagram
  job; that is intentional for the transition slice. The store lease CAS
  refuses an in-flight job's draft as a backstop, but the rule itself lives
  in the scheduler, so direct library callers of both pipelines are not
  covered. The full job↔target link (jobs derived from targets) remains a
  later slice.
- The destination external id is operator-set and not cross-checked against
  the account's `external_account_id`; the approval binds the internal
  account. A cross-check belongs to the multi-account slice.
- The scheduler lock is heartbeated (`touch`) at every processed item, so a
  pass that runs longer than the staleness window keeps its lock while a
  crashed pass stops renewing and becomes stale. A single item that polls
  longer than the window can still let a second pass start; the per-target
  lease (not the lock) is what prevents double publishing.
- **Caption overrides fail closed:** an override that differs from the draft
  caption is refused at publish time, because the signed approval covers the
  draft caption only. Overrides need their own approval binding in a later
  increment; until then the draft caption is approved again instead.
- **One social rights use case:** the rights model has `instagram` as its only
  social use case, so Facebook Page targets are evaluated under it until a
  separate use case exists.
- **Answers to the #29 open questions (confirmed by the operator
  2026-12-19):**
  - **Page token:** derive it from the stored long-lived user token via
    `GET /me/accounts`; no separate Page connection in this increment. Only
    the Page id is persisted as the target destination. The Page token itself
    is never written to the Keychain or the DB: it is held in an in-memory
    client map for the duration of a `run-due` pass and re-derived at the
    start of every run (there is no expiry check yet). Only the long-lived
    user token lives in the Keychain-backed store. A missing Page currently
    leases the target and settles it as `failed`; a pre-lease refusal would be
    a proposed behavior change, not current behavior. A separate Page
    connection is revisited only if another portfolio's Pages must be
    reached.
  - **Captions:** mirror the draft caption only. A per-target override stays
    unusable until the approval payload binds the target caption (per-target
    hash); today's fail-closed refusal remains.
  - **Formats:** Instagram feed photo/carousel/story and Facebook
    single-photo feed are the first scope; video/Reels need their own
    permissions, container flow, processing time and consent, so they are a
    separate increment. Unsupported formats fail closed with an explicit
    message.
  - **Public media URL:** short-lived, unguessable tunnel route only, one code
    path for both targets; no public object storage. The route lives only for
    container creation/poll and closes on success, abort or deadline; the URL
    is never logged or persisted. Residual risk: during the window anyone with
    the URL can fetch the image (Meta must fetch it, so auth is impossible);
    mitigated by a short TTL, no listing and no reuse across revisions.

## Approval signing boundary (#31, decided 2026-12-18)

- **Goal:** an OS user-presence proof for the approval key, so a process
  running as the operator without the operator's presence cannot sign an
  executable approval. The canonical payload and the publish-time
  re-verification do not change: publishing verifies with the public key only.
- **One platform-neutral signer interface** (`src/approval/signer.ts`): kind,
  fingerprint, public key, capabilities (`userPresence`, `exportable`) and the
  stored label `kind:fingerprint`. The file key is the first implementation
  (`local-key`, no user presence, exportable). `userPresence` is true when
  the OS authorizes access to the key: a confirmation before the key load
  (macOS `keychain-prompt`) or per signature where hardware proves presence
  (Secure Enclave/Touch ID). A login-session store (Secret Service, DPAPI)
  reports false and is documented as a weaker boundary.
- **Delivered in increments:** (1) the interface and the file key on every
  platform; (2) the macOS Keychain-confirmed signer (`keychain-prompt`, an OS
  authorization per key load); (3) Secure Enclave/Touch ID (needs an Apple
  Developer provisioning profile), Linux Secret Service and Windows DPAPI
  backends, each failing closed when its OS store is unavailable. The macOS
  backends and their runtime proofs remain platform work.
- **Migration:** existing approvals keep the `local-key:<fingerprint>` label
  and stay verifiable with their retained public key. A new signer kind is an
  additive prefix; an unknown prefix never verifies (fail closed). An
  OS-backed signer is a NEW key: Secure Enclave keys are generated inside the
  store and never equal the file key, so old approvals are not re-signed and
  new approvals carry the new label. Every signer archives its public half
  and label per fingerprint (`keys/<fingerprint>.pub.pem`/`.signer`, never
  overwritten) and records the current pair (`keys/approval.pub.pem`/
  `approval.signer`) through `src/approval/signer-archive.ts`, so a signer
  switch keeps old approvals verifiable and publish-time verification never
  needs the private key or user presence; only the private key lives in the
  OS store.
- **Algorithm agility moved to increment 2:** the canonical payload and the
  Ed25519 signature scheme do not change here. Secure Enclave keys are P-256,
  so the OS backend increment must add key-type/algorithm support to the
  signer and verification (or a documented envelope) before it can ship.
- **Fallback:** if no OS boundary is available, the documented limitation
  stands (host-file boundary) unless the operator runs a separate private
  signing process. The CLI never silently downgrades: the signer reports its
  capabilities and the docs state the implemented boundary.
- **macOS without an Apple Developer account (2026-12-19):** Secure Enclave
  keys need a provisioning-profile entitlement - ad-hoc signing either fails
  with `errSecMissingEntitlement (-34018)` or, with a manually added
  `keychain-access-groups`, aborts the process at exec. The alternative is the
  `keychain-prompt` signer: the Ed25519 key is a login-Keychain generic
  password whose ACL trusts no application that can read it (`-T ""` removes
  the creator's default access), so every read goes through the OS
  confirmation dialog (Touch ID or the keychain credential). Enabled with
  `IGPLAN_APPROVAL_KEYCHAIN=1` on macOS; an existing file key is imported and
  the plain file removed. On later runs the item's presence (attribute query,
  no prompt) keeps the keychain path active, so neither unsetting the env flag
  nor deleting the marker falls back to a fresh file key. Limits: OS-mediated
  confirmation, not a guarantee that biometrics were used ("Always allow" can
  persist trust); the PEM is in `-w` argv while the child runs, so a process
  that can observe argv can capture it once and sign later; a same-principal
  attacker who can write the data directory can pre-seed a key before the
  first migration. A dismissed or timed-out dialog fails closed.

## Image-child confinement (#30, decided 2026-12-19)

- **Goal:** the internet-reachable child must not read the operator's files,
  Keychain items or tokens, even though it runs as the operator.
- **App Sandbox evaluated on macOS 27.2.1/arm64:** a minimal signed helper
  bundle (`app-sandbox`, `network.server`, read-only exceptions for the node
  install and source dirs) confines the filesystem (`$HOME` canary denied,
  project sources readable, loopback server reachable from the parent) but a
  probe could still read a login-Keychain generic password. A
  `keychain-access-groups` entitlement without a team-signed provisioning
  profile kills the process at exec. App Sandbox is therefore not the sole
  boundary.
- **Decision:** keep `sandbox-exec` and narrow it: explicit
  `(deny mach-lookup ...)` for `com.apple.securityd`,
  `com.apple.securityd.xpc`, `com.apple.trustd`, `com.apple.trustd.agent` and
  `com.apple.SecurityServer` after the broad grant (SBPL is last-match-wins,
  so the denies are placed last). The child can only exec the node binary,
  gets no tokens and cannot read `$HOME` (runtime canary). The Keychain deny
  is runtime-proven by a darwin canary: a sandboxed probe reads a throwaway
  keychain item when the deny lines are removed and cannot when they are
  present (decisive service: `com.apple.SecurityServer`, manually probed).
- **Residual risk:** `sandbox-exec` is deprecated and unsupported. A dedicated
  low-privilege user plus launchd job needs an admin-created account and stays
  future work. Approval user presence is #31.

## Open points to resolve during implementation (tracked in issues)

- Concrete Meta login path for the real account (Instagram Login vs Unified
  Login/Facebook Login) and exact scopes; affects token lifetime/refresh, story
  publishing, collaborations and host names. *(Login path decided 2026-12-17:
  Unified Login; see docs/architecture.md §7.)*
- Facebook Page target (#29): Page discovery works since 2026-12-18 (Page
  shared with the app, Page token derivable from `/me/accounts`, and
  `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` granted via
  the "Manage everything on your Page" use case). Page publishing itself is
  still unverified: it waits for the first consented real post.
- Whether a Meta export contains needed older media and which recognized
  formats are supported.
- Actual publication evidence for a website article (deploy manifest/manual
  flag/alias mapping); MDX alone does not prove public reachability.
- User-presence-protected approval signing (#31): the platform-neutral
  interface, the file key and the macOS `keychain-prompt` signer are
  implemented; Secure Enclave/Touch ID (needs an Apple Developer provisioning
  profile), Linux Secret Service and Windows DPAPI backends and their runtime
  proofs remain open. Fallback documented.
- Process sandboxing on macOS for the minimal image child: decided
  2026-12-19 (#30) to keep `sandbox-exec` with explicit Keychain/trust denies
  after App Sandbox was measured not to confine the login Keychain; residual
  risk documented in `docs/security-model.md`.
- Whether React is worth its build complexity versus embedded HTML/JS.
- Concrete OpenCode/opencode-go model and cost budget for visual selection;
  cached by content hash; fallback manual.
- Meta/OpenTunnel real-world integration acceptance and domain reachability;
  only after separate consent.
