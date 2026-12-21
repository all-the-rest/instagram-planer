import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { DEFAULT_PUBLISH_LIMITS } from "../src/export/offline.ts";
import { sanitizeJpeg } from "../src/ingest/jpeg.ts";
import type { Classification } from "../src/policy/contract.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import {
  reconcilePublishJob, runPublishJob, type PublishDeps, type PublishSteps,
} from "../src/publish/pipeline.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository, type DraftFormat, type PublishJob } from "../src/store/repository.ts";
import type { StartImageJobSessionOptions } from "../src/transport/image-session.ts";
import { SimulatedTunnelProvider, type TunnelProvider } from "../src/transport/tunnel.ts";
import { fakeImageSession, grantRights } from "./harness/fixtures.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

interface Call {
  method: "get" | "post";
  path: string;
  params: Record<string, string>;
  form: Record<string, string>;
}

/**
 * Scripted Meta stand-in. GET shapes: quota is {data:[{quota_total,quota_usage}]},
 * status is {data:[{status_code}]}, children is {data:[{id}]}, details are
 * {data:[{...}]}. `topLevel` switches quota/status to flat responses (both
 * shapes are parsed defensively). POST /media returns {id:"cont_N"},
 * POST /media_publish returns {id:"media_N"}.
 */
class FakeGraph implements GraphClient {
  readonly calls: Call[] = [];
  statusCodes: string[] = [];
  statusDefault = "FINISHED";
  topLevel = false;
  quota: GraphPage = { data: [{ quota_total: 100, quota_usage: 3 }] };
  children: string[] = [];
  details: Record<string, Record<string, unknown>> = {};
  publishResponseExtra: Record<string, unknown> = {};
  failPublishOnce: string | null = null;
  private containerSeq = 0;
  private mediaSeq = 0;

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls.push({ method: "get", path, params, form: {} });
    const fields = params["fields"] ?? "";
    if (fields.includes("status_code")) {
      const status = this.statusCodes.shift() ?? this.statusDefault;
      return this.topLevel ? { status_code: status } as unknown as GraphPage : { data: [{ status_code: status }] };
    }
    if (path.includes("content_publishing_limit")) {
      if (!this.topLevel) return this.quota;
      const data = (Array.isArray(this.quota.data) ? this.quota.data[0] ?? {} : {}) as Record<string, unknown>;
      return {
        quota_total: data["quota_total"],
        quota_usage: data["quota_usage"],
      } as unknown as GraphPage;
    }
    if (path.endsWith("/children")) return { data: this.children.map((id) => ({ id })) };
    const detail = this.details[path];
    return { data: [detail ?? {}] };
  }

  async getNode(path: string): Promise<Record<string, unknown>> {
    throw new Error(`unexpected node read: ${path}`);
  }

  async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls.push({ method: "post", path, params: {}, form });
    if (path.endsWith("/media_publish")) {
      if (this.failPublishOnce !== null) {
        const message = this.failPublishOnce;
        this.failPublishOnce = null;
        throw new Error(message);
      }
      this.mediaSeq += 1;
      return { id: `media_${this.mediaSeq}`, ...this.publishResponseExtra };
    }
    if (path.endsWith("/media")) {
      this.containerSeq += 1;
      return { id: `cont_${this.containerSeq}` };
    }
    throw new Error(`unexpected post path ${path}`);
  }

  containerPosts(): Call[] {
    return this.calls.filter((call) => call.method === "post" && call.path.endsWith("/media"));
  }
  publishPosts(): Call[] {
    return this.calls.filter((call) => call.method === "post" && call.path.endsWith("/media_publish"));
  }
  mediaPosts(): Call[] {
    return [...this.containerPosts(), ...this.publishPosts()];
  }
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-publish-"));
  const db = openDatabase(":memory:");
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  return {
    repo: new Repository(db),
    config,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface SeedTag {
  handle: string;
  role: "mention" | "image_tag" | "collaborator";
  assetIndex?: number;
  x?: number;
  y?: number;
}

interface SeedOptions {
  format?: DraftFormat;
  count?: number;
  caption?: string;
  classification?: Classification;
  classificationVersion?: string;
  altTexts?: string[];
  sourceRef?: string | null;
  draftAccountId?: string | null;
  approvalAccountId?: string | null;
  /** Tamper the approval row after signing (negative tests only). */
  mediaHashes?: string[];
  /** Distinct sanitized bytes per image so hash order can be tested. */
  distinctBytes?: boolean;
  swapHashes?: boolean;
  personTags?: SeedTag[];
  scheduleLocal?: string | null;
  manualFinish?: boolean;
}

interface SeedFixture extends Fixture {
  draftId: string;
  assetIds: string[];
  approvalId: string;
  jobId: string;
  hashes: string[];
}

/** Seed via createApproval: every job has a real signed, verified record. */
function seed(options: SeedOptions = {}): SeedFixture {
  const f = fixture();
  f.repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
    .run();
  const format = options.format ?? "feed";
  const count = options.count ?? (format === "carousel" ? 3 : format === "story" ? 2 : 1);
  const classification = options.classification ?? "green";
  // A red asset cannot be approved at all; negative tests approve green and
  // then flip the classification to red to exercise verification.
  const initialClassification: Classification = classification === "red" ? "green" : classification;
  const caption = options.caption ?? "Ein schöner Abend.";
  const bytesFor = (index: number): Buffer<ArrayBufferLike> => {
    const story = format === "story" || format === "reel";
    const height = (story ? 1920 : 1350) - (options.distinctBytes === true ? index * 8 : 0);
    return jpegFixture({ width: 1080, height });
  };

  const draft = f.repo.createDraft({
    format,
    sourceKind: "article",
    sourceRef: options.sourceRef ?? null,
    caption,
    accountId: options.draftAccountId === undefined ? "acc" : options.draftAccountId,
  });
  if (options.sourceRef !== undefined && options.sourceRef !== null) {
    f.repo.upsertArticle({ id: options.sourceRef, title: "Testartikel" });
  }
  const altTexts = options.altTexts ?? Array.from({ length: count }, (_, index) => `Alt ${index + 1}`);
  const assetIds = altTexts.map((altText, index) => {
    const assetId = f.repo.registerAsset({
      classification: initialClassification,
      classificationVersion: options.classificationVersion ?? currentEligibilityVersion(f.repo),
      contentHash: `hash-${index}`,
    });
    f.repo.addDraftImage(draft.id, assetId, { altText });
    mkdirSync(join(f.config.mediaDir, assetId), { recursive: true });
    writeFileSync(join(f.config.mediaDir, assetId, "derivative.jpg"), bytesFor(index));
    return assetId;
  });
  grantRights(f.repo, assetIds);
  for (const tag of options.personTags ?? []) {
    f.repo.addPersonTag({
      draftId: draft.id,
      handle: tag.handle,
      role: tag.role,
      assetId: tag.assetIndex === undefined ? null : assetIds[tag.assetIndex] ?? null,
      x: tag.x ?? null,
      y: tag.y ?? null,
      confirmed: true,
    });
  }

  const created = createApproval(f.repo, f.config, draft.id, {
    accountId: "acc",
    ...(options.scheduleLocal === undefined ? {} : { scheduleLocal: options.scheduleLocal }),
    ...(initialClassification === "yellow" ? { yellowNoNamesConfirmed: true } : {}),
    ...(options.manualFinish === true ? { manualFinish: true } : {}),
  });
  if (classification === "red") {
    for (const assetId of assetIds) {
      f.repo.db.prepare("UPDATE assets SET classification = 'red' WHERE id = ?").run(assetId);
    }
  }
  const hashes = created.payload.mediaHashes;
  const tampered = options.mediaHashes ?? (options.swapHashes === true ? [...hashes].reverse() : null);
  if (tampered !== null) {
    f.repo.db.prepare("UPDATE approvals SET media_hashes_json = ? WHERE id = ?")
      .run(JSON.stringify(tampered), created.approvalId);
    f.repo.db.prepare("UPDATE publish_jobs SET media_hashes_json = ? WHERE id = ?")
      .run(JSON.stringify(tampered), created.jobId);
  }
  if (options.approvalAccountId !== undefined) {
    f.repo.db.prepare("UPDATE approvals SET account_id = ? WHERE id = ?")
      .run(options.approvalAccountId, created.approvalId);
  }
  return {
    ...f, draftId: draft.id, assetIds,
    approvalId: created.approvalId, jobId: created.jobId, hashes,
  };
}

function deps(s: SeedFixture, graph: FakeGraph, overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    repo: s.repo,
    config: s.config,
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

function stepsOf(job: { stepsJson: string }): PublishSteps {
  return JSON.parse(job.stepsJson) as PublishSteps;
}

// ------------------------------------------------------------------ happy paths

// The startSession seam returns a fake session: this pins the production
// default (inProcess: false), it does not start or prove a sandboxed child.
test("without a session opt-in the pipeline passes inProcess: false to the session starter", async () => {
  const s = seed({ sourceRef: "ar_1" });
  const graph = new FakeGraph();
  try {
    const seen: StartImageJobSessionOptions[] = [];
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      sessionOptions: undefined,
      startSession: async (options) => {
        seen.push(options);
        return fakeImageSession(options);
      },
    }));
    assert.equal(job.state, "published");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.inProcess, false, "production default must use the child path");
  } finally {
    s.close();
  }
});

test("in-process and session-replacement overrides are refused outside the test runner", async () => {
  const s = seed({ sourceRef: "ar_1" });
  const graph = new FakeGraph();
  const previous = process.env["NODE_TEST_CONTEXT"];
  delete process.env["NODE_TEST_CONTEXT"];
  try {
    const variants: Partial<PublishDeps>[] = [
      { sessionOptions: { inProcess: true } },
      { sessionOptions: undefined, startSession: async (options) => fakeImageSession(options) },
    ];
    for (const variant of variants) {
      await assert.rejects(
        () => runPublishJob(s.jobId, deps(s, graph, variant)),
        (error: unknown) => error instanceof AppError && error.code === "validation" &&
          /test-only/.test(error.message),
      );
    }
    // Refused before any lease, state change or graph call.
    assert.equal(s.repo.getJob(s.jobId).state, "approved");
    assert.deepEqual(graph.calls, []);
  } finally {
    if (previous === undefined) delete process.env["NODE_TEST_CONTEXT"];
    else process.env["NODE_TEST_CONTEXT"] = previous;
    s.close();
  }
});

test("feed happy path: one container, poll->publish, archive links, session stopped", async () => {
  // Tags exist BEFORE approval so the signed payload binds them.
  const s = seed({
    sourceRef: "ar_1",
    personTags: [
      { handle: "friend", role: "image_tag", assetIndex: 0, x: 0.5, y: 0.5 },
      { handle: "buddy", role: "collaborator" },
      { handle: "mentioner", role: "mention" },
    ],
  });

  const graph = new FakeGraph();
  graph.statusCodes = ["IN_PROGRESS", "FINISHED"];
  graph.details["/media_1"] = { permalink: "perm-feed-1", timestamp: "2026-01-10T12:30:00Z" };
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "published");
    assert.equal(job.mediaId, "media_1");
    assert.equal(job.permalink, "perm-feed-1");
    assert.equal(job.publishedAt, "2026-01-10T12:30:00Z");

    assert.equal(graph.containerPosts().length, 1);
    const form = graph.containerPosts()[0]!.form;
    assert.ok(form["image_url"]);
    assert.equal(form["caption"], "Ein schöner Abend.");
    assert.equal(form["alt_text"], "Alt 1");
    assert.deepEqual(JSON.parse(form["collaborators"]!), ["buddy"]);
    assert.deepEqual(JSON.parse(form["user_tags"]!), [{ username: "friend", x: 0.5, y: 0.5 }]);
    assert.equal(graph.publishPosts().length, 1);
    assert.deepEqual(graph.publishPosts()[0]!.form, { creation_id: "cont_1" });
    assert.ok(graph.calls.some((call) => call.path === "/cont_1" && call.params["fields"] === "status_code"));

    assert.equal(s.repo.getMedia("media_1")?.["origin"], "own");
    assert.equal(s.repo.getMedia("media_1")?.["product_type"], "FEED");
    const links = s.repo.listLinks();
    assert.ok(links.some((link) => link.kind === "article_post" && link.mediaId === "media_1" &&
      link.status === "confirmed" && link.evidence === "own_publish" && link.evidenceLevel === 1));
    assert.ok(links.some((link) => link.kind === "photo_media" && link.assetId === s.assetIds[0] &&
      link.mediaId === "media_1" && link.evidence === "own_publish"));

    const steps = stepsOf(job);
    assert.equal(steps.precheck, "ok");
    assert.deepEqual(steps.quota, { total: 100, usage: 3 });
    assert.equal(steps.containers.parent, "cont_1");
    assert.deepEqual(steps.publishedMediaIds, ["media_1"]);
    assert.equal(steps.publishAttempts["cont_1"], true);
    assert.equal(steps.archive, "ok");
    assert.equal(steps.cleanup, "ok");

    await assert.rejects(() => fetch(form["image_url"]!, { redirect: "error" }));
  } finally {
    s.close();
  }
});

test("carousel happy path: children first, parent last, children reconciled", async () => {
  const s = seed({ format: "carousel", count: 3, sourceRef: "ar_car" });
  const graph = new FakeGraph();
  graph.children = ["child_1", "child_2", "child_3"];
  graph.details["/media_1"] = { permalink: "perm-car-1", timestamp: "2026-01-10T12:30:00Z" };
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "published");
    const posts = graph.containerPosts();
    assert.equal(posts.length, 4);
    for (let index = 0; index < 3; index++) {
      const form = posts[index]!.form;
      assert.equal(form["is_carousel_item"], "true");
      assert.ok(form["image_url"]);
      assert.equal(form["alt_text"], `Alt ${index + 1}`);
      assert.equal(form["caption"], undefined);
    }
    const parent = posts[3]!.form;
    assert.equal(parent["media_type"], "CAROUSEL");
    assert.equal(parent["children"], "cont_1,cont_2,cont_3");
    assert.equal(parent["caption"], "Ein schöner Abend.");
    assert.equal(parent["image_url"], undefined);
    assert.equal(graph.publishPosts().length, 1);

    assert.equal(s.repo.getMedia("media_1")?.["media_type"], "CAROUSEL_ALBUM");
    for (let index = 0; index < 3; index++) {
      const child = s.repo.getMedia(`child_${index + 1}`);
      assert.equal(child?.["parent_id"], "media_1");
      assert.equal(child?.["child_position"], index);
      assert.ok(s.repo.listLinks().some((link) => link.kind === "photo_media" &&
        link.assetId === s.assetIds[index] && link.mediaId === `child_${index + 1}`));
    }
    const steps = stepsOf(job);
    assert.deepEqual(steps.containers.children, ["cont_1", "cont_2", "cont_3"]);
    assert.equal(steps.containers.parent, "cont_4");
  } finally {
    s.close();
  }
});

test("unreconciled carousel children keep photo links at recheck/level 4", async () => {
  const s = seed({ format: "carousel", count: 3, sourceRef: "ar_mismatch" });
  const graph = new FakeGraph();
  graph.children = ["child_1", "child_2"]; // fewer than the 3 draft images
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.match(job.state, /^published/);
    assert.match(job.warningsJson, /children not reconciled/);
    const photoLinks = s.repo.listLinks().filter((link) => link.kind === "photo_media");
    assert.equal(photoLinks.length, 3);
    assert.ok(photoLinks.every((link) => link.status === "recheck" && link.evidence === "own_publish" &&
      link.evidenceLevel === 4 && link.mediaId === "media_1"));
    const article = s.repo.listLinks().find((link) => link.kind === "article_post");
    assert.equal(article?.status, "confirmed");
    assert.equal(article?.evidenceLevel, 1);
  } finally {
    s.close();
  }
});

test("story: page 2 ERROR fails, rerun publishes only the missing page", async () => {
  const s = seed({ format: "story", count: 2 });
  const graph = new FakeGraph();
  graph.statusCodes = ["FINISHED", "EXPIRED"];
  graph.details["/media_1"] = { permalink: "perm-page-1", timestamp: "2026-01-10T12:30:00Z" };
  graph.details["/media_2"] = { permalink: "perm-page-2", timestamp: "2026-01-10T12:31:00Z" };
  try {
    const first = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(first.state, "failed");
    assert.match(first.error ?? "", /EXPIRED/);
    assert.equal(graph.publishPosts().length, 1);
    assert.equal(graph.containerPosts().length, 2);
    const firstSteps = stepsOf(first);
    assert.equal(firstSteps.containers.pages[0]?.mediaId, "media_1");
    assert.equal(firstSteps.containers.pages[1]?.mediaId, undefined);

    graph.statusCodes = ["FINISHED"]; // only the missing page is polled now
    const second = await runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" }));
    assert.equal(second.state, "published");
    assert.equal(graph.containerPosts().length, 2); // page 1 container not recreated
    assert.equal(graph.publishPosts().length, 2); // exactly one additional publish
    assert.deepEqual(graph.publishPosts()[1]!.form, { creation_id: "cont_2" });
    const secondSteps = stepsOf(second);
    assert.equal(secondSteps.containers.pages[0]?.mediaId, "media_1");
    assert.equal(secondSteps.containers.pages[1]?.mediaId, "media_2");
    assert.deepEqual(secondSteps.publishedMediaIds, ["media_1", "media_2"]);
  } finally {
    s.close();
  }
});

test("story with manual finish is parked before any network call and cannot be resumed", async () => {
  const s = seed({ format: "story", count: 2, manualFinish: true });
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "manual_finish");
    assert.match(job.warningsJson, /manual finish \(stickers\)/);
    assert.equal(graph.calls.length, 0);
    await assert.rejects(
      () => runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" })),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
  } finally {
    s.close();
  }
});

// -------------------------------------------------------------- blocked cases

test("quota exhausted fails before any media POST", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.quota = { data: [{ quota_total: 10, quota_usage: 10 }] };
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /quota exhausted/);
    assert.deepEqual(stepsOf(job).quota, { total: 10, usage: 10 });
    assert.equal(graph.mediaPosts().length, 0);
  } finally {
    s.close();
  }
});

test("yellow approval needs confirmation; tampered asset versions are rejected", async () => {
  // Approve green first, then reclassify yellow: no approval can be created
  // for a yellow post without explicit human confirmation.
  const s = seed();
  const assetId = s.assetIds[0]!;
  try {
    s.repo.db.prepare("UPDATE assets SET classification = 'yellow' WHERE id = ?").run(assetId);
    assert.throws(
      () => createApproval(s.repo, s.config, s.draftId, { accountId: "acc" }),
      /manual confirmation required/,
    );
    const approved = createApproval(s.repo, s.config, s.draftId, {
      accountId: "acc", yellowNoNamesConfirmed: true,
    });
    assert.deepEqual(approved.payload.yellow, {
      statement: "no_depicted_person_named",
      assetVersions: { [assetId]: currentEligibilityVersion(s.repo) },
    });

    const row = s.repo.db.prepare("SELECT payload_json FROM approvals WHERE id = ?")
      .get(approved.approvalId) as { payload_json: string };
    const payload = JSON.parse(row.payload_json) as {
      yellow: { assetVersions: Record<string, string> };
    };
    payload.yellow.assetVersions[assetId] = "v0"; // tamper a signed asset version
    s.repo.db.prepare("UPDATE approvals SET payload_json = ? WHERE id = ?")
      .run(JSON.stringify(payload), approved.approvalId);

    const blockedGraph = new FakeGraph();
    const blocked = await runPublishJob(approved.jobId, deps(s, blockedGraph));
    assert.equal(blocked.state, "failed");
    assert.match(blocked.error ?? "", /approval verification failed/);
    assert.equal(blockedGraph.calls.length, 0); // verification before quota/tunnel

    const good = createApproval(s.repo, s.config, s.draftId, {
      accountId: "acc", yellowNoNamesConfirmed: true,
    });
    const goodGraph = new FakeGraph();
    goodGraph.details["/media_1"] = { permalink: "perm-yellow", timestamp: "2026-01-10T12:30:00Z" };
    const published = await runPublishJob(good.jobId, deps(s, goodGraph));
    assert.equal(published.state, "published");
    assert.equal(goodGraph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

test("red asset found after approval fails verification with no graph calls", async () => {
  const s = seed({ classification: "red" });
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /approval verification failed/);
    assert.equal(graph.calls.length, 0);
  } finally {
    s.close();
  }
});

test("media changed since approval fails before publishing", async () => {
  const s = seed({ mediaHashes: ["deadbeef"] });
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /media changed since approval/);
    assert.equal(graph.mediaPosts().length, 0);
  } finally {
    s.close();
  }
});

test("approval without media hashes fails: every image must be bound", async () => {
  const s = seed({ mediaHashes: [] });
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /approval does not bind all media/);
    assert.equal(graph.mediaPosts().length, 0);
  } finally {
    s.close();
  }
});

test("hash order is significant: swapped carousel hashes fail", async () => {
  const s = seed({ format: "carousel", count: 2, distinctBytes: true, swapHashes: true });
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /media changed since approval/);
    assert.equal(graph.mediaPosts().length, 0);
  } finally {
    s.close();
  }
});

test("poll PUBLISHED before publish leaves status_unknown and sends no media_publish", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusCodes = ["PUBLISHED"];
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "status_unknown");
    assert.match(job.error ?? "", /already published; media id unknown/);
    assert.equal(graph.publishPosts().length, 0);
    assert.deepEqual(stepsOf(job).publishAttempts, {});
  } finally {
    s.close();
  }
});

test("top-level quota and status responses are parsed defensively", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.topLevel = true; // no data[] wrapper
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "published");
    assert.deepEqual(stepsOf(job).quota, { total: 100, usage: 3 });
    assert.equal(graph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

test("poll timeout with always IN_PROGRESS yields status_unknown, no publish", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusDefault = "IN_PROGRESS";
  let clock = 0;
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      maxPollMs: 300,
      now: () => new Date(Date.parse("2026-01-10T12:00:00Z") + (clock += 200)),
    }));
    assert.equal(job.state, "status_unknown");
    assert.match(job.error ?? "", /status unknown after polling timeout/);
    assert.equal(graph.publishPosts().length, 0);
  } finally {
    s.close();
  }
});

test("injected publish limits are enforced before any graph call", async () => {
  const s = seed(); // default fixture is 1080 px wide
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      limits: { ...DEFAULT_PUBLISH_LIMITS, widthMax: 1000 },
    }));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /precheck failed/);
    assert.match(job.error ?? "", /width 1080 outside 320-1000 px/);
    assert.equal(graph.calls.length, 0);
  } finally {
    s.close();
  }
});

test("container EXPIRED fails with no publish attempt", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusCodes = ["EXPIRED"];
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /EXPIRED/);
    assert.equal(graph.publishPosts().length, 0);
    assert.deepEqual(stepsOf(job).publishAttempts, {});
  } finally {
    s.close();
  }
});

// -------------------------------------------------------- unknown + reconcile

test("publish POST throw -> status_unknown; rerun conflicts; reconcile stays unknown without republish", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.failPublishOnce = "simulated network failure";
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "status_unknown");
    assert.equal(graph.publishPosts().length, 1);
    assert.equal(stepsOf(job).publishAttempts["cont_1"], true);

    await assert.rejects(
      () => runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" })),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );

    // Meta reports PUBLISHED with the container's own id: no media id is
    // recoverable, so the job stays unknown and the post is never repeated.
    graph.statusCodes = ["PUBLISHED"];
    const reconciled = await reconcilePublishJob(s.jobId, deps(s, graph));
    assert.equal(reconciled.state, "status_unknown");
    assert.match(reconciled.warningsJson, /media id cannot be recovered via API/);
    assert.equal(graph.publishPosts().length, 1); // no media_publish during reconcile
    assert.equal(graph.calls.some((call) => call.params["fields"]?.includes("id,permalink")), false);
  } finally {
    s.close();
  }
});

test("reconcile with IN_PROGRESS stays status_unknown and never publishes", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.failPublishOnce = "network";
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "status_unknown");
    graph.statusCodes = ["IN_PROGRESS"];
    const again = await reconcilePublishJob(s.jobId, deps(s, graph));
    assert.equal(again.state, "status_unknown");
    assert.equal(graph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

test("reconcile of a PUBLISHED container without a media id stays unknown with a warning", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.failPublishOnce = "network";
  try {
    await runPublishJob(s.jobId, deps(s, graph));
    graph.statusCodes = ["PUBLISHED"];
    const again = await reconcilePublishJob(s.jobId, deps(s, graph));
    assert.equal(again.state, "status_unknown");
    assert.match(again.warningsJson, /check in Meta app/);
    assert.equal(graph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

// ------------------------------------------------------- crash + idempotency

test("crash after container persist resumes without recreating the container", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusCodes = ["FINISHED"];
  let crashed = false;
  try {
    await assert.rejects(
      () => runPublishJob(s.jobId, deps(s, graph, {
        hooks: {
          afterStep: (step) => {
            if (step === "container:0") {
              crashed = true;
              throw new Error("simulated crash");
            }
          },
        },
      })),
      /simulated crash/,
    );
    assert.equal(crashed, true);
    const mid = s.repo.getJob(s.jobId);
    assert.equal(mid.state, "publishing");
    assert.equal(stepsOf(mid).containers.parent, "cont_1");
    // A real crash never unwinds finally: emulate an expired lease.
    s.repo.db.prepare("UPDATE publish_jobs SET lease_until = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", s.jobId);

    const resumed = await runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" }));
    assert.equal(resumed.state, "published");
    assert.equal(graph.containerPosts().length, 1);
    assert.equal(graph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

test("expired lease + second runner cannot double-publish", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusCodes = ["FINISHED"];
  let hookFired = false;
  let firstOutcome: PublishJob | Error;
  try {
    try {
      firstOutcome = await runPublishJob(s.jobId, deps(s, graph, {
        leaseOwner: "owner-1",
        hooks: {
          afterStep: async (step) => {
            if (step !== "container:0" || hookFired) return;
            hookFired = true;
            // Simulate a lease timeout, then let a second process fully finish.
            s.repo.db.prepare("UPDATE publish_jobs SET lease_until = ? WHERE id = ?")
              .run("2000-01-01T00:00:00.000Z", s.jobId);
            await runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" }));
          },
        },
      }));
    } catch (error) {
      firstOutcome = error as Error;
    }
    assert.equal(hookFired, true);
    if (firstOutcome instanceof Error) {
      assert.equal((firstOutcome as AppError).code, "conflict");
    } else {
      assert.equal(firstOutcome.state, "published");
    }
    const finalJob = s.repo.getJob(s.jobId);
    assert.equal(finalJob.state, "published");
    assert.ok(finalJob.mediaId !== null);
    assert.deepEqual(stepsOf(finalJob).publishedMediaIds, [finalJob.mediaId]);
    assert.equal(graph.containerPosts().length, 1);
    assert.equal(graph.publishPosts().length, 1); // exactly one media_publish total
  } finally {
    s.close();
  }
});

test("running a published job again is an idempotent no-op", async () => {
  const s = seed();
  const graph = new FakeGraph();
  try {
    const first = await runPublishJob(s.jobId, deps(s, graph));
    const before = graph.calls.length;
    const second = await runPublishJob(s.jobId, deps(s, graph, { leaseOwner: "owner-2" }));
    assert.equal(second.state, "published");
    assert.equal(second.mediaId, first.mediaId);
    assert.equal(graph.calls.length, before);
    assert.equal(graph.publishPosts().length, 1);
  } finally {
    s.close();
  }
});

// ------------------------------------------------------------------ warnings

test("config_issue in the publish response yields published_with_warnings", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.publishResponseExtra = { config_issue: "caption trimmed" };
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    assert.equal(job.state, "published_with_warnings");
    assert.match(job.warningsJson, /config_issue: caption trimmed/);
    assert.equal(job.mediaId, "media_1"); // the post is live and is never reposted
  } finally {
    s.close();
  }
});

test("no tunnel public URL, opaque image id or http URL is persisted", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.details["/media_1"] = { permalink: "perm-feed-1", timestamp: "2026-01-10T12:30:00Z" };
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph));
    const imageUrl = graph.containerPosts()[0]!.form["image_url"]!;
    const opaque = /\/m\/([^.]+)\.jpg/u.exec(imageUrl)?.[1] ?? "";
    assert.ok(opaque.length > 0);
    const serialised = `${JSON.stringify(job)}${job.stepsJson}`;
    assert.equal(serialised.includes(opaque), false);
    assert.equal(serialised.includes(imageUrl), false);
    assert.equal(serialised.includes("http"), false);
    assert.equal(job.error, null);
  } finally {
    s.close();
  }
});

test("source revalidation rejects before any graph call or tunnel connection", async () => {
  const s = seed();
  const graph = new FakeGraph();
  let tunnelConnects = 0;
  const tunnelProvider: TunnelProvider = {
    async connect(args) {
      tunnelConnects += 1;
      return { urls: { [args.routeName]: `http://127.0.0.1:${args.localPort}` }, close: async () => {} };
    },
  };
  try {
    const seen: string[] = [];
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      tunnelProvider,
      revalidateDraft: (draftId) => {
        seen.push(draftId);
        return { ok: false, message: "volume_mismatch for asset as_x (unknown)" };
      },
    }));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /source_revalidation_blocked: volume_mismatch/u);
    assert.deepEqual(seen, [s.draftId]);
    assert.equal(graph.calls.length, 0);
    assert.equal(tunnelConnects, 0);
  } finally {
    s.close();
  }
});

test("a throwing revalidation hook holds the job closed", async () => {
  const s = seed();
  const graph = new FakeGraph();
  try {
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      revalidateDraft: () => { throw new Error("volume unreadable"); },
    }));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /source_revalidation_blocked: source revalidation unreadable/u);
    assert.equal(graph.calls.length, 0);
  } finally {
    s.close();
  }
});

test("a passing revalidation hook does not block a green publish", async () => {
  const s = seed();
  const graph = new FakeGraph();
  graph.statusCodes = ["IN_PROGRESS", "FINISHED"];
  graph.details["/media_1"] = { permalink: "perm-feed-1", timestamp: "2026-01-10T12:30:00Z" };
  try {
    let calls = 0;
    const job = await runPublishJob(s.jobId, deps(s, graph, {
      revalidateDraft: () => { calls += 1; return { ok: true }; },
    }));
    assert.equal(calls, 1);
    assert.equal(job.state, "published");
  } finally {
    s.close();
  }
});
