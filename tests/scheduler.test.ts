import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createApproval } from "../src/approval/approve.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { scheduleWarnings } from "../src/core/time.ts";
import { runPublishJob, type PublishDeps } from "../src/publish/pipeline.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import { acquireSchedulerLock, runDueJobs, schedulerLockPath, type SchedulerDeps } from "../src/scheduler/run-due.ts";
import { nextDue } from "../src/scheduler/due-times.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { SimulatedTunnelProvider } from "../src/transport/tunnel.ts";
import { grantRights } from "./harness/fixtures.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const runFile = promisify(execFile);

/**
 * Integration tests below that omit `runJob` (the due-job publish and the
 * stale-lock pass) run the real pipeline and therefore spawn the real image
 * child. They assert publishing state, never OS sandboxing: the child sandbox
 * is best effort (docs/security-model.md) - on Linux without bwrap the child
 * runs unsandboxed and only warns on stderr - while the macOS boundary is
 * proven by the canaries in tests/transport.test.ts, not here. Both capture
 * stderr and report the sandbox warning as a diagnostic, on pass or fail.
 */

/** Capture stderr so the image-child sandbox status is observable, not hidden in a green run. */
function captureStderr(): { warnings: () => string[]; restore: () => void } {
  const original = process.stderr.write;
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  return {
    warnings: () => chunks.join("").split("\n").filter((line) => line.startsWith("image-child sandbox:")),
    restore: () => { process.stderr.write = original; },
  };
}

function writeOwner(lockDir: string, startedAt: string, token = "foreign-token"): void {
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
    pid: process.pid, token, startedAt,
  }));
}

async function workerExit(worker: string, dataDir: string, log: string): Promise<number> {
  try {
    // Hold the lock long enough that a concurrently spawned contender always
    // arrives inside the window (child startup alone can take >100 ms).
    await runFile(process.execPath, [worker, dataDir, log], {
      env: { ...process.env, IGPLAN_LOCK_HOLD_MS: "1500" },
    });
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? 1;
  }
}

interface Call {
  method: "get" | "post";
  path: string;
  params: Record<string, string>;
  form: Record<string, string>;
}

/** Scripted Meta stand-in: one feed container and one publish id. */
class FakeGraph implements GraphClient {
  readonly calls: Call[] = [];
  details: Record<string, Record<string, unknown>> = {};

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls.push({ method: "get", path, params, form: {} });
    const fields = params["fields"] ?? "";
    if (fields.includes("status_code")) return { data: [{ status_code: "FINISHED" }] };
    if (path.includes("content_publishing_limit")) {
      return { data: [{ quota_total: 100, quota_usage: 3 }] };
    }
    return { data: [this.details[path] ?? {}] };
  }

  async getNode(path: string): Promise<Record<string, unknown>> {
    throw new Error(`unexpected node read: ${path}`);
  }

  async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls.push({ method: "post", path, params: {}, form });
    if (path.endsWith("/media_publish")) return { id: "media_1" };
    if (path.endsWith("/media")) return { id: "cont_1" };
    throw new Error(`unexpected post path ${path}`);
  }

  mediaPosts(): Call[] {
    return this.calls.filter((call) => call.method === "post");
  }
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-sched-"));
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
const SCHEDULED_UTC = "2026-01-10T11:00:00.000Z";

interface SeedFixture extends Fixture {
  draftId: string;
  jobId: string;
  approvalId: string;
}

/** Seed a real signed approval + job so every job passes verifyApproval. */
function seed(f: Fixture, options: { scheduleLocal?: string | null; now?: Date } = {}): SeedFixture {
  const now = options.now ?? FIXED_NOW;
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
    accountId: "acc",
    ...(options.scheduleLocal === undefined ? {} : { scheduleLocal: options.scheduleLocal }),
    now: () => now,
  });
  return { ...f, draftId: draft.id, jobId: created.jobId, approvalId: created.approvalId };
}

function schedulerDeps(f: Fixture, now: Date, overrides: Partial<SchedulerDeps> = {}): SchedulerDeps {
  return { repo: f.repo, config: f.config, now: () => now, ...overrides };
}

function publishDeps(f: Fixture, graph: GraphClient, now: Date): PublishDeps {
  return {
    repo: f.repo,
    config: f.config,
    graph,
    tunnelProvider: new SimulatedTunnelProvider(),
    sessionOptions: { inProcess: true },
    igUserId: "ig-1",
    accountId: "acc",
    now: () => now,
    sleep: async () => {},
    pollIntervalMs: 1,
    maxPollMs: 60_000,
    leaseOwner: "scheduler-test",
  };
}

// ------------------------------------------------------------------ due filter

test("future scheduled job is not run and causes no graph calls", async () => {
  const f = fixture();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const graph = new FakeGraph();
    let ran = false;
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW, {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      runJob: async () => {
        ran = true;
        return f.repo.getJob(s.jobId);
      },
    }));
    assert.equal(ran, false);
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(graph.calls, []);
    assert.equal(f.repo.getJob(s.jobId).state, "scheduled");
  } finally {
    f.close();
  }
});

test("due job within tolerance publishes through the real child process", async (t) => {
  const f = fixture();
  const stderr = captureStderr();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const graph = new FakeGraph();
    graph.details["/media_1"] = { permalink: "perm-1", timestamp: "2026-01-10T11:20:00Z" };
    let revalidations = 0;
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      accountId: "acc",
      // A fresh approval needs no scheduler-side revalidation; the pipeline
      // still does exactly one source check before publishing.
      revalidateDraft: () => { revalidations += 1; return { ok: true }; },
    }));
    assert.equal(revalidations, 1, "the source is read once, not twice");
    assert.deepEqual(result.ran.map((entry) => [entry.jobId, entry.outcome]), [[s.jobId, "published"]]);
    assert.deepEqual(result.missed, []);
    const job = f.repo.getJob(s.jobId);
    assert.equal(job.state, "published");
    assert.equal(job.mediaId, "media_1");
    assert.equal(job.permalink, "perm-1");
    assert.equal(job.leaseOwner, null);
    assert.ok(graph.mediaPosts().some((call) => call.path.endsWith("/media_publish")));
  } finally {
    stderr.restore();
    // Not an isolation proof: report the child's sandbox mode even on failure
    // instead of letting a platform-dependent unsandboxed run look sandboxed.
    for (const warning of stderr.warnings()) t.diagnostic(warning);
    f.close();
  }
});

test("job late beyond tolerance is parked as missed and cannot be published", async () => {
  const f = fixture();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const lateNow = new Date("2026-01-10T13:05:00Z"); // 2h05 after 11:00Z
    const graph = new FakeGraph();
    const result = await runDueJobs(schedulerDeps(f, lateNow, {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
    }));
    assert.deepEqual(graph.calls, []);
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.missed.map((entry) => entry.jobId), [s.jobId]);
    assert.equal(result.missed[0]?.action, "needs_human");
    assert.equal(result.missed[0]?.scheduledUtc, SCHEDULED_UTC);
    assert.equal(result.missed[0]?.latenessMs, 2 * 60 * 60 * 1000 + 5 * 60 * 1000);
    const job = f.repo.getJob(s.jobId);
    assert.equal(job.state, "missed");
    assert.equal(
      job.error,
      `missed run: scheduled ${SCHEDULED_UTC}, late by 125 min; needs fresh human decision; approval detached; a new human approval is required`,
    );
    assert.equal(job.approvalId, null);
    assert.equal(job.leaseOwner, null);
    assert.equal(job.leaseUntil, null);
    // Even a state edit back to `approved` cannot revive the old approval.
    f.repo.updateJob(s.jobId, { state: "approved" });
    await assert.rejects(
      () => runPublishJob(s.jobId, publishDeps(f, graph, lateNow)),
      (error: unknown) => error instanceof AppError && error.code === "conflict" && /no readable approval/.test(error.message),
    );
    assert.deepEqual(graph.calls, []);
  } finally {
    f.close();
  }
});

// -------------------------------------------------------------- single trigger

test("fresh scheduler.lock blocks an overlapping pass; a stale lock self-heals", async () => {
  const f = fixture();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const lock = schedulerLockPath(f.config);
    writeOwner(lock, FIXED_NOW.toISOString());
    const graph = new FakeGraph();
    await assert.rejects(
      () => runDueJobs(schedulerDeps(f, FIXED_NOW, {
        graph,
        igUserId: "ig-1",
        tunnelProvider: new SimulatedTunnelProvider(),
        runJob: async () => f.repo.getJob(s.jobId),
      })),
      (error: unknown) => error instanceof AppError && error.code === "conflict" && /already running/.test(error.message),
    );
    assert.deepEqual(graph.calls, []);
    assert.equal(f.repo.getJob(s.jobId).state, "scheduled");
    assert.equal(existsSync(lock), true); // a fresh foreign lock is never stolen

    // Older than 2× leaseMs (10 minutes): rename aside, retry, release.
    writeOwner(lock, "2026-01-10T08:00:00.000Z");
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph: new FakeGraph(),
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      runJob: async () => {
        f.repo.updateJob(s.jobId, { state: "published" });
        return f.repo.getJob(s.jobId);
      },
    }));
    assert.deepEqual(result.ran.map((entry) => entry.outcome), ["published"]);
    assert.equal(existsSync(lock), false);
  } finally {
    f.close();
  }
});

test("legacy lock file: fresh blocks, stale is replaced by the directory lock", async (t) => {
  const f = fixture();
  const stderr = captureStderr();
  try {
    seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const lock = schedulerLockPath(f.config);
    const deps = (now: Date): SchedulerDeps => schedulerDeps(f, now, {
      graph: new FakeGraph(),
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
    });
    writeFileSync(lock, `${process.pid} ${FIXED_NOW.toISOString()}\n`); // legacy file, fresh mtime
    await assert.rejects(
      () => runDueJobs(deps(new Date("2026-01-10T11:05:00Z"))),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(existsSync(lock), true);
    const old = Date.parse("2026-01-10T07:00:00Z") / 1000;
    utimesSync(lock, old, old);
    await runDueJobs(deps(new Date("2026-01-10T11:05:00Z")));
    assert.equal(existsSync(lock), false); // stale file renamed away, new dir released
  } finally {
    stderr.restore();
    // Same real child as the due-job test: surface the sandbox mode on pass or fail.
    for (const warning of stderr.warnings()) t.diagnostic(warning);
    f.close();
  }
});

test("two concurrent child processes cannot interleave the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-lock-race-"));
  const log = join(dir, "lock.log");
  const worker = join(import.meta.dirname, "helpers", "scheduler-lock-worker.ts");
  try {
    const exits = await Promise.all([workerExit(worker, dir, log), workerExit(worker, dir, log)]);
    const lines = readFileSync(log, "utf8").trim().split("\n").filter((line) => line !== "");
    assert.equal(lines.length, 2, `lock log interleaved: ${JSON.stringify(lines)}`);
    assert.match(lines[0] ?? "", /^start \d+$/u);
    assert.match(lines[1] ?? "", /^end \d+$/u);
    assert.equal((lines[1] ?? "").slice("end ".length), (lines[0] ?? "").slice("start ".length));
    assert.deepEqual(exits.sort(), [0, 5]); // one owner, one conflict (exit 5)
    assert.equal(existsSync(schedulerLockPath({ dataDir: dir } as AppConfig)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kill switch stops the loop before any run", async () => {
  const f = fixture();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const graph = new FakeGraph();
    let ran = false;
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      killSwitch: () => true,
      runJob: async () => {
        ran = true;
        return f.repo.getJob(s.jobId);
      },
    }));
    assert.equal(ran, false);
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.skipped.map((entry) => entry.reason), ["killed"]);
    assert.deepEqual(graph.calls, []);
  } finally {
    f.close();
  }
});

// -------------------------------------------------------------- approval + DST

test("altered draft fails verification before a lease or network call", async () => {
  const f = fixture();
  try {
    const s = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const draft = f.repo.getDraft(s.draftId);
    f.repo.updateDraft(s.draftId, draft.revision, { caption: "Geändert" });
    const graph = new FakeGraph();
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
    }));
    assert.deepEqual(result.ran, []);
    assert.deepEqual(graph.calls, []);
    assert.ok(result.skipped.some((entry) => entry.reason === "approval verification failed"));
    const job = f.repo.getJob(s.jobId);
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /approval verification failed/);
    assert.equal(job.leaseOwner, null);
  } finally {
    f.close();
  }
});

test("DST fold and gap warnings are reported for all scheduled jobs", async () => {
  const f = fixture();
  try {
    const fold = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const gap = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    f.repo.db.prepare("UPDATE drafts SET schedule_local = ? WHERE id = ?").run("2026-10-25T02:30", fold.draftId);
    f.repo.db.prepare("UPDATE drafts SET schedule_local = ? WHERE id = ?").run("2026-03-29T02:30", gap.draftId);
    const result = await runDueJobs(schedulerDeps(f, FIXED_NOW));
    assert.ok(result.scheduleWarnings.some((entry) => entry.jobId === fold.jobId && /DST fold/.test(entry.warning)));
    assert.ok(result.scheduleWarnings.some((entry) => entry.jobId === gap.jobId && /DST gap/.test(entry.warning)));
    assert.deepEqual(result.ran, []);
  } finally {
    f.close();
  }
});

test("scheduleWarnings helper distinguishes fold, gap and normal times", () => {
  const fold = scheduleWarnings("2026-10-25T02:30");
  assert.match(fold ?? "", /^ambiguous local time \(DST fold\): both .+\/.+ possible$/u);
  assert.equal(scheduleWarnings("2026-03-29T02:30"), "local time does not exist (DST gap)");
  assert.equal(scheduleWarnings(SCHEDULE_LOCAL), null);
});

// --------------------------------------------------------- restart / no creds

test("crashed publishing and failed jobs are skipped, never auto-retried", async () => {
  const f = fixture();
  try {
    const crashed = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const failed = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    f.repo.db.prepare("UPDATE publish_jobs SET state = 'publishing', lease_until = ? WHERE id = ?")
      .run("2026-01-10T10:01:00.000Z", crashed.jobId); // expired lease
    f.repo.db.prepare("UPDATE publish_jobs SET state = 'failed' WHERE id = ?").run(failed.jobId);
    const graph = new FakeGraph();
    let runs = 0;
    const result = await runDueJobs(schedulerDeps(f, new Date("2026-01-10T11:05:00Z"), {
      graph,
      igUserId: "ig-1",
      tunnelProvider: new SimulatedTunnelProvider(),
      runJob: async () => {
        runs += 1;
        return f.repo.getJob(crashed.jobId);
      },
    }));
    assert.equal(runs, 0);
    assert.deepEqual(graph.calls, []);
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.skipped.map((entry) => entry.reason).sort(), [
      "not in due states (failed)",
      "not in due states (publishing)",
    ]);
  } finally {
    f.close();
  }
});

test("no Meta credentials skips a due job but still marks a late job missed", async () => {
  const f = fixture();
  try {
    const due = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    const late = seed(f, { scheduleLocal: SCHEDULE_LOCAL });
    f.repo.db.prepare("UPDATE publish_jobs SET scheduled_utc = ? WHERE id = ?")
      .run("2026-01-10T08:00:00.000Z", late.jobId);
    const now = new Date("2026-01-10T11:05:00Z");
    const result = await runDueJobs(schedulerDeps(f, now));
    assert.equal(f.repo.getJob(due.jobId).state, "scheduled");
    assert.ok(result.skipped.some((entry) =>
      entry.jobId === due.jobId && entry.reason === "no Meta credentials (issue #9)"));
    assert.equal(f.repo.getJob(late.jobId).state, "missed");
    assert.ok(result.missed.some((entry) => entry.jobId === late.jobId && entry.action === "needs_human"));
  } finally {
    f.close();
  }
});

// ------------------------------------------------------------------- next due

test("nextDue returns the earliest scheduled job", () => {
  const f = fixture();
  try {
    seed(f, { scheduleLocal: "2026-01-10T18:00" }); // 17:00Z
    const earlier = seed(f, { scheduleLocal: SCHEDULE_LOCAL }); // 11:00Z
    const due = nextDue(f.repo, FIXED_NOW);
    assert.equal(due?.jobId, earlier.jobId);
    assert.equal(due?.scheduledUtc, SCHEDULED_UTC);
    assert.equal(due?.inMs, 60 * 60 * 1000);
  } finally {
    f.close();
  }
});

test("nextDue returns null when no job is planned", () => {
  const f = fixture();
  try {
    assert.equal(nextDue(f.repo, FIXED_NOW), null);
  } finally {
    f.close();
  }
});

test("the lock heartbeat keeps a long pass from being declared stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-lock-touch-"));
  try {
    let clock = new Date("2026-01-10T10:00:00Z");
    const now = (): Date => new Date(clock);
    const lock = acquireSchedulerLock(dir, { now, staleMs: 1000 });
    clock = new Date("2026-01-10T10:00:05Z"); // 5 s later: stale without a heartbeat
    lock.touch();
    assert.throws(
      () => acquireSchedulerLock(dir, { now, staleMs: 1000 }),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
