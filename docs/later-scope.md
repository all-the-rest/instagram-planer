# Later scope

**Status:** Empfehlung, nicht implementiert (backlog; nothing selected)

These are candidates for later versions, not part of the first release. They
are documented here instead of being half-built: each one gets its own scoped
issue (with an updated threat model and tests) only when it is actually
selected.

## Reels

- Needs clarified audio/rights (music licensing is a separate legal question),
  premade video upload only if the API supports it, preview with playback,
  cover, right action bar and bottom text, and only supported fields.
- Keep capability-checked per account/login; the publish pipeline already
  refuses reels today (`unsupported_format`).

## Insights

- Only supported metrics, and only when the account has them: `online_followers`
  currently needs at least 100 followers and is limited to 30 days.
- Unavailable data is `unknown`, never zero. Separate by format and topic.
- No fake "optimal minute" claims; additional scopes only when explicitly
  requested.

## Additional Lightroom classification sources

- More classification sources and mappings, each re-tested on
  preset/label/format change. The `classification.holdUnlabeled` rule stays
  available: while it is on, an unmarked image can never yield green.

## Dynamic virtual mount (macFUSE/FSKit)

- Only when copy overhead is a proven problem. Listing and direct access must
  enforce exactly the same rules as the static path, and it must never be the
  sole security boundary.

## Alternative HTTPS transport

- An explicitly configurable alternative to OpenTunnel, with its own threat
  model and acceptance tests. No unasked handoff to a third-party service;
  the per-job image listener and the OAuth callback stay the only routed
  surfaces.

## Rule

Each selected extension starts with its own issue, an updated threat model
and a test plan (see `docs/acceptance.md`) before implementation.
