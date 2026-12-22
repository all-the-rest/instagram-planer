# Local due-job scheduler (launchd, systemd, cron)

**Status:** Done — operator guide for the shipped #21 scheduler (runner,
lock/lease guards, missed-run handling, DST warnings, CLI) and the #69 Linux
templates (systemd user timer, cron); real Meta proof remains consent-gated.

The single reliable trigger is exactly one of a macOS `launchd` LaunchAgent, a
systemd user timer or a cron entry, each calling `igplan run-due --once` every
60 seconds. Install only one of them. There is **no hidden second scheduler**:
do not also run `igplan run-due` in a loop, from a terminal, or from another
automation. The preview server and browser may be closed; the runner uses the
private database directly. If the host is off or asleep the job simply is not
triggered during that time.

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

With `--volume-root <r>` the runner re-checks every draft image against its
mounted source volume, path containment and stored content hash before any
graph call or tunnel session (`run-due` passes the same hook to jobs and
publish targets). For a job the source is re-evaluated only when approval
verification would otherwise refuse the stored decisions (policy changed since
approval); a successful revalidation then avoids a second read in the pipeline.
A red, unknown or mismatched source fails the unit with a
`source_revalidation_blocked` message; a green, unchanged draft publishes
normally. A source that is temporarily unavailable (ejected volume, unreadable
file, throwing hook) only skips the pass: the job stays approved and is retried
instead of being failed permanently. The classification plugin and volume root
stay in the CLI process and never reach the agent. Without the flag the
behaviour is unchanged.

The installed trigger passes no volume root by default, so the operator has to
add `--volume-root` to the plist, the systemd `ExecStart=` or the cron line for
automatic revalidation. One `--volume-root` is checked for every image: a draft
that mixes images from several volumes is blocked (fail closed), so revalidate
such drafts per volume or leave the check off deliberately.

## Scheduler env file (Linux triggers, #82)

The Linux triggers read their secrets from
`~/.config/instagram-planer/scheduler.env`; the macOS LaunchAgent gets them
from the user session instead (Keychain / `launchctl setenv`). The file is
**not sourced by a shell**: the CLI reads it through `--scheduler-env-file`, so systemd
and cron have exactly the same semantics.

- Format: one `KEY=value` per line. Values are literal - no `$` expansion, no
  backticks, no quote stripping, no inline comments. `#` starts a comment only
  at the beginning of a line; blank lines are ignored. Shell syntax such as
  `export FOO=bar` is a hard error (with the line number, never the value).
- Migration from a shell-sourced file: remove quotes around values and inline
  comments after them (`KEY="value"  # note` becomes `KEY=value`). A value
  that starts or ends with a quote is rejected with its line number instead of
  being loaded with the quotes. This fails fast rather than warning because a
  quoted token or path silently breaks the run, and a warning from a cron job
  would only land in `scheduler.log` while the pass continues with the wrong
  value.
- Use `--scheduler-env-file`, not Node's built-in `--env-file` or
  `--env-file-if-exists`: Node would read the file first with shell-style
  quoting rules and without the owner/mode check, so the app's strict reader
  must be the only one. Both Node spellings (space and `=`, before and after
  the script name) are refused. Honest limit: when the option stands before
  the script name, Node has already loaded the file before the CLI starts - the
  refusal only stops the command from being dispatched, it cannot undo the
  load. The app's `--scheduler-env-file` read is therefore the only path whose
  owner/mode check is actually enforced.
- Mode: owner-only (0600 or stricter, e.g. 0400) and owned by the current
  user. The app opens the file once, checks it with `fstat` and refuses to run
  otherwise, so a 0644 file with a Meta token is never trusted.
- Values from the file win over inherited environment values, like systemd's
  `EnvironmentFile=`; the file is the explicit configuration of the command.

## Install on macOS (launchd)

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

## Install on Linux (systemd user timer)

The VPS runs the same `igplan run-due --once` from a systemd *user* unit. The
templates live in `ops/systemd/`; the app imports no systemd code, the units
only call the CLI.

1. Checkout, `pnpm install`, `pnpm check`. Use the absolute Node path
   (`command -v node`) in the unit: a user service does not load your shell
   profile (nvm, asdf).
2. Create `~/.config/instagram-planer/scheduler.env` (owner-only, 0600 or
   stricter) from `ops/systemd/scheduler.env.example` - plain `KEY=value`, not
   shell syntax (see above). It holds `IGPLAN_ACCOUNT_ID`, `IGPLAN_IG_USER_ID`,
   `IGPLAN_META_ACCESS_TOKEN` and on non-macOS `IGPLAN_TOKEN_KEY_FILE` (32-byte
   token key outside the data directory, see the guide §6). The Meta token
   must never appear in a unit file or the repository. The unit passes the
   file with `--scheduler-env-file`; the app checks its owner and mode.
3. Copy `ops/systemd/igplan-scheduler.service` and
   `ops/systemd/igplan-scheduler.timer` to `~/.config/systemd/user/` and
   replace every `ABS/PATH` placeholder (node, checkout, data directory). Add
   `--volume-root` to `ExecStart=` if you want source revalidation.
4. Enable the timer:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now igplan-scheduler.timer
   loginctl enable-linger "$USER"   # keep running without an open SSH login
   ```

   Without lingering the user manager (and the timer) stops when the last
   session ends. If the command is refused, run it once as root:
   `sudo loginctl enable-linger <user>`.

5. Check:

   ```sh
   systemctl --user list-timers igplan-scheduler.timer
   systemctl --user start igplan-scheduler.service   # one manual pass
   journalctl --user -u igplan-scheduler.service -n 50 --no-pager
   ```

The service is `Type=oneshot` with `Restart=on-failure` (30 s), a bounded
start limit and a 15-minute start timeout; the timer fires every minute and is
`Persistent=true`, so after downtime one pass runs instead of replaying every
missed minute (the tolerance decides publish vs `missed`).

## Install on Linux (systemd system timer, Docker deployment)

When the app runs as a container (`ops/docker/`), the trigger runs one pass in
that container instead of a native Node install:

1. Copy `ops/systemd/igplan-scheduler-docker.service` and `.timer` to
   `/etc/systemd/system/` (system units: Docker access means root or the
   `docker` group).
2. Replace the `ABS/PATH` placeholder with the compose directory
   (`/srv/instagram-planer/ops/docker`). The unit runs
   `docker compose exec -T igplan node src/cli.ts run-due --once --data-dir /data`;
   a commented alternative uses `docker compose run --rm` when `serve` may be
   down.
3. Enable exactly one trigger:

   ```sh
   systemctl daemon-reload
   systemctl enable --now igplan-scheduler-docker.timer
   systemctl list-timers igplan-scheduler-docker.timer
   journalctl -u igplan-scheduler-docker.service -n 50 --no-pager
   ```

Secrets come from `ops/docker/.env` through the container environment, not from
a separate scheduler env file. Never install this together with the native
systemd, cron or launchd trigger.

## Install on Linux (cron)

Cron is the fallback when systemd user services are not available. Use exactly
one trigger; never the timer and cron together.

1. Create the same `scheduler.env` (owner-only, 0600 or stricter).
2. `crontab -e` and paste `ops/cron/igplan-scheduler.cron` after replacing every
   path. It changes into the checkout, passes the env file with `--scheduler-env-file`
   (read and checked by the app, never sourced by the shell) and appends to
   `<dataDir>/scheduler.log`.
3. Check with `crontab -l` and `tail -f <dataDir>/scheduler.log`. Cron has no
   `Restart=`: the next minute is the retry, and the scheduler lock keeps
   overlapping passes from double-publishing.

## Unload / stop publishing

Always stop the work first, then the trigger:

```sh
igplan stop-all
# macOS:
launchctl bootout gui/$UID/com.all-the-rest.instagram-planer.scheduler
# Linux systemd:
systemctl --user disable --now igplan-scheduler.timer
# Linux cron: crontab -e and remove the line
```

`stop-all` parks all unsent jobs as terminal `stopped` and clears leases;
delivery targets are parked too: unsent ones become `cancelled`, and a target
that was already publishing becomes `needs_reconcile` (its external outcome is
unknown and must be checked by a human). `needs_reconcile` targets are never
touched again by stop-all. The trigger removal comes second so no interval that
fires in between can pick the work up. Both commands are local-only and never
touch originals, approvals or already published posts.

To remove the systemd install completely, after disabling it:

```sh
rm ~/.config/systemd/user/igplan-scheduler.service ~/.config/systemd/user/igplan-scheduler.timer
rm ~/.config/instagram-planer/scheduler.env   # contains secrets
systemctl --user daemon-reload
```

## Logs and status

- macOS `launchd`: `scheduler.out.log` / `scheduler.err.log` at the paths from
  the plist.
- Linux systemd: the journal, `journalctl --user -u igplan-scheduler.service`
  (persist it across reboots with `Storage=persistent` in `journald.conf` if
  needed).
- Linux cron: `<dataDir>/scheduler.log` from the crontab redirect; rotate or
  truncate it yourself.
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

The full time-zone model, the two-hour lateness tolerance and the finding on
native Instagram scheduling are documented in
[scheduling.md](scheduling.md).

## Known limitations

- The lock is an atomic `mkdir` directory with a token-checked owner file, not
  `flock`. It reliably guards passes on the same local filesystem; it is not
  safe on network filesystems, and an unreadable/very old lock is renamed aside
  and recreated. The per-unit lease (job or target) and publish-attempt CAS
  remain the real double-publish defence.
- `killSwitch` in the scheduler API is a library/test hook only; it is **not**
  wired to the CLI. Production stop is `igplan stop-all` followed by removing
  the trigger (see above).
- Every trigger fires once per minute; there is no sub-minute precision and a
  sleeping/off host can miss the window entirely (tolerance applies).
- A macOS LaunchAgent may not have an unlocked Keychain; token access failure
  must surface as a clear reconnect/skip state, never as a success claim. On
  Linux the file approval key needs only filesystem access (owner and mode are
  checked); the encrypted token store needs `IGPLAN_TOKEN_KEY_FILE`.
- OpenCode automation is **not** configured by default. It may be used as the
  trigger only where none of the above is available; if two triggers ever
  coexist, disable one — a second scheduler is explicitly out of scope.
