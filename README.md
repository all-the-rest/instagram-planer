# instagram-planer

**Status:** Plan — planning only; no implementation yet.

A local-first planning, preview, approval and scheduling toolkit for publishing
to a professional Instagram account through the official Instagram API.

The core is generic. Site-specific content adapters, filesystem protection
mounts and eligibility policies are plugins or separate local components, so the
same tool can be used with different photo archives, blogs, folders and review
rules without baking one organisation's workflow into the core.

## What the tool is for

- **Archive coverage:** compare published articles/series with Instagram posts
  and answer "which series already has a post, which is still open, and which
  photos from it are unused?" — without claiming "never posted" when data is
  incomplete.
- **Seasonal ideas:** suggest a small, reasoned set of timely posts or archive
  retrospectives, with cooldowns and duplicate protection.
- **Drafting:** select a strong single image or a 3–5 image carousel, get a
  short caption from verified facts, edit text and image order in a live
  phone-shaped preview, and leave image-level comments for OpenCode.
- **Guardrails:** a policy plugin can mark assets red / yellow / green /
  unknown. Red and unknown block publishing; yellow requires an explicit manual
  confirmation that no depicted person is named, supported (not replaced) by an
  advisory check.
- **Publishing:** after private human approval, a scheduler publishes via the
  official API. Images are exposed to Meta only for the duration of that job
  through a tiny isolated local image server behind OpenTunnel.

## Core principles

1. **Local first.** Drafts, archive, SQLite database, preview and approval stay
   on the local machine. There is no hosted backend or second chat. External
   network calls are limited to Meta (OAuth + API) and the temporary image
   tunnel during an actual publishing job.
2. **Generic core, explicit plugins.** Content sources, asset eligibility and
   (optional) publishing transports are contracts. Personal filtering scripts
   (for example a mount that only exposes files without a red marking) can live
   outside this repository.
3. **Least data exposure.** Agents and the preview UI work with opaque asset IDs
   and sanitized derivatives. Original filenames, provenance and policy
   decisions stay in the private host layer. Every asset has a content hash and
   is revalidated before AI hand-off, export and publishing.
4. **Human control.** The agent proposes field-level changes and never approves
   or publishes. Approval is bound to an exact draft revision, media hashes,
   account and schedule; any change invalidates it.
5. **Small attack surface.** The only publicly reachable listener is a minimal
   image server that serves allowlisted JPEG bytes from memory for one job. It
   is separate from the control API, has no filesystem paths, no Meta secrets
   and a short enforced lifetime. A central stop control cancels unsent jobs
   and closes only this tool's image routes.
6. **Honest limits.** Missing data is shown as missing, ambiguous publish
   outcomes block retries, approximations in the preview are labelled as such,
   and platform capabilities are verified for the connected account instead of
   assumed.

## Planned architecture

| Component | Responsibility |
| --- | --- |
| Core library + SQLite store | Shared data model, validation, drafts/revisions, links, jobs, provenance. |
| Eligibility plugin contract | Returns red / yellow / green / unknown for an asset; result is enforced by the trusted publish gate. |
| Content-source adapters | Read-only article/gallery metadata; local folder/file lists and extra images. |
| Ingest + sanitized derivatives | Neutral IDs, content hashes, metadata stripping, private original-name view on the host. |
| Local app (CLI + loopback HTTP/HTML UI) | Draft workspace, preview, archive views, human edits, feedback polling. |
| Agent API + OpenCode skill | Versioned local API; OpenCode skill drives CLI/API with field-level suggestions. |
| Publishing gate + approval | Revalidates policy and approval; private human confirmation outside agent control. |
| Publishing transport | Per-job isolated image server + OpenTunnel SDK; official Meta container/publish workflow. |
| Scheduler | Local due-job runner (macOS `launchd` first) with timezone and missed-run handling. |

## Planned stack (from org conventions and hidden skills)

- TypeScript on Node, pnpm with version ranges + lockfile (no exact pins).
- SQLite for local state; large previews and allowed copies stored separately.
- Minimal Node `http` for the loopback app and the isolated image server; no
  static directory serving.
- React + Vite + Lingui if a React UI is used (German UI, English code/docs);
  otherwise a self-contained HTML/JS bundle. Decided in the scaffold issue.
- macOS Keychain for OAuth tokens; `launchd` as the single scheduler trigger;
  optional `.app` launcher via `macos-launcher`.
- Automated tests per stack, canonical ratchet gates from the code-start
  issue onward.

See [docs/architecture.md](docs/architecture.md),
[docs/security-model.md](docs/security-model.md) and
[docs/decisions.md](docs/decisions.md). The actionable work packages live in
GitHub Issues, grouped by stage labels.

## License

No license has been chosen yet.
