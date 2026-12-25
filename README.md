# instagram-planer

**Status:** In Arbeit — core, local UI, approval, scheduler and operator docs are
implemented; a real Meta/OpenTunnel publish remains a consent-gated open
prerequisite, and approval signing has a macOS Keychain-confirmed option (the
Secure Enclave/Touch ID proof is still open; no release yet).

A local-first planner for a professional Instagram account: find what is still
unposted, build a draft from your own archive with AI assistance, review it in
a phone-shaped preview, approve it privately, and publish it on a schedule.
Drafts, media, archive data and approvals stay on your machine. Nothing is
posted automatically without a separate human decision.

## Visual tour

Screenshots of the German UI, captured from synthetic fixtures by
[`scripts/screenshots.ts`](scripts/screenshots.ts)
(`IGPLAN_CHROMIUM=/path/to/chrome pnpm screenshots`, Linux or macOS).
No Instagram logos, app graphics or private photos are included.

### Screenshots

![Draft gallery with three synthetic drafts (carousel, story, feed) as cover cards](docs/assets/01-galerie.png)
![Light-table workspace: large image stage, contextual inspector, carousel tiles and the next-step bar](docs/assets/02-leuchttisch.png)
![Review mode "Beitrag": Instagram-like feed preview of a carousel draft](docs/assets/03-pruefmodus-beitrag.png)
![Story review with risk zones overlaid on the story preview](docs/assets/04-story-risikozonen.png)
![Image review with zoom controls and a person marker on the photo](docs/assets/05-bildpruefung.png)
![Profile grid review: a 3×3 feed layout with image inspector and carousel tiles](docs/assets/06-profilraster.png)
![Archive: idea cards above the coverage table](docs/assets/07-archiv.png)

Further deterministic evidence: an architecture map, real CLI transcripts
from synthetic fixtures, and checked-in projection goldens.

### Architecture

```mermaid
flowchart LR
  subgraph Mac["Operator host (macOS / Linux) — trusted host"]
    CLI["CLI / private terminal<br/>ingest · approve · export · stop-all"]
    UI["Loopback UI 127.0.0.1<br/>Entwürfe · Archiv · Vorschau · Kommentare"]
    CORE["Core + policy gate<br/>red / yellow / green / unknown"]
    DB[("SQLite + media derivatives<br/>Application Support")]
    APPROVE["Signed approval<br/>bound to revision + hashes"]
    SCHED["scheduler trigger → run-due<br/>launchd / systemd / cron, missed-run guard"]
    IMG["Temporary image listener<br/>allowlisted JPEG bytes only"]
  end
  AGENT["OpenCode agent<br/>capability token"] -->|"suggestions / comments"| UI
  CLI --> CORE
  UI -->|"restricted API"| CORE
  CORE --> DB
  CLI --> APPROVE
  APPROVE --> SCHED
  SCHED -->|"due job only"| IMG
  AGENT -.->|"forbidden: approve · publish · original names · tokens"| CORE
  IMG -->|"per-job tunnel"| TUNNEL["OpenTunnel relay"]
  CLI -->|"OAuth callback, one-shot"| TUNNEL
  TUNNEL --> META["Meta Graph API<br/>containers → publish"]
  SCHED -->|"OAuth + API, consented"| META
```

### Real CLI output (synthetic data, anonymized paths)

Seeded in a temp directory with harmless generated JPEGs named
`beispiel-01.jpg`, `motiv-gelb-02.jpg` and `test-rot-03.jpg`. `<DEMO_DIR>`
replaces the temporary path; the hold is disabled so the unmarked image can
become a normal candidate.

```text
$ pnpm cli classification hold-unlabeled off --data-dir <DEMO_DIR>/data
hold unlabeled off

$ pnpm cli ingest --path <DEMO_DIR>/source --volume-root <DEMO_DIR>/source \
    --volume-label Demo --data-dir <DEMO_DIR>/data
accepted:green:no_labels  1
accepted:yellow:filename_anonymous  1
blocked:red:filename_forbidden  1

$ pnpm cli private diagnose --data-dir <DEMO_DIR>/data
green  no_labels  1
yellow  filename_anonymous  1

$ pnpm cli check --offline --draft dr_demo001 --data-dir <DEMO_DIR>/data
offline check ok (1 drafts checked)

$ pnpm cli export --draft dr_demo001 --data-dir <DEMO_DIR>/data
exported 1 file(s) to <DEMO_DIR>/data/exports/dr_demo001-r1

$ pnpm cli run-due --data-dir <DEMO_DIR>/data
run-due 2026-12-17T12:21:01.716Z: ran 0, missed 0, skipped 1; targets ran 0, missed 0, skipped 0
skipped pj_d82306a0-a2d8-4bbf-8825-ba38aaba2c2a no Meta credentials (issue #9)

$ pnpm cli stop-all --data-dir <DEMO_DIR>/data
stopped 1 job(s), 0 target(s), 0 image session(s) in this process
```

The red file was blocked before any metadata read, so it never enters the
database; `run-due` proves that a due job is skipped, not published, when no
Meta credentials and no consent are present.

### Checked-in goldens

[`tests/goldens/`](tests/goldens/) holds verified expectations for a draft
projection, an archive coverage row and an export manifest. They are compared
by [`tests/goldens.test.ts`](tests/goldens.test.ts) on every `pnpm check`, so
they cannot become decorative. Deliberate updates are documented in
[`tests/goldens/README.md`](tests/goldens/README.md).

## What it can do

- **Archive coverage & gaps:** compare articles/series with feed posts,
  carousels, collaborations and stories; separate "covered" from
  "no hit in the checked range" and from incomplete data. Seasonal ideas
  explain why now, what existed and what is new.
- **Matching evidence levels:** own publish, confirmed manual, text and visual
  links; manual decisions survive repeat syncs and contradictions are shown.
- **Editor & preview:** pick a single image or a 3–5 image carousel, edit
  caption/alt text/order in a phone-shaped feed, carousel or story preview
  (*Vorschau*), with approximate safe areas (*Risikobereiche*) clearly marked.
- **Yellow protection:** one yellow (*gelb*) asset makes the whole post
  sensitive — no names, handles, tags or collaborators, plus mandatory human
  visual confirmation. Red and unknown never reach the preview or an agent.
- **Configurable classification:** the forbidden/anonymous mapping for
  filenames and Lightroom labels is stored in SQLite (`classification show`,
  `set`, `reset`, `hold-unlabeled on|off`) instead of a profile JSON. XMP labels
  are English (`Red`, `Yellow`), the filename convention is German
  (`-Rot`, `-Gelb`).
- **Approval & signed record:** approval (*Freigabe*) is a private terminal
  action bound to the exact revision, media hashes, account and schedule; any
  change invalidates it. It is signed and reverified before any network call.
- **Scheduler:** a single trigger (`launchd` on macOS, a systemd user timer
  or cron on Linux) runs due jobs, warns about DST, parks late runs as
  `missed`, and needs fresh consent to open a tunnel.
- **Isolated image transport:** only during a due job, a separate minimal
  listener serves allowlisted JPEG bytes through a temporary OpenTunnel route;
  the control/agent API is never routed. `stop-all` parks unsent jobs.
- **OAuth callback transport (interactive only):** `accounts connect --tunnel`
  briefly routes the one-shot callback on the fixed `igplan-oauth` route so
  Meta can redirect over HTTPS; the callback is Host-allowlisted,
  state-checked and closed right after the round-trip.
- **Offline export & agent loop:** `check --offline` and `export` write
  sanitized JPEGs, caption and manifest locally; comments and field-level
  suggestions come from OpenCode via a capability-scoped loopback API. The
  agent cannot approve, publish, expand sources or read original filenames and
  paths of archived media.
  `igplan agent connect` issues a repeatedly copyable capability URL with
  selectable permissions; the Blood CLI in [`cli-blood/`](cli-blood/README.md)
  uses it for `upload`, `propose` and `drafts` (MCP stays a fallback).
- **Privacy & security model:** opaque asset IDs, local SQLite plus the macOS
  Keychain or an encrypted token file (`IGPLAN_TOKEN_KEY_FILE`, #69), consent
  gates, no hosted backend, no second chat. See
  [docs/security-model.md](docs/security-model.md).

## Quick start

```sh
pnpm install
pnpm check                       # typecheck + full test suite
pnpm gates                       # ratchet gates (fast tier; CI runs the same rules)
pnpm start                       # prints: Local review: http://127.0.0.1:<port>
pnpm cli help                    # all commands, including accounts, rights, consent
pnpm cli consent list
```

Data lives in `~/Library/Application Support/instagram-planer/` (override with
`--data-dir`; on Linux an absolute `XDG_DATA_HOME` moves it under
`$XDG_DATA_HOME/instagram-planer`). See the guide for setup, backup and daily
flow.

## Docs

- [Operator guide](docs/guide.md) — setup, daily flow, troubleshooting, limits
- [Deployment](docs/deployment.md) — rollout, roles, operations, go-live checklist
- [Architecture](docs/architecture.md) — components, data flow, stages
- [Security model](docs/security-model.md) — trust boundaries and invariants
- [Acceptance matrix](docs/acceptance.md) — what is simulated vs real-tested
- [Scheduler](docs/scheduler.md) — launchd/systemd/cron install, env file, DST, missed runs
- [Scheduling](docs/scheduling.md) — time zones, lateness tolerance, native Instagram scheduling
- [Decisions](docs/decisions.md) — settled choices and open points

## Limits

Automated checks use synthetic fixtures and mocks only: no real credentials,
Meta calls, relay traffic or private media. A first real Meta/OpenTunnel run
needs separate operator consent; the macOS sandbox canary passed, and the
Secure Enclave/Touch ID signing key is still open (the Keychain-confirmed
signer is available on macOS). Previews are
approximations, sRGB is reported as unverified, and "no hit" never means
"never posted". Posting is a deliberate human step, never an agent action.

## License

No license has been chosen yet.
