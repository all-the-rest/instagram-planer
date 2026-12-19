# Local due-job scheduler (macOS launchd)

**Status:** Done — operator guide for the shipped #21 scheduler (runner,
lock/lease guards, missed-run handling, DST warnings, CLI, launchd template);
real Meta proof remains consent-gated.

The single reliable trigger is a macOS `launchd` LaunchAgent that calls
`igplan run-due --once` every 60 seconds. There is **no hidden second
scheduler**: do not also run `igplan run-due` in a loop, from a terminal, or
from another automation. The preview server and browser may be closed; the
runner uses the private database directly. If the Mac is off or asleep the job
simply is not triggered during that time.

## What one pass does

1. Acquires the atomic lock directory `<dataDir>/scheduler.lock`, containing
   `owner.json` with pid, a random token and the last-renewed timestamp.
2. Reports DST warnings for all approved/scheduled jobs (`Europe/Vienna`).
3. For each due job (`scheduled_utc` is null or in the past), re-reads the
   clock and the job, verifies the signed approval and the approved version
   **before** acquiring the per-unit lease or calling Meta.
4. Publishes jobs sequentially. A job late by more than the tolerance (default
   two hours) is **never** published: it becomes terminal `missed` with the
   scheduled instant and lateness in its error, and needs a fresh human
   decision. Its old approval is **detached** in the same transaction, so even
   editing the state back to `approved` cannot publish it: a brand-new approval
   (and job) is required.
5. Runs due publish targets (`due_at` null or in the past, current approved
   revision) the same way. One delivery authority per draft bridges the two
   paths: a live target parks a pending job as `stopped`, while a job that is
   in flight, uncertain or holds recorded live media blocks the draft's
   targets. Late targets are parked `missed`; uncertain ones stay
   `needs_reconcile` for a human.
6. Releases the lock in `finally`. Work that is still `publishing` after a
   crash is reported for reconciliation (`#19` for jobs) — the scheduler does
   not double-run it.

No image session, tunnel or Meta container is created while a job is merely
waiting; those exist only inside the publish pipeline for a run that is due.

## Source revalidation before publish (#33)

With `--volume-root <r> --profile <profile.json>` the runner re-checks every
draft image against its mounted source volume, path containment and stored
content hash before any graph call or tunnel session (`run-due` passes the
same hook to jobs and publish targets). A red, unknown, mismatched or ejected
source fails the unit with a `source_revalidation_blocked` message; a green,
unchanged draft publishes normally. The profile and volume root stay in the
CLI process and never reach the agent. Without the flags the behaviour is
unchanged.

The installed LaunchAgent passes neither flag, so the operator has to add them
to the plist for automatic revalidation. One `--volume-root` is checked for
every image: a draft that mixes images from several volumes is blocked
(fail closed), so revalidate such drafts per volume or leave the check off
deliberately.

## Install (operator Mac)

1. Copy `ops/launchd/com.all-the-rest.instagram-planer.scheduler.plist` to
   `~/Library/LaunchAgents/com.all-the-rest.instagram-planer.scheduler.plist`.
2. Replace every placeholder: absolute path to `node`, absolute path to this
   checkout and its `src/cli.ts`, the data directory, and the log paths.
   Set `IGPLAN_ACCOUNT_ID` and `IGPLAN_IG_USER_ID` to the real values.
3. **Do not put `IGPLAN_META_ACCESS_TOKEN` in the plist.** Supply it from the
   operator's user session via a Keychain-backed env helper or
   `launchctl setenv IGPLAN_META_ACCESS_TOKEN …`. A LaunchAgent may start with
   a locked keychain; handle that failure explicitly instead of silently
   publishing late. Due jobs need `IGPLAN_IG_USER_ID` **and**
   `IGPLAN_META_ACCESS_TOKEN`; Facebook Page targets need only the token (the
   Page token is derived per Page). Missing credentials still let `run-due`
   mark missed runs and print warnings, but due work is skipped with
   `no Meta credentials (issue #9)`.
4. Validate and load:

   ```sh
   plutil -lint ~/Library/LaunchAgents/com.all-the-rest.instagram-planer.scheduler.plist
   launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.all-the-rest.instagram-planer.scheduler.plist
   launchctl kickstart -k gui/$UID/com.all-the-rest.instagram-planer.scheduler
   ```

5. Check: `launchctl print gui/$UID/com.all-the-rest.instagram-planer.scheduler`,
   `igplan next-due`, `igplan status`.

`RunAtLoad` is false: install does not publish anything immediately. A reboot
or login starts the interval; a missed `StartInterval` while asleep is fired
**once** on wake — the tolerance decides whether that is a publish or a
`missed` mark.

## Unload / stop publishing

```sh
igplan stop-all
launchctl bootout gui/$UID/com.all-the-rest.instagram-planer.scheduler
```

`stop-all` parks all unsent jobs as terminal `stopped` and clears leases;
delivery targets are parked too: unsent ones become `cancelled`, and a target
that was already publishing becomes `needs_reconcile` (its external outcome is
unknown and must be checked by a human). `needs_reconcile` targets are never
touched again by stop-all. bootout removes the trigger. Order matters: stop
the work first, then unload, so no interval that fires in between can pick it
up. Both commands are local-only and never touch originals, approvals or
already published posts.

## Logs and status

- `scheduler.out.log` / `scheduler.err.log` at the paths from the plist.
- `igplan run-due --json` prints the full result (`ran`, `missed`, `skipped`,
  `targets` with its own `ran`/`missed`/`skipped`, `scheduleWarnings`,
  `startedAt`); without `--json` it prints compact lines. One pass runs due
  jobs and due targets; a draft with a live target never delivers through its
  job, and a target waits while its draft's job is genuinely in flight.
- `igplan status` keeps the operator overview and adds `attention`
  (missed/unknown jobs with reason and timestamp), `nextDue`, `nextDueTarget`
  and `scheduleWarnings`. `igplan next-due --json` prints `{ job, target }`: the
  earliest job and the earliest approved target of a current revision.
- Overlapping passes exit with code 5 (`conflict`, "scheduler already
  running"). A lock older than 2 × lease (default: 10 minutes with the
  5-minute lease) is renamed aside and replaced once. The owner timestamp is
  renewed at every processed item, so only one item running longer than the
  window can overlap a second pass – the per-target lease still prevents
  double publishing. A legacy lock file from
  an older version is only replaced once its mtime proves that age.

## Time and DST

Local wall-clock time is stored in `Europe/Vienna` next to an unambiguous UTC
instant. At a DST fold (e.g. `2026-10-25T02:30`) both UTC candidates exist;
the earlier one is the default and `scheduleWarnings` lists both. At a DST gap
(e.g. `2026-03-29T02:30`) the local time does not exist and approval refuses
it. Warnings appear in `run-due` and `status`; `next-due` reports the earliest
job and target without warnings. Conversion metadata never enters public post fields.

## Known limitations

- The lock is an atomic `mkdir` directory with a token-checked owner file, not
  `flock`. It reliably guards passes on the same local filesystem; it is not
  safe on network filesystems, and an unreadable/very old lock is renamed aside
  and recreated. The per-unit lease (job or target) and publish-attempt CAS
  remain the real double-publish defence.
- `killSwitch` in the scheduler API is a library/test hook only; it is **not**
  wired to the CLI. Production stop is `igplan stop-all` followed by
  `launchctl bootout` (see above).
- `launchd` triggers once per minute; there is no sub-minute precision and a
  sleeping/closed Mac can miss the window entirely (tolerance applies).
- A LaunchAgent may not have an unlocked Keychain; token access failure must
  surface as a clear reconnect/skip state, never as a success claim.
- OpenCode automation is **not** configured by default. It may be used as the
  trigger only where `launchd` is unavailable; if two triggers ever coexist,
  disable one — a second scheduler is explicitly out of scope.
