# Projection goldens

Checked-in expectations for three user-visible projections, verified by
[`tests/goldens.test.ts`](../goldens.test.ts):

| File | Projection | Source |
| --- | --- | --- |
| `draft-projection.json` | Editor draft view, including policy warnings | `GET /api/v1/drafts/dr_golden` on the loopback API |
| `coverage-row.json` | One archive coverage row | `GET /api/v1/archive/coverage?definition=own_feed` |
| `export-manifest.json` | Ordered export manifest | `exportDraft(...)` |

All fixtures are synthetic: fixed ids (`dr_golden`, `art_golden`,
`as_000000000001/2`), fixed instants (`2026-01-10T09:00:00.000Z`,
`2026-03-09T10:00:00.000Z`) and the deterministic JPEG fixture from
`tests/helpers/jpeg.ts`. No real photos, filenames, volumes, tokens or paths
are involved. The only runtime-only field, `exportedAt`, is replaced with the
fixed instant before comparison.

## Deliberate updates

A golden failure means a projection changed. Review the diff and decide
whether the change is intended; never regenerate blindly.

```sh
IGPLAN_UPDATE_GOLDENS=1 node --test tests/goldens.test.ts
git diff -- tests/goldens
node --test tests/goldens.test.ts   # must pass without the update flag
```
