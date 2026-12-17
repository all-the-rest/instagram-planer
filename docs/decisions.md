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
