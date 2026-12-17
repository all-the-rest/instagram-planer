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
   existing OpenCode/opencode-go setup. An MCP adapter is only evaluated later
   if it provides a concrete benefit.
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
  Increment 1 (this model) adds only the store, the emergency-stop coverage and
  the operator view – there is no job↔target link yet and no production code
  creates targets. Increment 2 introduces the link when it moves execution
  onto target rows, one execution per target; from then on `publish_jobs` is
  legacy/derived. Until then, a delivery decision is never stored as two
  independent truths because targets are not yet written in production.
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
  State changes are not lease-gated at the store layer (same as `updateJob`);
  the increment-2 executor must hold the lease. A `needs_reconcile` target is
  resolved by a human setting it back to `approved` (retry) or `published`
  (outcome confirmed); a dedicated reconcile routine is increment-2 work.
- Only the draft's current `approved_revision` is due or leasable: older
  target revisions stay as history but can never execute again. The same
  guard applies to lease renewal.
- Stop-all parks `planned`/`approved`/`publishing` targets only. A `failed`
  target stays parked for a human retry decision, exactly like a failed job.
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

## Open points to resolve during implementation (tracked in issues)

- Concrete Meta login path for the real account (Instagram Login vs Unified
  Login/Facebook Login) and exact scopes; affects token lifetime/refresh, story
  publishing, collaborations and host names. *(Login path decided 2026-12-17:
  Unified Login; see docs/architecture.md §7.)*
- Facebook Page target (#29): the Page asset must be assigned to the system
  user and the Page scopes added to the dashboard configuration before a Page
  token can be derived from `/me/accounts`.
- Whether a Meta export contains needed older media and which recognized
  formats are supported.
- Actual publication evidence for a website article (deploy manifest/manual
  flag/alias mapping); MDX alone does not prove public reachability.
- Feasibility of user-presence-protected approval signing (Keychain/Secure
  Enclave/separate private process) on the target Mac; fallback documented.
- Best process sandboxing on macOS for the minimal image child without relying
  on deprecated `sandbox-exec`.
- Whether React is worth its build complexity versus embedded HTML/JS.
- Concrete OpenCode/opencode-go model and cost budget for visual selection;
  cached by content hash; fallback manual.
- Meta/OpenTunnel real-world integration acceptance and domain reachability;
  only after separate consent.
