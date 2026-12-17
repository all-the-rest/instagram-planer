/**
 * Deterministic projection goldens.
 *
 * The goldens under tests/goldens/ are checked-in expectations for three key
 * projections: the draft view served by the loopback API, one archive coverage
 * row, and an export manifest. They are produced from fixed synthetic ids,
 * timestamps and JPEG fixtures — no random ids, no wall clock and no private
 * data. `exportedAt` is runtime-only and normalised to a fixed instant before
 * comparison (documented in tests/goldens/README.md).
 *
 * Deliberate update: IGPLAN_UPDATE_GOLDENS=1 node --test tests/goldens.test.ts
 */

import { strict as assert } from "node:assert";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { startAppServer } from "../src/app/server.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { exportDraft, type ExportManifest } from "../src/export/offline.ts";
import type { Classification } from "../src/policy/contract.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = join(HERE, "goldens");
const UPDATE = process.env["IGPLAN_UPDATE_GOLDENS"] === "1";
const SESSION = "golden-session-token";
const FIXED_TIME = "2026-01-10T09:00:00.000Z";

function assertGolden(name: string, projection: unknown): void {
  const expected = `${JSON.stringify(projection, null, 2)}\n`;
  const path = join(GOLDEN_DIR, name);
  if (UPDATE) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, expected, "utf8");
    return;
  }
  assert.equal(existsSync(path), true, `missing golden ${name}; run: IGPLAN_UPDATE_GOLDENS=1 node --test tests/goldens.test.ts`);
  assert.equal(
    readFileSync(path, "utf8"),
    expected,
    `golden drift in ${name}; review the diff, then run IGPLAN_UPDATE_GOLDENS=1 node --test tests/goldens.test.ts`,
  );
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

/** Seed one tiny, fully synthetic world with explicit ids and instants. */
function seed(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-goldens-"));
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  const db = openDatabase(config.databasePath);
  const repo = new Repository(db);
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc_golden','instagram_login','ig-ext-golden','golden_account',?,?)",
  ).run(FIXED_TIME, FIXED_TIME);
  db.prepare(
    "INSERT INTO drafts (id, revision, format, account_id, source_kind, source_ref, caption, timezone, status, policy_state, created_at, updated_at) VALUES ('dr_golden',1,'carousel','acc_golden','article','art_golden','Golden caption','Europe/Vienna','draft','unknown',?,?)",
  ).run(FIXED_TIME, FIXED_TIME);

  // Derivative lookup accepts only hex asset ids after the `as_` prefix.
  const assets: { id: string; classification: Classification; altText: string }[] = [
    { id: "as_000000000001", classification: "green", altText: "Golden alt one" },
    { id: "as_000000000002", classification: "yellow", altText: "Golden alt two" },
  ];
  assets.forEach((asset, index) => {
    repo.registerAsset({
      id: asset.id,
      classification: asset.classification,
      classificationVersion: "v1",
      contentHash: `hash-${asset.id}`,
      provenance: "export",
    });
    repo.addDraftImage("dr_golden", asset.id, { altText: asset.altText, position: index });
    mkdirSync(join(config.mediaDir, asset.id), { recursive: true });
    writeFileSync(
      join(config.mediaDir, asset.id, "derivative.jpg"),
      jpegFixture({ width: 1080, height: 1350, label: `golden-label-${index + 1}` }),
    );
    repo.addRightsDecision({
      id: `rd_${asset.id}`,
      scopeKind: "asset",
      scopeId: asset.id,
      source: "human",
      status: "confirmed",
      rights: "cleared",
      externalProcessing: "allowed",
      instagramAllowed: true,
      aiAllowed: true,
      createdAt: FIXED_TIME,
    });
  });

  repo.upsertArticle({
    id: "art_golden",
    title: "Golden article",
    eventDate: "2026-03-08",
    publicationState: "published",
  });
  repo.upsertMedia({
    id: "ig_golden_feed",
    accountId: "acc_golden",
    mediaType: "IMAGE",
    timestampUtc: "2026-03-09T10:00:00.000Z",
    origin: "own",
  });
  repo.upsertLink({
    kind: "article_post",
    articleId: "art_golden",
    mediaId: "ig_golden_feed",
    status: "confirmed",
    evidence: "own_publish",
    evidenceLevel: 2,
  });
  repo.upsertSyncState({
    source: "instagram",
    accountId: "acc_golden",
    lastSuccessAt: "2026-03-10T00:00:00.000Z",
    status: "success",
    warnings: [],
  });

  return {
    repo,
    config,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withServer<T>(f: Fixture, run: (url: string) => Promise<T>): Promise<T> {
  const server = await startAppServer({ config: f.config, repo: f.repo, sessionToken: SESSION });
  try {
    return await run(server.url);
  } finally {
    await server.close();
  }
}

async function getJson<T>(base: string, path: string): Promise<T> {
  const response = await fetch(`${base}${path}`, { headers: { "x-session-token": SESSION } });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text) as T;
}

test("golden: draft projection served by the loopback API", async () => {
  const f = seed();
  try {
    const projection = await withServer(f, (url) =>
      getJson<Record<string, unknown>>(url, "/api/v1/drafts/dr_golden"));
    assertGolden("draft-projection.json", projection);
  } finally {
    f.close();
  }
});

test("golden: archive coverage row served by the loopback API", async () => {
  const f = seed();
  try {
    const data = await withServer(f, (url) =>
      getJson<{ rows: Record<string, unknown>[] }>(url, "/api/v1/archive/coverage?definition=own_feed"));
    const row = data.rows.find((entry) => entry["articleId"] === "art_golden");
    assert.ok(row, "golden coverage row missing");
    assertGolden("coverage-row.json", row);
  } finally {
    f.close();
  }
});

test("golden: export manifest projection (runtime timestamp normalised)", () => {
  const f = seed();
  try {
    const exported = exportDraft(f.repo, f.config, "dr_golden");
    const manifest: ExportManifest = { ...exported.manifest, exportedAt: FIXED_TIME };
    assertGolden("export-manifest.json", manifest);
  } finally {
    f.close();
  }
});
