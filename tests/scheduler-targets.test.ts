import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approval/approve.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { runDueJobs, type SchedulerDeps } from "../src/scheduler/run-due.ts";
import { nextDueTarget } from "../src/scheduler/due-times.ts";
import type { RevalidationVerdict } from "../src/scheduler/source-check.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import type { GraphClient } from "../src/archive/meta-graph.ts";
import { SimulatedTunnelProvider } from "../src/transport/tunnel.ts";
import { grantRights } from "./harness/fixtures.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-sched-targets-"));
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

interface SeedFixture extends Fixture {
  draftId: string;
  jobId: string;
  approvalId: string;
}

/** Seed a real signed approval + job (the job is the legacy delivery path). */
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
    accountId: "acc", now: () => FIXED_NOW,
  });
  return { ...f, draftId: draft.id, jobId: created.jobId, approvalId: created.approvalId };
}

function schedulerDeps(f: Fixture, now: Date, overrides: Partial<SchedulerDeps> = {}): SchedulerDeps {
  return { repo: f.repo, config: f.config, now: () => now, ...overrides };
}

function seedTarget(s: SeedFixture, externalId: string, dueAt: string | null) {
  const approval = s.repo.getApproval(s.approvalId);
  return s.repo.createPublishTarget({
    draftId: s.draftId, platform: "instagram", accountId: "acc",
    targetExternalId: externalId, approvedRevision: 1, approvalId: s.approvalId,
    state: "approved", mediaHashes: approval.mediaHashes, dueAt,
  });
}

test("nextDueTarget reports the earliest due target, not the oldest created", () => {
  const f = fixture();
  try {
    const s = seed(f);
    const later = seedTarget(s, "ig-later", "2026-01-11T10:00:00.000Z");
    const sooner = seedTarget(s, "ig-sooner", null);
    const next = nextDueTarget(f.repo, FIXED_NOW);
    assert.equal(next?.targetId, sooner.id);
    assert.equal(next?.inMs, 0, "a NULL due time is due immediately");
    assert.notEqual(next?.targetId, later.id);
  } finally {
    f.close();
  }
});

test("a cancelled target is not a delivery authority for its draft", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const target = seedTarget(s, "ig-1", null);
    f.repo.setPublishTargetState(target.id, "cancelled");
    let jobRuns = 0;
    await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      graph: {} as GraphClient,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      runJob: async (jobId) => {
        jobRuns += 1;
        return f.repo.getJob(jobId);
      },
    }));
    assert.equal(jobRuns, 1, "the job may deliver when the only target was cancelled");
  } finally {
    f.close();
  }
});

test("a due target runs through the seam and a late one is parked as missed", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const onTime = seedTarget(s, "ig-ontime", "2026-01-10T09:59:00.000Z");
    const late = seedTarget(s, "ig-late", "2026-01-10T05:00:00.000Z");
    const ran: string[] = [];
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (targetId) => {
        ran.push(targetId);
        return f.repo.setPublishTargetState(targetId, "published", {
          publishedAt: "2026-01-10T10:00:00.000Z", postId: "media_x",
        });
      },
    }));
    assert.deepEqual(ran, [onTime.id], "only the on-time target runs");
    assert.deepEqual(result.targets.ran.map((entry) => entry.outcome), ["published"]);
    assert.equal(f.repo.getPublishTarget(late.id).state, "missed", "a late target is never a silent catch-up");
    assert.deepEqual(result.targets.missed.map((entry) => entry.action), ["needs_human"]);
  } finally {
    f.close();
  }
});

test("a target source is revalidated once: transient skips, a policy block parks", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const target = seedTarget(s, "ig-1", null);
    let ran = 0;
    const pass = (verdict: RevalidationVerdict) => runDueJobs(schedulerDeps(f, FIXED_NOW, {
      revalidateDraft: () => verdict,
      runTarget: async (targetId, _owner, options) => {
        ran += 1;
        assert.deepEqual(options, { revalidated: true });
        return f.repo.setPublishTargetState(targetId, "published", {
          publishedAt: "2026-01-10T10:00:00.000Z", postId: "media_x",
        });
      },
    }));

    // A transiently unavailable source never parks the target.
    const transient = await pass({ ok: false, transient: true, message: "volume_unavailable for asset as_x (unknown)" });
    assert.equal(ran, 0);
    assert.ok(transient.targets.skipped.some((entry) => entry.targetId === target.id && entry.reason.startsWith("source unavailable")));
    assert.equal(f.repo.getPublishTarget(target.id).state, "approved");

    // A successful revalidation runs the seam and marks the source as done,
    // so the pipeline does not read every file a second time.
    const healed = await pass({ ok: true });
    assert.equal(ran, 1);
    assert.deepEqual(healed.targets.ran.map((entry) => entry.outcome), ["published"]);

    // A real policy block is terminal, like the target pipeline.
    const second = seedTarget(s, "ig-2", null);
    const blocked = await pass({ ok: false, message: "blocked: filename_forbidden for asset as_x (red)" });
    assert.equal(ran, 1);
    assert.ok(blocked.targets.skipped.some((entry) => entry.targetId === second.id && entry.reason === "source revalidation blocked"));
    assert.equal(f.repo.getPublishTarget(second.id).state, "failed");
  } finally {
    f.close();
  }
});

test("without credentials a due target is skipped and never touched", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const target = seedTarget(s, "ig-1", null);
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW));
    assert.equal(result.targets.ran.length, 0);
    assert.ok(result.targets.skipped.some((entry) => entry.targetId === target.id));
    assert.equal(f.repo.getPublishTarget(target.id).state, "approved");
  } finally {
    f.close();
  }
});

test("an uncertain target past its due time is reported for attention, never run", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const target = seedTarget(s, "ig-1", "2026-01-10T09:00:00.000Z");
    f.repo.setPublishTargetState(target.id, "needs_reconcile", { lastError: "unknown outcome" });
    let calls = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (targetId) => {
        calls += 1;
        return f.repo.getPublishTarget(targetId);
      },
    }));
    assert.equal(calls, 0);
    assert.ok(result.targets.skipped.some(
      (entry) => entry.targetId === target.id && entry.reason.includes("needs_reconcile"),
    ));
  } finally {
    f.close();
  }
});

test("a draft with a target never delivers through its job", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const approval = f.repo.getApproval(s.approvalId);
    f.repo.createPublishTarget({
      draftId: s.draftId, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, approvalId: s.approvalId, state: "approved", mediaHashes: approval.mediaHashes,
    });
    let jobRuns = 0;
    const targetRuns: string[] = [];
    await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runJob: async () => {
        jobRuns += 1;
        return f.repo.getJob(s.jobId);
      },
      runTarget: async (targetId) => {
        targetRuns.push(targetId);
        return f.repo.setPublishTargetState(targetId, "published", {
          publishedAt: "2026-01-10T10:00:00.000Z", postId: "media_x",
        });
      },
    }));
    assert.equal(jobRuns, 0, "the job must not deliver while a target exists");
    assert.equal(f.repo.getJob(s.jobId).state, "stopped", "the pending job is parked");
    assert.equal(targetRuns.length, 1, "the target is the delivery authority");
  } finally {
    f.close();
  }
});

test("an in-flight job blocks its draft's targets", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    f.repo.acquireJobLease(s.jobId, "worker", 60_000);
    f.repo.updateJob(s.jobId, { state: "publishing" });
    const target = seedTarget(s, "ig-1", null);
    let targetRuns = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (targetId) => {
        targetRuns += 1;
        return f.repo.getPublishTarget(targetId);
      },
    }));
    assert.equal(targetRuns, 0);
    assert.ok(result.targets.skipped.some(
      (entry) => entry.targetId === target.id && entry.reason.includes("in flight"),
    ));
  } finally {
    f.close();
  }
});

test("a historical job of an older revision never blocks the current target", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    // Revision 1 delivered through its job; the draft moved on to revision 2.
    f.repo.db.prepare("UPDATE publish_jobs SET state = 'published', approved_revision = 1 WHERE id = ?").run(s.jobId);
    f.repo.db.prepare("UPDATE drafts SET approved_revision = 2 WHERE id = ?").run(s.draftId);
    const approval = f.repo.getApproval(s.approvalId);
    f.repo.createPublishTarget({
      draftId: s.draftId, platform: "instagram", accountId: "acc", targetExternalId: "1001",
      approvedRevision: 2, approvalId: null, state: "approved", mediaHashes: approval.mediaHashes,
    });
    let targetRuns = 0;
    const result = await runDueJobs({
      repo: f.repo, config: f.config, now: () => FIXED_NOW,
      runTarget: async (targetId) => {
        targetRuns += 1;
        return f.repo.setPublishTargetState(targetId, "published", {
          publishedAt: "2026-01-10T10:00:00.000Z", postId: "media_x",
        });
      },
    });
    assert.equal(targetRuns, 1, "the old revision's job is history, not a blocker");
    assert.equal(result.targets.ran.length, 1);
  } finally {
    f.close();
  }
});

test("a publishing job blocks its target even after its lease expired", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    f.repo.acquireJobLease(s.jobId, "worker", -1000); // already expired
    f.repo.updateJob(s.jobId, { state: "publishing" });
    seedTarget(s, "1001", null);
    let targetRuns = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (targetId) => {
        targetRuns += 1;
        return f.repo.getPublishTarget(targetId);
      },
    }));
    assert.equal(targetRuns, 0, "a crashed publisher may already have posted");
    assert.ok(result.targets.skipped.some((entry) => entry.reason.includes("in flight")));
  } finally {
    f.close();
  }
});

test("a failed job with live media evidence blocks its target", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    f.repo.updateJob(s.jobId, {
      state: "failed",
      stepsJson: JSON.stringify({ publishedMediaIds: ["media_live"] }),
    });
    seedTarget(s, "1001", null);
    let targetRuns = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (targetId) => {
        targetRuns += 1;
        return f.repo.getPublishTarget(targetId);
      },
    }));
    assert.equal(targetRuns, 0, "the target's guards cannot see the job's live post");
    assert.ok(result.targets.skipped.some((entry) => entry.reason.includes("evidence")));
  } finally {
    f.close();
  }
});

test("a planned target does not stop the draft's job", async () => {
  const f = fixture();
  try {
    const s = seed(f);
    const approval = f.repo.getApproval(s.approvalId);
    f.repo.createPublishTarget({
      draftId: s.draftId, platform: "instagram", accountId: "acc", targetExternalId: "1001",
      approvedRevision: 1, approvalId: null, state: "planned", mediaHashes: approval.mediaHashes,
    });
    let jobRuns = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      graph: {} as GraphClient,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      runJob: async (jobId) => {
        jobRuns += 1;
        return f.repo.getJob(jobId);
      },
    }));
    assert.equal(jobRuns, 1, "a planned target has no delivery path yet");
    assert.deepEqual(result.ran.map((entry) => entry.jobId), [s.jobId]);
  } finally {
    f.close();
  }
});

test("a target without a due time is late once the approval schedule passed", async () => {
  const f = fixture();
  const s = seed(f);
  try {
    f.repo.db
      .prepare("UPDATE approvals SET schedule_utc = ? WHERE id = ?")
      .run("2026-01-10T07:00:00.000Z", s.approvalId);
    const target = seedTarget(s, "1001", null);
    let runs = 0;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      runTarget: async (id) => {
        runs += 1;
        return f.repo.getPublishTarget(id);
      },
    }));
    assert.equal(runs, 0, "a silent catch-up publish is never allowed");
    assert.equal(result.targets.missed.length, 1);
    assert.equal(f.repo.getPublishTarget(target.id).state, "missed");
  } finally {
    f.close();
  }
});
