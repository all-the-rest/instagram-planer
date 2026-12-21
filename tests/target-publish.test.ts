import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { runPublishTarget, type TargetPublishDeps } from "../src/publish/target-pipeline.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository, type DraftFormat, type PublishTargetPlatform } from "../src/store/repository.ts";
import type { StartImageJobSessionOptions } from "../src/transport/image-session.ts";
import { SimulatedTunnelProvider, type TunnelProvider } from "../src/transport/tunnel.ts";
import { fakeImageSession, grantRights } from "./harness/fixtures.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

interface Call {
  method: "get" | "post";
  path: string;
  form: Record<string, string>;
}

/** Scripted Meta stand-in for both platforms. */
class FakeGraph implements GraphClient {
  readonly calls: Call[] = [];
  statusDefault = "FINISHED";
  failPublish = false;
  failPhoto = false;
  failDetails = false;
  failQuota = false;
  failContainerAt: number | null = null;
  photoResponse: Record<string, unknown> = {};
  private containerSeq = 0;
  private mediaSeq = 0;

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls.push({ method: "get", path, form: {} });
    if (path.includes("content_publishing_limit")) {
      if (this.failQuota) throw new Error("quota down");
      return { data: [{ quota_total: 100, quota_usage: 1 }] };
    }
    if ((params["fields"] ?? "").includes("status_code")) return { data: [{ status_code: this.statusDefault }] };
    if (this.failDetails) throw new Error("details down");
    return { data: [{}] };
  }

  async getNode(path: string): Promise<Record<string, unknown>> {
    throw new Error(`unexpected node read: ${path}`);
  }

  async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls.push({ method: "post", path, form });
    if (path.endsWith("/media")) {
      this.containerSeq += 1;
      if (this.containerSeq === this.failContainerAt) throw new Error("container creation failed");
      return { id: `cont_${this.containerSeq}` };
    }
    if (path.endsWith("/media_publish")) {
      if (this.failPublish) throw new Error("network down");
      this.mediaSeq += 1;
      return { id: `media_${this.mediaSeq}` };
    }
    if (path.endsWith("/photos")) {
      if (this.failPhoto) throw new Error("network down");
      return { id: "photo_1", post_id: "page_post_1", ...this.photoResponse };
    }
    throw new Error(`unexpected post path ${path}`);
  }

  posts(suffix: string): Call[] {
    return this.calls.filter((call) => call.method === "post" && call.path.endsWith(suffix));
  }
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  draftId: string;
  approvalId: string;
  mediaHashes: string[];
  close: () => void;
}

function fixture(options: { format?: DraftFormat; count?: number; scheduleLocal?: string } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-target-"));
  const config = resolveConfig({ dataDir: join(dir, "data"), create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
    .run();
  const format = options.format ?? "feed";
  const count = options.count ?? (format === "carousel" ? 3 : format === "story" ? 2 : 1);
  const draft = repo.createDraft({ format, sourceKind: "folder", caption: "Ein schöner Abend.", accountId: "acc" });
  if (options.scheduleLocal !== undefined) repo.updateDraft(draft.id, draft.revision, { scheduleLocal: options.scheduleLocal });
  const bytes = jpegFixture({ width: 1080, height: format === "story" ? 1920 : 1350 });
  const assetIds: string[] = [];
  for (let index = 0; index < count; index++) {
    const assetId = repo.registerAsset({
      classification: "green", classificationVersion: currentEligibilityVersion(repo),
      originalName: `geheim-${index}.jpg`, contentHash: `hash-${index}`,
    });
    repo.addDraftImage(draft.id, assetId, { altText: `Alt ${index + 1}` });
    mkdirSync(join(config.mediaDir, assetId), { recursive: true });
    writeFileSync(join(config.mediaDir, assetId, "derivative.jpg"), bytes);
    assetIds.push(assetId);
  }
  grantRights(repo, assetIds);
  const created = createApproval(repo, config, draft.id, { accountId: "acc", now: () => new Date("2026-01-10T10:00:00Z") });
  return {
    repo, config, draftId: draft.id, approvalId: created.approvalId,
    mediaHashes: created.payload.mediaHashes,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createTarget(
  f: Fixture,
  options: {
    platform?: PublishTargetPlatform;
    state?: "approved" | "planned";
    externalId?: string;
    mediaHashes?: string[];
    captionOverride?: string | null;
    approvalId?: string | null;
    dueAt?: string | null;
  } = {},
): ReturnType<Repository["createPublishTarget"]> {
  return f.repo.createPublishTarget({
    draftId: f.draftId,
    platform: options.platform ?? "instagram",
    accountId: "acc",
    targetExternalId: options.externalId ?? (options.platform === "facebook_page" ? "2001" : "1001"),
    approvedRevision: f.repo.getDraft(f.draftId).revision,
    approvalId: options.approvalId === undefined ? f.approvalId : options.approvalId,
    state: options.state ?? "approved",
    mediaHashes: options.mediaHashes ?? f.mediaHashes,
    ...(options.captionOverride === undefined ? {} : { captionOverride: options.captionOverride }),
    ...(options.dueAt === undefined ? {} : { dueAt: options.dueAt }),
  });
}

function deps(f: Fixture, graph: FakeGraph, overrides: Partial<TargetPublishDeps> = {}): TargetPublishDeps {
  return {
    repo: f.repo,
    config: f.config,
    graphFor: () => graph,
    tunnelProvider: new SimulatedTunnelProvider(),
    // Fast tests opt in explicitly; production (no sessionOptions) uses the child.
    sessionOptions: { inProcess: true },
    now: () => new Date("2026-01-10T12:00:00Z"),
    sleep: async () => {},
    pollIntervalMs: 1,
    maxPollMs: 1000,
    leaseOwner: "owner-1",
    ...overrides,
  };
}

// ------------------------------------------------------------- Instagram

// The startSession seam returns a fake session: this pins the production
// default (inProcess: false), it does not start or prove a sandboxed child.
test("without a session opt-in the target pipeline passes inProcess: false to the session starter", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    const seen: StartImageJobSessionOptions[] = [];
    const done = await runPublishTarget(target.id, deps(f, graph, {
      sessionOptions: undefined,
      startSession: async (options) => {
        seen.push(options);
        return fakeImageSession(options);
      },
    }));
    assert.equal(done.state, "published");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.inProcess, false, "production default must use the child path");
  } finally {
    f.close();
  }
});

test("in-process and session-replacement overrides are refused outside the test runner", async () => {
  const f = fixture();
  const graph = new FakeGraph();
  const target = createTarget(f);
  const previous = process.env["NODE_TEST_CONTEXT"];
  delete process.env["NODE_TEST_CONTEXT"];
  try {
    const variants: Partial<TargetPublishDeps>[] = [
      { sessionOptions: { inProcess: true } },
      { sessionOptions: undefined, startSession: async (options) => fakeImageSession(options) },
    ];
    for (const variant of variants) {
      await assert.rejects(
        () => runPublishTarget(target.id, deps(f, graph, variant)),
        (error: unknown) => error instanceof AppError && error.code === "validation" &&
          /test-only/.test(error.message),
      );
    }
    // Refused before any lease, state change or graph call.
    assert.equal(f.repo.getPublishTarget(target.id).state, "approved");
    assert.deepEqual(graph.calls, []);
  } finally {
    if (previous === undefined) delete process.env["NODE_TEST_CONTEXT"];
    else process.env["NODE_TEST_CONTEXT"] = previous;
    f.close();
  }
});

test("instagram feed target publishes once and records the media id", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "published");
    assert.equal(done.postId, "media_1");
    assert.equal(JSON.parse(done.stepsJson).precheck, "ok");
    assert.ok(done.publishedAt !== null);
    assert.equal(graph.posts("/media").length, 1);
    assert.equal(graph.posts("/media_publish").length, 1);
    assert.equal(done.leaseOwner, null, "the lease is released on success");
    // Idempotent no-op on a second run.
    const calls = graph.calls.length;
    assert.equal((await runPublishTarget(target.id, deps(f, graph))).state, "published");
    assert.equal(graph.calls.length, calls, "a published target makes no graph calls");
  } finally {
    f.close();
  }
});

test("a broken approval fails the target before any lease or graph call", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    // Alter the signed payload: verification must fail, nothing may be sent.
    f.repo.db.prepare("UPDATE approvals SET signature = 'AAAA' WHERE id = ?").run(f.approvalId);
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /approval verification failed/u);
    assert.equal(graph.calls.length, 0);
    assert.equal(done.leaseOwner, null);
  } finally {
    f.close();
  }
});

test("a target whose media is not the approved media is refused before the lease", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    // A target row that no longer matches its approval (tampered/corrupted
    // store state) must be refused before the lease and the network.
    f.repo.db.prepare("UPDATE publish_targets SET media_hashes_json = ? WHERE id = ?")
      .run(JSON.stringify(["other-hash"]), target.id);
    await assert.rejects(
      () => runPublishTarget(target.id, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(graph.calls.length, 0);
    assert.equal(f.repo.getPublishTarget(target.id).state, "approved");
  } finally {
    f.close();
  }
});

test("a foreign lease blocks the run without any graph call", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    assert.equal(f.repo.acquirePublishTargetLease(target.id, "other-worker", 60_000), true);
    await assert.rejects(
      () => runPublishTarget(target.id, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(graph.calls.length, 0);
    assert.equal(f.repo.getPublishTarget(target.id).leaseOwner, "other-worker");
  } finally {
    f.close();
  }
});

test("an ambiguous media_publish error becomes needs_reconcile and never retries", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    graph.failPublish = true;
    const target = createTarget(f);
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "needs_reconcile");
    assert.match(done.lastError ?? "", /outcome is unknown/u);
    await assert.rejects(
      () => runPublishTarget(target.id, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
  } finally {
    f.close();
  }
});

test("a recorded attempt flag without a media id is never republished blindly", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    // Simulate a crash after the publish POST was sent: the flag survived,
    // the media id did not.
    f.repo.db.prepare("UPDATE publish_targets SET steps_json = ? WHERE id = ?").run(
      JSON.stringify({ publishAttempts: { "cont_1": true } }), target.id,
    );
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "needs_reconcile");
    assert.equal(graph.posts("/media_publish").length, 0, "no second publish POST");
  } finally {
    f.close();
  }
});

test("a caption override that is not the approved caption fails closed", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { captionOverride: "Ein anderer Text." });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /caption override is not covered/u);
    assert.equal(graph.calls.length, 0);
  } finally {
    f.close();
  }
});

test("carousel and story targets publish each item once through the shared container phase", async () => {
  for (const format of ["carousel", "story"] as const) {
    const f = fixture({ format });
    try {
      const graph = new FakeGraph();
      const target = createTarget(f);
      const done = await runPublishTarget(target.id, deps(f, graph));
      assert.equal(done.state, "published", `${format} publishes`);
      const expected = format === "story" ? 2 : 1; // one publish per story page
      assert.equal(graph.posts("/media_publish").length, expected, `${format} publishes each item once`);
    } finally {
      f.close();
    }
  }
});

// ------------------------------------------------------------ Facebook Page

test("facebook page target posts the photo with the caption", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { platform: "facebook_page" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "published");
    assert.equal(done.postId, "page_post_1");
    const [photo] = graph.posts("/photos");
    assert.ok(photo !== undefined);
    assert.equal(photo.path, "/2001/photos");
    assert.equal(photo.form["caption"], "Ein schöner Abend.");
    assert.equal(photo.form["published"], "true");
  } finally {
    f.close();
  }
});

test("an ambiguous facebook photo error becomes needs_reconcile", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    graph.failPhoto = true;
    const target = createTarget(f, { platform: "facebook_page" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "needs_reconcile");
  } finally {
    f.close();
  }
});

test("facebook carousel is refused explicitly, without a post", async () => {
  const f = fixture({ format: "carousel" });
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { platform: "facebook_page" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /facebook_page supports feed posts/u);
    assert.equal(graph.posts("/photos").length, 0);
  } finally {
    f.close();
  }
});

test("a planned target is not runnable", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { state: "planned" });
    await assert.rejects(
      () => runPublishTarget(target.id, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(graph.calls.length, 0);
  } finally {
    f.close();
  }
});

test("warnings are persisted on the target instead of being dropped", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    graph.failDetails = true;
    const target = createTarget(f, { platform: "facebook_page" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "published");
    const steps = JSON.parse(done.stepsJson) as { warnings?: string[] };
    assert.ok(
      steps.warnings?.some((warning) => warning.includes("media details unavailable")),
      `warnings persisted: ${JSON.stringify(steps.warnings)}`,
    );
  } finally {
    f.close();
  }
});

test("an unavailable quota read only warns and never blocks publishing", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    graph.failQuota = true;
    const target = createTarget(f);
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "published");
    const steps = JSON.parse(done.stepsJson) as { warnings?: string[] };
    assert.ok(
      steps.warnings?.some((warning) => warning.includes("quota unavailable")),
      `quota warning persisted: ${JSON.stringify(steps.warnings)}`,
    );
  } finally {
    f.close();
  }
});

test("a story retry after a partial publish resumes and never reposts a live page", async () => {
  const f = fixture({ format: "story" });
  try {
    const graph = new FakeGraph();
    graph.failContainerAt = 2; // page 0 is published, page 1's container fails
    const target = createTarget(f);
    const first = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(first.state, "failed");
    assert.equal(JSON.parse(first.stepsJson).publishedMediaIds.length, 1, "one live page is recorded");
    // Human retry: the published evidence must keep the guards.
    f.repo.setPublishTargetState(target.id, "approved");
    const second = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(second.state, "published");
    assert.equal(graph.posts("/media_publish").length, 2, "one publish per story page, no repost");
  } finally {
    f.close();
  }
});

test("a non-numeric destination id is refused before any graph call", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { externalId: "http://evil.example" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /numeric Meta id/u);
    assert.equal(graph.calls.length, 0, "no path is built from the id");
  } finally {
    f.close();
  }
});

test("a failure before the container phase records the precheck marker", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { captionOverride: "not the approved caption" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "failed");
    assert.equal(JSON.parse(done.stepsJson).precheck, "failed");
  } finally {
    f.close();
  }
});

test("a target may not run before the approved schedule", async () => {
  const f = fixture({ scheduleLocal: "2026-01-10T12:00" });
  try {
    const graph = new FakeGraph();
    const early = createTarget(f, { dueAt: "2026-01-09T00:00:00.000Z" });
    await assert.rejects(
      () => runPublishTarget(early.id, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(graph.calls.length, 0, "the binding check happens before any graph call");
    // A NULL due time defers to the schedule; the scheduler never lists it early.
    const target = createTarget(f, { externalId: "1002" });
    const done = await runPublishTarget(target.id, deps(f, graph));
    assert.equal(done.state, "published");
  } finally {
    f.close();
  }
});

test("an unsupported facebook format fails before the image session", async () => {
  const f = fixture({ format: "carousel" });
  try {
    const graph = new FakeGraph();
    const target = createTarget(f, { platform: "facebook_page" });
    const refusing = {
      open: () => {
        throw new Error("the tunnel must not start");
      },
    } as unknown as TunnelProvider;
    const done = await runPublishTarget(target.id, deps(f, graph, { tunnelProvider: refusing }));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /facebook_page supports feed/u);
  } finally {
    f.close();
  }
});

test("source revalidation parks the target failed before any graph call", async () => {
  const f = fixture();
  try {
    const graph = new FakeGraph();
    const target = createTarget(f);
    let seen = "";
    const done = await runPublishTarget(target.id, deps(f, graph, {
      revalidateDraft: (draftId) => {
        seen = draftId;
        return { ok: false, message: "volume_mismatch for as_x (unknown)" };
      },
    }));
    assert.equal(done.state, "failed");
    assert.match(done.lastError ?? "", /source_revalidation_blocked: volume_mismatch/u);
    assert.equal(seen, target.draftId);
    assert.equal(graph.calls.length, 0);
  } finally {
    f.close();
  }
});
