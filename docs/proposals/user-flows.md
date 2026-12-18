# User flows – connection status, draft creation and agent control

**Status:** Teilweise umgesetzt (Konto-Chip, Agenten-Panel) · Anlage- und Login-Route: Empfehlung, nicht implementiert (#35, #36)

Basis: the current routes in
`src/app/routes.ts` (no account/login route, no draft-create route) and the
running app.

## Actors

- **Human operator** – web UI on loopback, plus the terminal for approval and
  account management.
- **Agent** – API with a capability token: may read and propose, never decide
  or publish.

## F0 – First contact: "Am I connected?"

**Today:** the connected account appears only inside the collapsible
operations panel. The header says nothing, so the user cannot tell whether
the tool is signed in. In fact `reisinger.pictures` *is* connected (unified
login); the web UI itself has no own login – the session token is embedded in
the served page.

**Proposed:**

1. Always-visible header chip with two states:
   - green: `Angemeldet als reisinger.pictures`
   - amber: `Kein Konto verbunden`
2. When no account exists, a card at the top of the gallery:
   `Nicht verbunden – Konto im Terminal verbinden` with the command
   `igplan accounts connect --login-method unified_login ...` and a copy
   button, plus `igplan accounts status` for the capability matrix.
3. The operations panel stays the detail view (accounts, token states,
   attention items).

**Constraint:** there is no API route for login, so the UI can only
instruct. A real "Mit Instagram anmelden" button needs a new server route
(OAuth from the web UI) – a separate, security-relevant decision.

## F1 – Create a draft

**Today:** `POST /api/v1/drafts` does not exist. Drafts are created by the
agent (or CLI) path; the web UI can only edit existing drafts.

**Proposed:** a `Neuer Entwurf` card at the end of the gallery that opens a
small sheet:

- "Entwürfe entstehen heute über den Agenten oder die CLI."
- A copyable example prompt for the agent:
  `Erstelle einen Entwurf aus den Bildern <IDs> mit Caption …`
- `Skill-Anleitung kopieren` (see F2).
- Later, once a create route exists: a real form (caption, account, media
  picker) and a `Serie → Entwurf` jump from the archive.

## F2 – Control with an agent (Hex pattern)

A `Mit einem Agenten steuern` panel (header or gallery), mirroring the Hex
screenshot:

- **Skill installieren** – copies the instruction for the agent. The skill
  lives at `.opencode/skills/instagram-planer/SKILL.md`; for other agents the
  file content is copied verbatim.
- **Example prompts**, each with a copy button:
  - `Prüfe meine Entwürfe und schlage kürzere Captions vor`
  - `Lege einen Entwurf aus der Serie Wintermarkt an`
  - `Fasse die offenen Entscheidungen zusammen`
- A hint that agent access requires `IGPLAN_AGENT_TOKEN` on the server, and
  that the agent may read and propose but never approve or publish.

## F3 – Daily review loop (already built)

Gallery → open draft → inspect (image / post tabs) → resolve yellow checks →
confirm people → accept/discard suggestions → next-step bar → release summary
→ `igplan approve` in the terminal. Each step should state what is done,
what is open and who acts (human or agent).

## F4 – Archive

Archive → ideas first → series cards with filters → `Serie merken` /
`IDs kopieren` → the agent creates the draft (F1/F2).

## F5 – Login, logout, expiry

- No logout in the UI; `accounts disconnect <id>` is a terminal action. The
  chip links to that hint.
- Expired token: the operations panel attention state is authoritative; the
  chip should show `Konto abgelaufen – igplan accounts refresh`.

## Open gaps (routes that would unlock real UI actions)

| Gap | Unlocks | Risk |
| --- | --- | --- |
| `POST /api/v1/drafts` | "Neuer Entwurf", "Serie → Entwurf" | low, no credentials |
| Account/login route | Instagram login/logout from the UI | high, OAuth + secrets |

Both belong in separate issues; until then the UI must instruct honestly
instead of pretending.

## Astra review (2026-12-18)

Verdict: the sketch addresses the right gaps, but the Leuchttisch must feel
like a tool for the photographer, not a CLI cockpit. Connecting an account is
rare setup; creating a draft is a core task.

- **F0/F5 merge into permanent infrastructure:** an always-visible header chip
  `[Avatar] @reisinger.pictures ✓ Verbunden ▾` (states: connected, multiple
  accounts, expiring, expired, not connected, server unreachable). Say
  "Verbunden", not "Angemeldet" – it is an Instagram connection, not a login
  to the local app. Never communicate state by color alone. The detail panel
  holds login method, expiry, capabilities, refresh/disconnect with terminal
  instructions; the operations panel stays the technical detail view.
- **Per draft:** the target account belongs on the gallery card, in the image
  stage and prominently in the release summary; changing it must be explicit
  and invalidate approvals.
- **F1 is the blocker (P1):** a real draft-creation route and form, from the
  gallery and from the archive. Until then, label honestly ("Entwurf über CLI
  erstellen"), never a fake "Neuer Entwurf" button.
- **F2:** a dedicated, always reachable agent panel that separates setup from
  daily example prompts. "Installationsanleitung kopieren" instead of "Skill
  installieren" while the button installs nothing. The agent contract cannot
  create drafts – example prompts must be executable (read, suggest, comment,
  archive sync).
- **F4 → F1:** the archive should lead into a draft creation instead of
  copying IDs by hand.
- **Login in the browser is P2:** the current problem is visibility of an
  existing connection, not a missing login method.
- **Missing states:** empty gallery (with "Archiv durchsuchen"), agent not
  configured, expired token (local editing stays, online functions lock,
  `accounts refresh` only if the login method supports it), server
  unreachable (global hint with retry – not a fake logout), parallel agent
  changes ("3 neue Vorschläge vom Agenten"), and returning from the terminal
  (refresh status and gallery, highlight new drafts).

## Product principles (end-user app, 2026-12-18)

- This is an end-user application for the photographer, not an operator
  console: simple, friendly, playful. Diagnostic depth stays available, but
  behind progressive disclosure instead of as the first language.
- Interactions come from the image work itself: opening or preselecting
  images should make the agent prompts contextual – the exact prompt follows
  the current selection instead of being a static example.
- The account identity must be verifiable at a glance: profile picture,
  username and connection state (server-side cached avatar, #37).
- Local-first means the data (images, archive, drafts) stays local and is
  never uploaded before publishing – not that nothing external may be shown.
  External URLs for display (for example the account avatar from Instagram's
  CDN) are explicitly allowed; fonts and icons should still not depend on a
  network.
- The agent is support, not the protagonist: its task rows live visibly on
  the page (Hex pattern: task title + exact prompt + copy button), not only
  behind a header dialog.

