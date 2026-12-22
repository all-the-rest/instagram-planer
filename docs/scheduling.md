# Scheduling: time zones, tolerance and native Instagram scheduling

**Status:** Documented (issue #111) — the current model, the recorded decisions
and the open questions are written down; nothing in this ticket is implemented.

This page answers four operator questions: how a scheduled post is timed, what
happens when the scheduler runs late, where times are displayed, and whether
Instagram itself can schedule a post. File references point into the current
tree; the [scheduler guide](scheduler.md) covers the trigger installation.

## The model: UTC decides, local time is input

- A draft stores the wall-clock string `schedule_local` (`YYYY-MM-DDTHH:mm`),
  the derived `schedule_utc` and the IANA `timezone` of that wall time
  (default `Europe/Vienna`, `src/store/schema.ts:156-158`). Draft proposals
  carry the same triple (`src/store/schema.ts:400-403`).
- `localToUtc` (`src/core/time.ts:60`) converts the wall time with `Intl`. It
  never guesses across a DST change: it probes the offset a day before, at and
  after the date. A time that occurs twice (fold) comes back as `ambiguous`
  with both UTC candidates sorted (the earlier one is the default); a time
  that never occurs (gap) comes back as `nonexistent` with no instant.
  `scheduleWarnings` (`src/core/time.ts:99`) turns that into the operator
  warning shown by the runner and `status`.
- Approval re-derives the UTC instant. `resolveSchedule`
  (`src/approval/approve.ts:251-288`) converts in the draft's timezone and
  refuses a gap and a fold (the fold error carries both candidate ISO
  strings). The resolved pair goes into the job
  (`src/approval/approve.ts:374-375`) and back onto the draft
  (`src/approval/approve.ts:408-410`). A schedule change after approval
  invalidates the approval (`src/approval/approve.ts:644`,
  `src/approval/approve.ts:653-665`).
- Due-ness is a pure UTC comparison: the runner compares `scheduled_utc`
  (and a target's effective due time) with the current instant
  (`src/scheduler/run-due.ts:341-343`,
  `src/scheduler/run-due.ts:488-492`). A NULL schedule means
  "due immediately", never "never due". The server's own timezone plays no
  part.
- DST warnings are reported for **all** scheduled jobs, not only the due ones
  (`src/scheduler/run-due.ts:294-301`).

## The two-hour tolerance and late jobs

- The default tolerance is **two hours**
  (`DEFAULT_TOLERANCE_MS`, `src/scheduler/run-due.ts:43`). One pass can
  override it with `igplan run-due --tolerance-minutes <n>`
  (`src/cli.ts:130`, `src/cli.ts:1575-1586`). Lateness is
  `max(0, now - due)`.
- Within the tolerance the job publishes normally. This covers a short outage,
  a sleeping host that fires its missed interval once on wake, or a slow pass.
- Beyond the tolerance the job is **never published**. It is parked
  terminally as `missed` by `markJobMissed`
  (`src/store/repository.ts:1993-2017`): the state becomes `missed`, the error
  names the scheduled instant and the lateness, the **approval is detached**
  (`approval_id = NULL`), the lease is cleared, and a `job.missed` event
  records `approvalDetached: true`. A fresh human approval (and a new job) is
  required; setting the state back to `approved` cannot publish it because the
  approval is gone. The runner reports this as `needs_human`
  (`src/scheduler/run-due.ts:344-366`).
- Publish targets follow the same rule: late targets are parked `missed`
  through `parkPublishTarget` (`src/scheduler/run-due.ts:493-500`), which only
  touches not-yet-sent rows, so an in-flight or uncertain publish is never
  hidden behind a terminal state.
- Missed bookkeeping happens even without Meta credentials: a late job is
  parked before any network work, so it cannot become a silent catch-up
  publish later.
- The trade-off is deliberate: a too-small tolerance drops posts after a short
  outage, a too-large one publishes stale content. The tolerance decides, and
  a `missed` job is always visible in the attention list rather than silently
  late.

## Display and Insights hours

- The draft sheet's technical details show `scheduleLocal` and, when present,
  `scheduleUtc` (`src/app/ui-script-views.ts:199-200`). The draft's timezone is
  returned by the draft API (`src/app/routes.ts:288`) but is **not** shown next
  to the time yet; edits convert with the draft's timezone
  (`src/app/routes.ts:451`). The planning slot UI works in the draft's local
  wall time and the server converts it per draft
  (`src/app/ui-script-slots.ts:6-8`).
- Proposals without their own timezone use `Europe/Vienna`
  (`src/proposals/proposals.ts:185`).
- Insights: `onlineFollowerHours` (`src/app/insights.ts:56`) uses hour-keyed
  values as-is (Meta reports those keys in account-local hours). A numeric
  value with an `end_time` is interpreted with `Date#getHours()` — the runtime
  timezone — unless an explicit `timeZone` is passed
  (`src/app/insights.ts:47-59`). `loadBestTimes` currently passes none
  (`src/app/insights.ts:138`), so the hours follow the server timezone. The
  decision below says they should follow the account timezone.

## Native Instagram scheduling: Stand

**Stand:** Instagram's Content Publishing API has no native schedule
parameter. The publish flow is: create a media container
(`POST /{ig-user-id}/media`, `src/publish/media.ts:377`), poll its status until
`FINISHED` (`src/publish/media.ts:398-408`), then publish it
(`POST /{ig-user-id}/media_publish`, `src/publish/media.ts:413`). This differs
from Facebook Pages, which accept a `scheduled_publish_time`. Because the API
cannot hold a post for a later time, the **scheduler timer is the only
trigger** (`src/scheduler/run-due.ts:5-6`; one launchd/systemd/cron entry,
every minute, see [scheduler.md](scheduler.md)).

Supporting facts:

- The container is created only in the due run, not at approval, so the
  container's limited lifetime is no problem while waiting.
- A container reused after an interruption longer than its lifetime ends as
  `ERROR`/`EXPIRED` and is treated as a failure, never published
  (`src/publish/media.ts:405`, `src/publish/media.ts:464`).
- Publishing runs on the VPS, not on the operator's computer, so it continues
  with the laptop switched off.
- "Upload immediately and let Instagram schedule it" is therefore only
  possible if Meta offers such a parameter. This is the state at the time of
  writing: **check the current Meta Content Publishing documentation before
  changing anything**.

## Decisions (recorded, not implemented)

1. **UTC stays the only basis for due-ness** — one unambiguous instant, so the
   server timezone or a DST change cannot move a due time.
2. **Every draft carries its timezone and the UI shows it next to the time** —
   a wall time without its zone is ambiguous, across DST and for accounts that
   are not in `Europe/Vienna`.
3. **Insights hours are computed in the account timezone**, not the server
   timezone — "best hours" must match the audience's clock, not the VPS's
   deployment accident.
4. **The tolerance stays at two hours for now** and is checked against real
   scheduled posts later — there is no operational data yet on how long an
   outage may last.
5. **No native Instagram scheduling; the timer stays** — a native option is
   considered only after the Meta docs confirm one exists.
6. **DST conflicts are refused or explicitly resolved, never silently
   guessed** — a fold has two real instants and a gap has none, so a guess
   could post an hour off or never.

## Open questions

These are **open**, not decided:

- What is the right tolerance value? Too small misses posts after short
  outages; too large risks publishing outdated posts.
- Should a `missed` job be easily reschedulable from the UI or CLI?
- May the operator choose the timezone in the UI, or is the draft's timezone
  always authoritative?
