import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import { runDueJobs, type SchedulerDeps } from "../src/scheduler/run-due.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { SimulatedTunnelProvider } from "../src/transport/tunnel.ts";
import { grantRights } from "./harness/fixtures.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

/** Minimal Meta stand-in: these tests must prove that no call happens. */
class FakeGraph implements GraphClient {
  readonly calls: { method: "get" | "post"; path: string }[] = [];

  async get(path: string, _params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls.push({ method: "get", path });
    return { data: [{}] };
  }

  async getNode(path: string): Promise<Record<string, unknown>> {
    throw new Error(`unexpected node read: ${path}`);
  }

  async post(path: string): Promise<Record<string, unknown>> {
    this.calls.push({ method: "post", path });
    return {};
  }
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-sched-policy-"));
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

const FIXED_NOW = new Date("2026-01-10T10:00:00Z");
/** 12:00 Europe/Vienna = 11:00Z in winter. */
const SCHEDULE_LOCAL = "2026-01-10T12:00";

interface SeedFixture extends Fixture {
  draftId: string;
  jobId: string;
}

/** Seed a real signed approval + job, then return its ids. */
function seed(f: Fixture): SeedFixture {
  f.repo.db
    .prepare(
      "INSERT OR IGNORE INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')",
    )
    .run();
  const draft = f.repo.createDraft({
    format: "feed", sourceKind: "article", caption: "Ein schöner Abend.", accountId: "acc",
  });
  const assetId = f.repo.registerAsset({
    classification: "green", classificationVersion: currentEligibilityVersion(f.repo), contentHash: "hash-0",
  });
  f.repo.addDraftImage(draft.id, assetId, { altText: "Alt 1" });
  mkdirSync(join(f.config.mediaDir, assetId), { recursive: true });
  writeFileSync(join(f.config.mediaDir, assetId, "derivative.jpg"), jpegFixture({ width: 1080, height: 1350 }));
  grantRights(f.repo, [assetId]);
  const created = createApproval(f.repo, f.config, draft.id, {
    accountId: "acc", scheduleLocal: SCHEDULE_LOCAL, now: () => FIXED_NOW,
  });
  return { ...f, draftId: draft.id, jobId: created.jobId };
}

function schedulerDeps(f: Fixture, now: Date, overrides: Partial<SchedulerDeps> = {}): SchedulerDeps {
  return { repo: f.repo, config: f.config, now: () => now, ...overrides };
}

/** Rewrite the draft's asset decisions with an older matcher version. */
function makeStale(f: Fixture, draftId: string): void {
  for (const image of f.repo.listDraftImages(draftId)) {
    f.repo.registerAsset({
      id: image.assetId, classification: "green", classificationVersion: "2:deadbeefdeadbeef@hold", contentHash: "hash-0",
    });
  }
}

/** What `ingest revalidate` records: the same decision under the current policy. */
function heal(f: Fixture, draftId: string): void {
  const current = currentEligibilityVersion(f.repo);
  for (const image of f.repo.listDraftImages(draftId)) {
    f.repo.registerAsset({
      id: image.assetId, classification: "green", classificationVersion: current, contentHash: "hash-0",
    });
  }
}

test("a stale decision is revalidated once and then publishes", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    makeStale(f, s.draftId);
    let calls = 0;
    const graph = new FakeGraph();
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      revalidateDraft: () => {
        calls += 1;
        heal(f, s.draftId);
        return { ok: true };
      },
      runJob: async () => {
        f.repo.updateJob(s.jobId, { state: "published" });
        return f.repo.getJob(s.jobId);
      },
    }));
    assert.equal(calls, 1, "revalidated exactly once (no duplicate pipeline read)");
    assert.deepEqual(result.ran.map((entry) => entry.outcome), ["published"]);
    assert.deepEqual(result.skipped, []);
  } finally {
    f.close();
  }
});

test("a transiently unavailable source skips the job and it is retried later", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    makeStale(f, s.draftId);
    const graph = new FakeGraph();
    const first = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      revalidateDraft: () => ({ ok: false, transient: true, message: "volume_unavailable for asset as_x (unknown)" }),
    }));
    assert.deepEqual(graph.calls, []);
    assert.ok(first.skipped.some((entry) => entry.reason.startsWith("source unavailable")));
    assert.equal(f.repo.getJob(s.jobId).state, "scheduled", "an ejected disk never fails the job permanently");

    // The disk is back: the same job is picked up and published.
    const second = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:06:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      revalidateDraft: () => {
        heal(f, s.draftId);
        return { ok: true };
      },
      runJob: async () => {
        f.repo.updateJob(s.jobId, { state: "published" });
        return f.repo.getJob(s.jobId);
      },
    }));
    assert.deepEqual(second.ran.map((entry) => entry.outcome), ["published"]);
  } finally {
    f.close();
  }
});

test("a throwing revalidation hook is a transient skip, not a failed job", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    makeStale(f, s.draftId);
    const graph = new FakeGraph();
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      revalidateDraft: () => { throw new Error("volume unreadable"); },
    }));
    assert.deepEqual(graph.calls, []);
    assert.ok(result.skipped.some((entry) => entry.reason.includes("source revalidation unreadable")));
    assert.equal(f.repo.getJob(s.jobId).state, "scheduled");
  } finally {
    f.close();
  }
});
