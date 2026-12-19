# User flows – connection status, draft creation and agent control

**Status:** Teilweise umgesetzt (Konto-Chip, Agenten-Panel, Entwurfsanlage #35) · Konto-Login/-Trennung in der Oberfläche umgesetzt (#36)

Basis: the current routes in
`src/app/routes.ts` (account OAuth/disconnect routes added in #36;
draft-create route added in #35) and the running app.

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

**Update (#36):** the account panel now starts the official OAuth flow from
the web UI when the server has `IGPLAN_APP_ID`/`IGPLAN_APP_SECRET`; the app
secret and the token stay in the server process. Without those variables the
UI keeps the terminal instructions above. Approval, export and publishing
stay terminal-only.

## F1 – Create a draft

**Implemented (#35):** `POST /api/v1/drafts` is a human-session route;
`{ format, accountId?, caption?, assetIds, sourceRef? }` returns a revision-0
draft. Red/unknown assets are rejected, yellow assets keep the post-wide handle
rule. The gallery has a `Neuer Entwurf` form (format, caption, account, media
checkboxes plus manual asset IDs) and archive series cards offer
`Aus Serie Entwurf erstellen`. Draft creation stays a human action; the agent
still only reads and proposes.

**Known gap:** without a dedicated asset-list route the picker only shows
confirmed archive photo links and images already used in drafts; other asset
IDs can be pasted into the manual field.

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
`IDs kopieren` → `Aus Serie Entwurf erstellen` links the draft to the series
(F1). The agent may still propose archive links only (F2).

## F5 – Login, logout, expiry

**Implemented (#36):** the account panel offers `Instagram verbinden` /
`Verbindung erneuern` (one background OAuth flow at a time; progress and
result are polled from `GET /api/v1/accounts/oauth/status`, `Abbrechen`
closes the callback listener) and `Trennen` with a typed-username
confirmation (`POST /api/v1/accounts/:id/disconnect`). The routes are
human-session only and reuse the accounts service; the browser never sees
the app secret or a token. They need `IGPLAN_APP_ID`/`IGPLAN_APP_SECRET`
(optionally `IGPLAN_OAUTH_LOGIN_METHOD`, `IGPLAN_OAUTH_REDIRECT_URI`,
`IGPLAN_OAUTH_CONFIG_ID`) in the `igplan serve` environment – otherwise the
panel shows the terminal fallback.

- Expired token: the operations panel attention state is authoritative; the
  chip should show `Konto abgelaufen – igplan accounts refresh`.

## Open gaps (routes that would unlock real UI actions)

| Gap | Unlocks | Risk |
| --- | --- | --- |
| ~~`POST /api/v1/drafts`~~ | done in #35: "Neuer Entwurf", "Serie → Entwurf" | low, human session only |
| ~~Account/login route~~ | done in #36: connect/refresh/cancel and confirmed disconnect | high, OAuth + secrets, human session only |

Both were delivered as separate issues (#35, #36).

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
- **F1 was the blocker (P1)** – historical Astra note from 2026-12-18: the
  creation route was missing then. It is now implemented in #35 (gallery form
  and series shortcut), including the honest labelling.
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

