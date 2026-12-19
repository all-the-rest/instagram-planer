# Acceptance matrix and release report (A–D)

**Status:** Done

This document maps every criterion in issue #22 (stages B, C and D) to an
automated test or an explicit manual check. It also carries the release report
template. All automated checks use synthetic fixtures, loopback-only mock
servers and the local SQLite store: **no real credentials, no Meta calls, no
OpenTunnel relay, no production posts and no private media**.

## Running it

- `pnpm acceptance` — only the harness self-test and the B/C/D acceptance
  suites (`tests/acceptance*.test.ts`).
- `pnpm check` — strict TypeScript plus the full suite (existing tests stay
  green; the acceptance suites are additive).

Harness (test-only, never in `src/`):

| File | Purpose |
| --- | --- |
| `tests/harness/meta-graph-mock.ts` | `FakeMetaGraph` / `createMetaGraphMock(script)`: paged GETs and cursors, carousel children, per-path HTTP-like errors, rate limits, container status sequences, publish warnings / `config_issue`, quota in both shapes, media details, token refresh/revocation errors, call log. |
| `tests/harness/oauth-mock.ts` | Loopback `node:http` server on port 0: `/authorize` (code + state echo), `/token` (short→long exchange, refresh, revocation), injected 401 errors, `assertStateEcho` / `assertLocationState`, loopback-only redirect and Host guard. Future #9 tests can reuse `startOAuthMock()`. |
| `tests/harness/tunnel-mock.ts` | Simulated SDK surface: connect URLs, tracked close/dispose/remove calls, disconnect/reconnect and abort events, failure injection; `ImageFetchClient` for repeated and parallel image fetches. |
| `tests/harness/fixtures.ts` | Small shared repo/approval/publish fixture builders (synthetic JPEGs, in-process sessions). |
| `tests/harness/jpeg.ts` (existing `tests/helpers/jpeg.ts`) | Synthetic JPEGs with correct dimensions; no real photos. |

`tests/acceptance-harness.test.ts` exercises the three harnesses directly,
including the OAuth state-mismatch rejection the future #9 client must also
enforce. A mock cannot prove a *client* rejects a bad state; that remains a
#9 test obligation once the flow module exists.

## Acceptance matrix

Legend: **A** = automated locally and in CI; **S** = simulated (mock/fixture,
no real service); **M** = manual, consented real-world check. Test references
are `file:test name`; where several are listed, any one covers the criterion
and the rest are corroborating existing suites.

### A — Protection (#6)

All A fixtures are synthetic JPEGs; no real shoot is read. `revalidateAsset`
(`ingest revalidate --asset <id> --volume-root <r> --profile <profile.json>`) re-checks
one asset against its source, its volume identity, the resolved path
containment and its stored content hash; a red decision revokes the derivative,
a hold keeps it but blocks every use through the unknown classification, and a
later green result rebuilds a missing derivative.

Revalidation runs automatically before a publish when the scheduler is started
with `--volume-root <r> --profile <profile.json>` (#33): the publish job and the
publish target call it before any graph call or image session and fail closed on
a red, unknown, mismatched or ejected source. Without the flags it stays an
explicit host-side step, so a source change is not detected. The A8 test proves
that *once recorded* the red state blocks export, publish and approval
verification, and the publish tests prove the automatic hook blocks before the
graph.

| # | Criterion | Automated test | Mode |
| --- | --- | --- | --- |
| A1 | Red filename variants (case, Unicode, hyphen, multiple extensions) never read/decoded/hashed/thumbnailed | `tests/acceptance-a.test.ts:A: red filename variants are never read, decoded, hashed or stored`; `tests/policy.test.ts:red filename variants are detected` | A |
| A2 | Neutral name + embedded red blocks | `tests/acceptance-a.test.ts:A: a neutral filename with an embedded red label is blocked and not stored`; `tests/ingest.test.ts:embedded red label is blocked and not stored` | A |
| A3 | Yellow name + red metadata and reverse fully block | `tests/acceptance-a.test.ts:A: yellow name with red metadata and red name with yellow metadata both stay blocked`; `tests/policy.test.ts:red wins over yellow in any combination` | A |
| A4 | Yellow private name only in the private window; no identifying tag/link/co-author | `tests/acceptance-a.test.ts:A: a yellow asset's private name stays in the private window and never reaches the agent view`; `tests/policy.test.ts:yellow post with person tags, collaborators or handle is blocked` | A |
| A5 | Normal unmarked export usable after confirmation | `tests/acceptance-a.test.ts:A: a normal unmarked export is usable after the profile is confirmed` | A |
| A6 | Corrupt/unclear profile private diagnosis | `tests/acceptance-a.test.ts:A: corrupt bytes and an unconfirmed profile are held with a private diagnosis`; `tests/ingest.test.ts:malformed JPEG is held, never stored` | A |
| A7 | Volume eject does not swap another disk's file in | `tests/acceptance-a.test.ts:A: an ejected or swapped volume cannot be re-used under the same path`; `tests/ingest.test.ts:same filename on two volumes yields two distinct assets` | A |
| A8 | Allowed image re-exported red after scheduling blocks the post and revokes the derivative | `tests/acceptance-a.test.ts:A: a source re-exported red after approval turns the asset red and blocks the post`; `tests/publish.test.ts:red asset found after approval fails verification with no graph calls` | A/S |
| A9 | Red returning with known provenance stays blocked; unknown source held privately | `tests/acceptance-a.test.ts:A: red returning with known provenance stays blocked; an unknown source is held privately` | A |
| A10 | Forged approval / unassigned ID / arbitrary path rejected | `tests/acceptance-a.test.ts:A: forged approval, unassigned asset id and an arbitrary derivative path are rejected`; `tests/approval.test.ts`, `tests/export.test.ts` | A |
| A11 | No access to origin folders, combined mount, private mapping, secrets or old caches from the real agent context | Automated agent-surface part: `tests/acceptance-a-isolation.test.ts` (agent reads carry opaque ids only, human-only routes refuse an agent token even with all capabilities, preview serving stays on the registered green/yellow register) plus the darwin sandbox canary (`tests/transport.test.ts`) and the media-route confinement (`tests/server.test.ts`, `tests/export.test.ts`). Manual: the real-mount canary procedure below | M/A |

**Manual A11 procedure (documented, not automated):** from a real OpenCode
session with the production mounts configured, try to read a canary inside the
origin folder, the combined mount, the private mapping and an old cache via
shell, file search, the image tools and the browser. Expected: shell/search are
blocked by the mount rules, browser cannot navigate to the private paths, and
the agent API returns opaque asset IDs only. Record the date, the commands and
the (redacted) results in the report; never paste private names into the issue.

### B — Archive, provenance, coverage, ideas

| # | Criterion | Automated test | Mode |
| --- | --- | --- | --- |
| B1 | Multi-page abort/resume | `tests/archive-sync.test.ts:aborted paging resumes from the checkpoint with the same stock and no duplicates` | A/S |
| B2 | 17-photo article, 5-photo carousel | `tests/acceptance-b.test.ts:B: a 17-photo article has one post, five confirmed carousel uses and twelve candidates` | A/S |
| B3 | Late retrospective | `tests/acceptance-b.test.ts:B: a late retrospective is matched by URL and keeps its real timestamp`; `tests/matching.test.ts:two terms need a near event date; a far date is no hit` | A/S |
| B4 | Reel / collab / expired story / mere tag provenance | `tests/acceptance-b.test.ts:B: reel, collaboration, current-only story and mere tags keep distinct provenance`; `tests/coverage.test.ts:story-only presence is story_reel_or_collab and not covered by own_feed`; `tests/publish.test.ts:container EXPIRED fails with no publish attempt` | A/S |
| B5 | Missing video link / partial import | `tests/acceptance-b.test.ts:B: a missing video link and a partial import lower quality without inventing a hit`; `tests/archive-sync.test.ts:incomplete carousel child list is reported as a warning` | A/S |
| B6 | Rejected link survives re-import / moved article | `tests/acceptance-b.test.ts:B: a rejected link survives re-import and an article move keeps the decision`; `tests/matching.test.ts:manual confirmed decision survives re-matching and contradictions are reported`; `tests/sources.test.ts:moved article paths are merged via aliases` | A/S |
| B7 | Anniversary with planned duplicate / blocked images | `tests/acceptance-b.test.ts:B: an anniversary idea hides a planned duplicate and a blocked series`; `tests/ideas.test.ts:anniversary within the window is an idea with explanation` | A/S |
| B8 | Sync after own publish | `tests/acceptance-b.test.ts:B: sync after an own publish keeps the confirmed link and adds no duplicate`; `tests/publish.test.ts:feed happy path: one container, poll->publish, archive links, session stopped` | A/S |

### C — Editorial, approval, export

| # | Criterion | Automated test | Mode |
| --- | --- | --- | --- |
| C1 | Empty review list + repeated cover | `tests/sources.test.ts:missing review list or unresolved images are counted, not hidden`; `tests/sources.test.ts:cover in gallery is reported once as cover but stays in the gallery order` | A/S |
| C2 | 9-photo folder → 3 contact sheets, unique IDs, no website/Git write | `tests/acceptance-c.test.ts:C: a nine-photo folder yields three unique contact sheets and writes no files`; `tests/editor.test.ts:contact sheets group into 2x2 with unique IDs and empty slots omitted` | A/S |
| C3 | Human text edit + agent order suggestion preserves text | `tests/editor.test.ts:accepting a suggestion applies only targeted fields and preserves other edits`; `tests/api.test.ts:comments and suggestions: idempotent delivery, stale suggestion discarded on accept` | A/S |
| C4 | Two photos, different alt/tags, swapped | `tests/acceptance-c.test.ts:C: swapping two photos keeps each alt text and its own person tags`; `tests/store.test.ts:reorder keeps each image's identity, alt text and tags` | A/S |
| C5 | Unsupported story link/collab → clear message + manual export | `tests/acceptance-c.test.ts:C: an unsupported story collaboration is refused clearly and manual export still works`; `tests/coverage.test.ts:story-only presence is story_reel_or_collab and not covered by own_feed` | A/S |
| C6 | No credentials → approval local only | `tests/acceptance-c.test.ts:C: approval without Meta credentials stays a local signed record`; `tests/approval.test.ts:CLI approve signs on a seeded DB and status/stop-all read the overview`; `tests/scheduler.test.ts:no Meta credentials skips a due job but still marks a late job missed` | A/S |
| C7 | Browser automation approval rejected | `tests/approval.test.ts:approval/export/preview/stop-all HTTP routes are gone, even with a valid session`; `tests/approval.test.ts:the loopback UI only points to the terminal for approval/stop actions` | A/S |
| C8 | DST / late start / parallel scheduler / timeout | `tests/scheduler.test.ts:DST fold and gap warnings are reported for all scheduled jobs`; `tests/scheduler.test.ts:job late beyond tolerance is parked as missed and cannot be published`; `tests/scheduler.test.ts:two concurrent child processes cannot interleave the lock`; `tests/publish.test.ts:poll timeout with always IN_PROGRESS yields status_unknown, no publish` | A/S |
| C9 | Meta success with failed tags → warning, no repost | `tests/acceptance-c.test.ts:C: Meta success with failed tag warnings publishes once and never reposts`; `tests/publish.test.ts:config_issue in the publish response yields published_with_warnings` | A/S |
| C10 | Preview/export positions match; no overlays or notes in bytes | `tests/acceptance-c.test.ts:C: preview order matches export positions and exported bytes carry no overlays or notes`; `tests/export.test.ts:export never leaks original names, source paths, comments or tokens` | A/S |

### D — Tunnel and public image surface

| # | Criterion | Automated test | Mode |
| --- | --- | --- | --- |
| D1 | No public port before due / outside a job | `tests/acceptance-d.test.ts:D: no public route or tunnel connect exists before a scheduled job is due`; `tests/scheduler.test.ts:future scheduled job is not run and causes no graph calls`; `tests/scheduler.test.ts:kill switch stops the loop before any run` | A/S |
| D2 | Valid repeated HEAD/GET + parallel carousel fetches | `tests/acceptance-d.test.ts:D: repeated HEAD/GET and five parallel reads of each carousel id return exact bytes`; `tests/transport.test.ts:real child process session serves only the approved bytes through the tunnel url` | A/S |
| D3 | Root / old / other ID / preview / API / write via tunnel fail | `tests/acceptance-d.test.ts:D: root, old, other-id, preflight, API and writes through the public base stay neutral`; `tests/transport.test.ts:every other path and method gets the same neutral 404` | A/S |
| D4 | Break at start / during processing | `tests/acceptance-harness.test.ts:harness tunnel mock: a connect failure leaves no session and records the abort`; `tests/publish.test.ts:crash after container persist resumes without recreating the container`; `tests/publish.test.ts:story with manual finish is parked before any network call and cannot be resumed` | A/S |
| D5 | Success / abort / deadline / sleep / restart invalidate IDs | `tests/acceptance-d.test.ts:D: success, abort, deadline and restart each invalidate the old image ids`; `tests/transport.test.ts:invalidate, deadline and caps stop serving and count rejections`; `tests/transport.test.ts:session deadline ends the job without the tunnel reconnecting` | A/S |
| D6 | First real Meta/OpenTunnel test is a separate consented step | **Manual only** — see "Open prerequisites" below; not automatable without operator consent and real credentials. | M |

**Coverage B–D:** 24 criteria total; 23 automated (all simulated), 1 explicit
manual (D6); 18 criteria gained a new focused test in #22 (B2–B8,
C2/C4/C5/C6/C9/C10, D1–D5), 4 are covered by existing tests only (C1, C3, C7,
C8), 1 is manual. New tests: 23 (6 harness self-tests, 7 B, 6 C, 4 D).

**Coverage A (#6):** 14 automated tests in `tests/acceptance-a.test.ts`
(A1–A10 plus four regression cases for changed bytes, path containment,
red→green recovery and legacy ids; corroborated by the existing
policy/ingest/export/approval/publish suites), 3 agent-surface isolation tests
in `tests/acceptance-a-isolation.test.ts` (A11 automated part), plus one
remaining manual check (A11 real-mount canary). All A fixtures are synthetic;
the macOS sandbox canary runs on darwin and is skipped elsewhere.

## Release report template

Copy this block into the release issue/PR after a gate.

```text
Release: <version/date>   Stage: <A|B|C|D>   Operator: <name>
Command: pnpm acceptance && pnpm check        Result: <pass/fail>
Tests: <total> pass / <total> fail   New #22 tests: <n>
Automated: <criteria ids>            Simulated: all automated ids
Manual real checks performed: <ids + date + operator>
Open prerequisites: <see list below; link issues>
Active operating time: <human minutes: setup + review + manual checks>
Costs: OpenCode subscription <plan>; tunnel relay <minutes/session, cost>; Meta API <calls/quota>
Limits observed: 10k recent media; stories ~24h; quota from API; containers 24h
Evidence: <commit/PR, CI run URL, screenshots of CLI output with secrets redacted>
Deviation: <none, or list with rationale>
```

## Simulation notes and deviations

- `tests/harness/fixtures.ts` was added as a fourth helper (beyond the three
  requested harness files) so the new acceptance tests stay small and do not
  duplicate the large `publish.test.ts` seed inline. The synthetic JPEG helper
  `tests/helpers/jpeg.ts` already existed and is reused unchanged.
- "Preview order" in C10 uses `checkDraftOffline(...).images` (the same ordered
  main-image view the local preview/validation uses) as the comparison source;
  the browser preview route is per-asset and has no ordered draft projection.
- "Sleep/restart" in D5 is simulated by a short TTL plus a brand-new session:
  the old opaque id is refused on the new route. No OS sleep or daemon restart
  is performed.
- "Parallel scheduler" and "break during processing" are covered by the
  existing lock/crash suites (`scheduler.test.ts`, `publish.test.ts`) rather
  than duplicated in the new files.
- No OAuth flow module exists in `src/` yet (#9 pending), so the OAuth mock is
  exercised directly; client-side state-mismatch rejection is a #9 obligation.

## Open prerequisites (not simulated)

- **D6 — first real Meta/OpenTunnel run.** Requires explicit operator consent,
  a real Meta login path (Unified Login vs Instagram Login — tokens must not be
  mixed), a published `image_url` reachable through the tunnel and a live post
  check. Perform once, manually, outside development; record media ID,
  permalink, warnings and quota in the report. **No production post during
  development.** *Partially done 2026-12-18 with consent: a generated,
  uncritical 1080×1080 JPEG was served through the real OpenTunnel, Meta
  created and finished an `IMAGE` container (and accepted a `STORIES`
  container), and the session was torn down without `media_publish`. The live
  post check remains the operator's first posting attempt. Reproduced
  2026-12-19 with a CoreGraphics-generated synthetic 1080×1350 JPEG: the
  `IMAGE` container reached `FINISHED` over the real OpenTunnel, again without
  `media_publish`. Note: the minimal JPEG from `tests/helpers/jpeg.ts` is not
  decodable by Meta (or macOS `sips`), so it is fine for mocks but unsuitable
  for real-service checks; use a properly encoded synthetic image there.*
- **Mac sandbox canary (#3).** Verified on macOS 27 (2026-12-17): the canary
  cannot read a `$HOME` file and the child serves loopback. #30 is decided:
  App Sandbox was rejected (it does not deny the login Keychain), so
  `sandbox-exec` stays with explicit Keychain/trust denies and a documented
  residual risk; the Keychain deny is runtime-proven by the darwin keychain
  canary.
- **Meta/OpenTunnel consent test.** A one-time real account/relay reachability
  check (domain acceptance and SNI metadata) must be signed off by the operator.
- **Keychain (#9).** OAuth tokens and account linking are not implemented yet;
  `startOAuthMock()` is ready for future #9 tests, but token storage, refresh
  proactively and locked/expired keychain handling remain open.

## Operating time and costs

- Automated acceptance runs locally/CI in seconds (23 new tests; full suite
  remains green). Human time is for reviewing the matrix and the manual checks.
- Costs in automation: none. No real Meta calls, no tunnel relay, no private
  media. The OpenCode subscription is the agent runtime; the tunnel relay is
  only opened during a due publish job in real use (and during the consented
  manual D6 check).
- Real operation costs: Meta quota from `content_publishing_limit` (never
  hardcoded) and the relay connection minutes. Track both in the report.

## Known limits (reported, not hidden)

- Instagram media list is limited to the most recent ~10k items; stories only
  the currently available ~24h; a "no hit" means "no match in the checked
  range", never "never posted".
- Containers expire after 24h; quotas come from the API; carousel ≤20, caption
  ≤2200 chars, at most three collaborators (not on stories).
- Previews are approximations; sRGB cannot be verified locally and is reported
  as unverified. Overlays/notes never enter exported JPEG bytes.
- Real photos are used only after acceptance A is green.
