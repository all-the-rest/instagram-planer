/** Small shared fixtures for acceptance tests; all data is synthetic. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphClient } from "../../src/archive/meta-graph.ts";
import { createApproval } from "../../src/approval/approve.ts";
import { resolveConfig, type AppConfig } from "../../src/core/config.ts";
import type { PublishDeps } from "../../src/publish/pipeline.ts";
import { openDatabase } from "../../src/store/db.ts";
import { Repository, type DraftFormat } from "../../src/store/repository.ts";
import { currentEligibilityVersion } from "../../src/policy/classification.ts";
import type { ImageJobSession, StartImageJobSessionOptions } from "../../src/transport/image-session.ts";
import { SimulatedTunnelProvider } from "../../src/transport/tunnel.ts";
import { jpegFixture } from "../helpers/jpeg.ts";

export function freshRepo(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext-acc','tester','x','x')",
  ).run();
  return { repo: new Repository(db), close: () => db.close() };
}

export interface SeedTag {
  handle: string;
  role: "mention" | "image_tag" | "collaborator";
  assetIndex?: number;
  x?: number;
  y?: number;
}

export interface RepoFixtureOptions {
  format?: DraftFormat;
  count?: number;
  caption?: string;
  tags?: readonly SeedTag[];
  scheduleLocal?: string | null;
  now?: Date;
  /** `none` leaves rights unknown for negative tests; default grants cleared. */
  rights?: "cleared" | "none";
}

export interface GrantRightsOptions {
  instagram?: boolean;
  ai?: boolean;
  external?: "unknown" | "allowed" | "denied";
  rights?: "unknown" | "cleared" | "restricted" | "denied";
  accreditation?: string | null;
  embargoUntil?: string | null;
}

/** Seed confirmed, human-made rights so happy-path fixtures can export/publish. */
export function grantRights(repo: Repository, assetIds: readonly string[], options: GrantRightsOptions = {}): string[] {
  return assetIds.map((assetId) => repo.addRightsDecision({
    scopeKind: "asset",
    scopeId: assetId,
    source: "human",
    status: "confirmed",
    rights: options.rights ?? "cleared",
    accreditation: options.accreditation ?? null,
    embargoUntil: options.embargoUntil ?? null,
    externalProcessing: options.external ?? "allowed",
    instagramAllowed: options.instagram ?? true,
    aiAllowed: options.ai ?? true,
  }).id);
}

export interface RepoFixture {
  repo: Repository;
  config: AppConfig;
  dir: string;
  draftId: string;
  assetIds: string[];
  close: () => void;
}

export interface ApprovedFixture extends RepoFixture {
  approvalId: string;
  jobId: string;
}

export function repoFixture(options: RepoFixtureOptions = {}): RepoFixture {
  const dir = mkdtempSync(join(tmpdir(), "igp-acceptance-"));
  const db = openDatabase(":memory:");
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  const repo = new Repository(db);
  repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext-acc','tester','x','x')")
    .run();

  const format = options.format ?? "feed";
  const count = options.count ?? (format === "carousel" ? 3 : format === "story" ? 2 : 1);
  const draft = repo.createDraft({
    format,
    sourceKind: "folder",
    caption: options.caption ?? "Ein schoener Abend.",
    accountId: "acc",
  });
  const assetIds: string[] = [];
  for (let index = 0; index < count; index++) {
    const assetId = repo.registerAsset({
      classification: "green",
      classificationVersion: currentEligibilityVersion(repo),
      contentHash: `hash-${index}`,
    });
    repo.addDraftImage(draft.id, assetId, { altText: `Alt ${index + 1}` });
    mkdirSync(join(config.mediaDir, assetId), { recursive: true });
    writeFileSync(
      join(config.mediaDir, assetId, "derivative.jpg"),
      jpegFixture({ width: 1080, height: 1350 - index * 8, label: `fixture-${index}` }),
    );
    assetIds.push(assetId);
  }
  if (options.rights !== "none") grantRights(repo, assetIds);
  for (const tag of options.tags ?? []) {
    repo.addPersonTag({
      draftId: draft.id,
      handle: tag.handle,
      role: tag.role,
      ...(tag.assetIndex === undefined ? {} : { assetId: assetIds[tag.assetIndex] ?? null }),
      ...(tag.x === undefined ? {} : { x: tag.x }),
      ...(tag.y === undefined ? {} : { y: tag.y }),
      confirmed: true,
    });
  }
  return {
    repo,
    config,
    dir,
    draftId: draft.id,
    assetIds,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function approvedFixture(options: RepoFixtureOptions = {}): ApprovedFixture {
  const fixture = repoFixture(options);
  const created = createApproval(fixture.repo, fixture.config, fixture.draftId, {
    accountId: "acc",
    ...(options.scheduleLocal === undefined ? {} : { scheduleLocal: options.scheduleLocal }),
    ...(options.now === undefined ? {} : { now: () => options.now as Date }),
  });
  return { ...fixture, approvalId: created.approvalId, jobId: created.jobId };
}

export function publishDeps(
  fixture: RepoFixture,
  graph: GraphClient,
  overrides: Partial<PublishDeps> = {},
): PublishDeps {
  return {
    repo: fixture.repo,
    config: fixture.config,
    graph,
    tunnelProvider: new SimulatedTunnelProvider(),
    // Fast tests opt in explicitly; production (no sessionOptions) uses the child.
    sessionOptions: { inProcess: true },
    igUserId: "ig-1",
    accountId: "acc",
    now: () => new Date("2026-01-10T12:00:00Z"),
    sleep: async () => {},
    pollIntervalMs: 1,
    maxPollMs: 60_000,
    leaseOwner: "owner-1",
    ...overrides,
  };
}

/** Minimal ImageJobSession for tests that only observe the start options. */
export function fakeImageSession(options: StartImageJobSessionOptions): ImageJobSession {
  return {
    routeName: "igp-fake",
    imageCount: options.images.length,
    publicUrls: options.images.map((_, index) => `http://127.0.0.1:1/m/fake-${index}.jpg`),
    port: 1,
    deadlineAt: new Date("2026-01-10T13:00:00Z"),
    preflightId: "preflight-fake",
    stats: () => ({ requestsServed: 0, bytesServed: 0, rejected: 0 }),
    preflight: async () => {},
    stop: async () => {},
  };
}
