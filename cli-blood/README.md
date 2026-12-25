# igplan-blood-cli

[Blood](https://github.com/anomalyco/blood) CLI client inside the
Instagram-Planer repository (`cli-blood/`), driven by an agent. Part B of issue
#121: the primary interface for agent work, with MCP (`/mcp`) kept only as a
fallback. Run all commands from this directory (`cd cli-blood`).

The CLI uses the random capability URL issued by `igplan agent connect`
(issue #120), for example:

```
https://planner.reisinger.pictures/mcp?access=agurl_...
```

It derives the origin and the `access` query value from that URL and calls
`<origin>/api/v1/...?access=<secret>` (preserving any extra query parameters).
No bearer header and no server-side environment variable are used.

## Setup

Requires Blood 0.0.23+ and system `curl` (HTTPS transport goes through `curl`;
Blood's pre-alpha TLS/crypto packages are deliberately not used).

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood test
blood check
blood lint
blood build                          # emits ./cli
```

Configure the capability URL (treat it as a secret):

```sh
export IGPLAN_ACCESS_URL='https://planner.reisinger.pictures/mcp?access=agurl_...'
./cli drafts
```

You can also pass `--url <url>` before or after the command; `--url` wins over
`IGPLAN_ACCESS_URL`.

## Commands

| Command | What it does |
| --- | --- |
| `upload <jpeg-path>...` | `POST /api/v1/assets/upload?name=<basename>&access=<secret>` with `content-type: image/jpeg` and raw bytes via `curl --data-binary @<path>`. Prints only the opaque `assetId` returned (one line per file). |
| `propose --asset <id> [--asset <id>...] --caption <text> [--format Feed\|Story\|Karussell\|Reel] [--account <id>] [--schedule <local>]` | `POST /api/v1/draft-proposals` with `{ format, assetIds, caption, ... }`. Prints the proposal id and its status (pending human confirmation). Default format is `Feed`; `Karussell` maps to `carousel`. |
| `drafts` | `GET /api/v1/drafts`; prints a compact list of `id`, `format`, `revision`, `caption`. |
| `help` / `--help` | Usage and safety notes. |

Approval and publishing are **deliberately absent** (`approve`/`publish` are
rejected): a proposal is not a draft, and confirming or publishing is a
human-only terminal action in the UI. The CLI never claims a post was created,
scheduled or published.

Exit codes: `0` on success, `2` on missing/invalid `IGPLAN_ACCESS_URL` or bad
arguments, `1` on HTTP/transport/response errors. Errors go to stderr with a
sanitized message (no secret).

## Security notes

- The URL (including `?access=...`) **is the credential**. Never commit it,
  log it, paste it into tickets, or put it in shell history; scope it to the
  agent/`igplan agent connect` configuration.
- `IGPLAN_ACCESS_URL` is only read by the CLI; the server does not use an
  environment variable for this capability.
- Success output contains only opaque IDs and draft metadata, never original
  private filenames or media bytes. `name` is percent-encoded from the local
  basename.
- All `curl` arguments are passed as argv (no shell evaluation), so filenames
  and captions cannot inject shell commands. Error text is redacted before
  printing, including any `access=...` value echoed by `curl`.
- No real media, personal paths or secrets appear in tests; `access_tests.blood`
  uses `provide { std.sys.MemFs }` with synthetic bytes.

## Relation to `igplan agent connect` and MCP

1. A human runs `igplan agent connect` in Instagram-Planer and passes the
   resulting `https://.../mcp?access=agurl_...` URL to the agent.
2. The agent uses this CLI as the primary way to upload assets, prepare draft
   proposals and read drafts over `/api/v1/*`.
3. A human inspects and confirms or rejects proposals in the UI; approval,
   scheduling of publish jobs and publishing stay human-only.
4. MCP at `/mcp` remains a fallback for compatible agents and is not needed by
   this CLI.

## Layout

- `package.blood` — package manifest (`igplan.blood.cli`, entry `main`).
- `access.blood` — capability URL parsing, API URL construction, percent
  encoding, basename and secret redaction.
- `cli.blood` — argument parsing, format mapping, usage text.
- `api.blood` — pure `curl` argv builders, HTTP response splitting, JSON
  parsing of upload/proposal/draft responses, `run_curl`.
- `main.blood` — command dispatch and exit-status/error handling.
- `*_tests.blood` — 16 Blood tests covering URL parsing, query extraction,
  response JSON parsing, request encoding, CLI validation, redaction and
  MemFs-based file handling.
