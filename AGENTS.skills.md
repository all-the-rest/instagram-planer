# Skills-Marker

<!--
  Which state of the central skills repository this project consumed.
  This file is advanced on every skills-repo pull, not worked off.
  Format and workflow: skill `skills-marker`.
-->

agents-skills-consumed: 49b458a
geprüft am: 2026-12-16

## Skill-Stand

| Skill | angewendet? | wo im Projekt | offene Position |
|---|---|---|---|
| `project-setup` | ja | `AGENTS.md`, `.githooks/pre-commit`, `.codegraph/` | |
| `project-gates` | ja | `ratchet.config.jsonc`, `ratchet.baseline.json` | |
| `skills-marker` | ja | `AGENTS.skills.md` | |
| `node-deps` | ja | `package.json` (ranges), `pnpm-lock.yaml` | |
| `build-verify` | ja | commit convention; `Verify:` footer | |
| `permissions` | nein | | This repo ships no OpenCode `opencode.jsonc`; permissions live in the user's global config. |
| `react-i18n` | nein | | UI is embedded HTML/JS for now; React decision tracked in #2. |
| `macos-launcher` | nein | | Optional launcher planned in #21. |
| `visual-goldens` | nein | | Planned for the README screenshots in #24. |
| `ui-review` | nein | | Planned for the README screenshots in #24. |
| `security-review` | nein | | Runs with the security work in #3/#6. |
| `ratchet-gates` | nein | | Only the canonical preset is used so far. |
| `docker-test-image` | nein | | No container test image. |
| `generated-docs` | nein | | No generated documentation yet. |
| `ghcr-visibility` | nein | | No container packages. |
| `github-ci-filters` | nein | | CI has no path filters yet. |
| `laravel` | nein | | Not a PHP project. |
| `macos-vm-ui-testing` | nein | | Runs directly on the Mac by decision; no VM. |
| `playwright-demo-video` | nein | | No promo clips. |
| `playwright-parallel` | nein | | No Playwright suite yet. |
| `rancher-desktop` | nein | | No local containers needed. |
| `repo-plugins` | nein | | No repo-loaded OpenCode plugins. |
| `tailscale-serve` | nein | | The tool is local; OpenTunnel is the only public transport. |
| `update-models` | nein | | AI runs through the user's OpenCode/opencode-go setup, not a model registry here. |
| `web-audit` | nein | | No live website. |
| `agent-config` | nein | | Global OpenCode config is not part of this repo. |

## Offen aus dem Bereich

_Kein Vor-Stand: this is the first check of a newly created project, so there
is no range yet. This section is created on the first skills-repo pull._
