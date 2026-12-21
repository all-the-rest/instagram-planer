import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { approvalPayload, createApproval, verifyApproval } from "../src/approval/approve.ts";
import { FileKeyStore } from "../src/approval/keystore.ts";
import { loadApprovalSigner } from "../src/approval/signer-factory.ts";
import { signerMatches, verifyWithPublicKey } from "../src/approval/signer.ts";
import { archiveSignerPublicKey, archivedPublicPath } from "../src/approval/signer-archive.ts";
import { operatorOverview, stopAll } from "../src/approval/stop-all.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { startAppServer } from "../src/app/server.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { sanitizeJpeg } from "../src/ingest/jpeg.ts";
import { reconcilePublishJob, runPublishJob, type PublishDeps } from "../src/publish/pipeline.ts";
import {
  CLASSIFICATION_CONFIG_KEY,
  currentEligibilityVersion, DEFAULT_CLASSIFICATION, saveClassification, saveHoldUnlabeled,
} from "../src/policy/classification.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository, type DraftFormat } from "../src/store/repository.ts";
import { activeImageSessionCount, startImageJobSession } from "../src/transport/image-session.ts";
import { SimulatedTunnelProvider } from "../src/transport/tunnel.ts";
import { grantRights } from "./harness/fixtures.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const TOKEN = "approval-session-token";
const run = promisify(execFile);

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  // Deterministic regardless of the developer's shell: the Keychain migration
  // is an explicit operator opt-in, never something a test inherits.
  const env = { ...process.env };
  delete env["IGPLAN_APPROVAL_KEYCHAIN"];
  try {
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

interface Fixture {
  repo: Repository;
  config: AppConfig;
  dir: string;
  draftId: string;
  assetIds: string[];
  close: () => void;
}

function fixture(options: {
  format?: DraftFormat;
  count?: number;
  classification?: "green" | "yellow";
  version?: string;
} = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-approval-"));
  const config = resolveConfig({ dataDir: join(dir, "data"), create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
    .run();
  const format = options.format ?? "feed";
  const count = options.count ?? (format === "carousel" ? 3 : format === "story" ? 2 : 1);
  const draft = repo.createDraft({
    format, sourceKind: "folder", caption: "Ein schöner Abend.", accountId: "acc",
  });
  const bytes = jpegFixture({ width: 1080, height: format === "story" ? 1920 : 1350 });
  const assetIds: string[] = [];
  for (let index = 0; index < count; index++) {
    const assetId = repo.registerAsset({
      classification: options.classification ?? "green",
      classificationVersion: options.version ?? currentEligibilityVersion(repo),
      originalName: `geheim-${index}.jpg`,
      contentHash: `hash-${index}`,
    });
    repo.addDraftImage(draft.id, assetId, { altText: `Alt ${index + 1}` });
    mkdirSync(join(config.mediaDir, assetId), { recursive: true });
    writeFileSync(join(config.mediaDir, assetId, "derivative.jpg"), bytes);
    assetIds.push(assetId);
  }
  grantRights(repo, assetIds);
  return {
    repo, config, dir, draftId: draft.id, assetIds,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface ApprovalRow {
  payload_json: string | null;
  signature: string;
  media_hashes_json: string;
  account_id: string | null;
  revision: number;
  policy_state: string;
  signer: string;
  created_at: string;
}

function approvalRow(f: Fixture, id: string): ApprovalRow {
  return f.repo.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as unknown as ApprovalRow;
}

function patchApproval(f: Fixture, id: string, patch: Partial<ApprovalRow>): void {
  for (const [column, value] of Object.entries(patch)) {
    if (!["payload_json", "signature", "media_hashes_json", "account_id", "revision", "policy_state", "signer"].includes(column)) {
      throw new Error(`unsupported approval column ${column}`);
    }
    f.repo.db.prepare(`UPDATE approvals SET ${column} = ? WHERE id = ?`).run(value, id);
  }
}

/** Tamper a payload but re-sign it with the real private key: binding must fail. */
function reSignPayload(f: Fixture, id: string, mutate: (payload: Record<string, unknown>) => void): void {
  const row = approvalRow(f, id);
  const payload = JSON.parse(row.payload_json as string) as Record<string, unknown>;
  mutate(payload);
  const json = JSON.stringify(payload);
  const privatePem = readFileSync(join(f.config.dataDir, "keys", "approval.key.pem"), "utf8");
  const signature = sign(null, Buffer.from(json, "utf8"), createPrivateKey(privatePem)).toString("base64");
  patchApproval(f, id, { payload_json: json, signature });
}

class NoCallGraph implements GraphClient {
  calls = 0;
  private fail(): never {
    this.calls += 1;
    throw new Error("graph must not be called");
  }
  async get(_path: string, _params?: Record<string, string>): Promise<GraphPage> {
    return this.fail();
  }
  async getNode(_path: string): Promise<Record<string, unknown>> {
    return this.fail();
  }
  async post(_path: string, _form: Record<string, string>): Promise<Record<string, unknown>> {
    return this.fail();
  }
}

function deps(f: Fixture, graph: GraphClient): PublishDeps {
  return {
    repo: f.repo,
    config: f.config,
    graph,
    tunnelProvider: new SimulatedTunnelProvider(),
    sessionOptions: { inProcess: true },
    igUserId: "ig-1",
    accountId: "acc",
    now: () => new Date("2026-01-10T12:00:00Z"),
    sleep: async () => {},
    pollIntervalMs: 1,
    maxPollMs: 1000,
    leaseOwner: "owner-1",
  };
}

async function withServer(
  f: Fixture,
  runFn: (ctx: { url: string; agentToken: Map<string, AgentToken> }) => Promise<void>,
): Promise<void> {
  const agentToken = new Map<string, AgentToken>([
    ["all-agent", {
      capabilities: [
        "draft:read", "comment:write", "suggest:write",
        "archive:read", "archive:propose", "archive:sync",
      ],
    }],
  ]);
  const running = await startAppServer({
    config: f.config, repo: f.repo, sessionToken: TOKEN, agentTokens: agentToken,
  });
  try {
    await runFn({ url: running.url, agentToken });
  } finally {
    await running.close();
  }
}

// --------------------------------------------------------------- canonical signing

test("createApproval signs canonical bytes, verifies and creates the right job state", () => {
  const f = fixture();
  try {
    const now = new Date("2026-01-09T10:00:00Z");
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc", now: () => now });
    const approval = f.repo.getApproval(created.approvalId);
    assert.equal(approval.payloadJson, JSON.stringify(created.payload)); // exact signed bytes
    assert.equal(approval.signer, `local-key:${created.fingerprint}`);
    assert.equal(approval.revision, 1);
    assert.equal(approval.accountId, "acc");
    assert.equal(approval.policyState, "green");
    assert.equal(created.payload.v, 1);
    assert.equal(created.payload.createdAt, now.toISOString());
    assert.equal(created.payload.format, "feed");
    assert.equal(created.payload.caption, "Ein schöner Abend.");
    assert.deepEqual(created.payload.altTexts, ["Alt 1"]);
    assert.deepEqual(created.payload.people, []);
    assert.equal(created.payload.yellow, null);
    assert.equal(created.payload.manualFinish, false);
    const expectedHash = createHashFor(join(f.config.mediaDir, f.assetIds[0]!, "derivative.jpg"));
    assert.deepEqual(created.payload.mediaHashes, [expectedHash]);
    assert.equal(f.repo.getJob(created.jobId).state, "approved");
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] });

    // Migrating the same key to a stronger signer must not invalidate the
    // approval that was signed under the earlier label (append-only labels).
    const publicKeyPem = readFileSync(archivedPublicPath(f.config.dataDir, created.fingerprint), "utf8");
    archiveSignerPublicKey(f.config.dataDir, {
      fingerprint: created.fingerprint,
      publicKeyPem,
      label: `keychain-prompt:${created.fingerprint}`,
    });
    const migrated = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(migrated.ok, true, migrated.reasons.join(" "));
    // Both labels are accepted for this key, an unrecorded one is not.
    patchApproval(f, created.approvalId, { signer: `keychain-prompt:${created.fingerprint}` });
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);
    patchApproval(f, created.approvalId, { signer: `keychain-secure-enclave:${created.fingerprint}` });
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, false);
    assert.equal(approvalPayload(approval).draftId, f.draftId);
    // Approval metadata is set explicitly without bumping the draft revision.
    const approvedDraft = f.repo.getDraft(f.draftId);
    assert.equal(approvedDraft.revision, 1);
    assert.equal(approvedDraft.approvedRevision, 1);
    assert.equal(approvedDraft.approvedAt, now.toISOString());
    assert.equal(approvedDraft.approvalRecordId, created.approvalId);

    const scheduled = createApproval(f.repo, f.config, f.draftId, {
      accountId: "acc", scheduleLocal: "2026-12-20T18:00", now: () => now,
    });
    assert.equal(scheduled.payload.scheduleLocal, "2026-12-20T18:00");
    assert.equal(scheduled.payload.scheduleUtc, "2026-12-20T17:00:00.000Z");
    assert.equal(f.repo.getJob(scheduled.jobId).state, "scheduled");
    assert.equal(f.repo.getJob(scheduled.jobId).scheduledUtc, "2026-12-20T17:00:00.000Z");
    assert.equal(f.repo.getDraft(f.draftId).scheduleLocal, "2026-12-20T18:00");
    assert.equal(f.repo.getDraft(f.draftId).scheduleUtc, "2026-12-20T17:00:00.000Z");
    assert.equal(verifyApproval(f.repo, f.config, scheduled.approvalId).ok, true);
  } finally {
    f.close();
  }
});

function createHashFor(path: string): string {
  return createHash("sha256").update(sanitizeJpeg(readFileSync(path)).data).digest("hex");
}

test("a flipped signature and a changed payload caption both fail verification", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const signature = approvalRow(f, created.approvalId).signature;
    const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
    patchApproval(f, created.approvalId, { signature: flipped });
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, false);
    assert.match(verifyApproval(f.repo, f.config, created.approvalId).reasons[0] ?? "", /signature/);

    patchApproval(f, created.approvalId, { signature });
    const row = approvalRow(f, created.approvalId);
    const payload = JSON.parse(row.payload_json as string) as { caption: string };
    payload.caption = "geändert";
    patchApproval(f, created.approvalId, { payload_json: JSON.stringify(payload) });
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons[0] ?? "", /signature/);
  } finally {
    f.close();
  }
});

test("re-signed tampered payloads still fail the binding checks", () => {
  interface Case {
    name: string;
    prepare?: (f: Fixture) => void;
    options?: { accountId: string; yellowNoNamesConfirmed?: boolean };
    mutate: (payload: Record<string, unknown>, f: Fixture) => void;
    reason: RegExp;
  }
  const cases: Case[] = [
    {
      name: "caption",
      mutate: (payload) => { payload["caption"] = "geändert"; },
      reason: /caption changed/,
    },
    {
      name: "alt text",
      mutate: (payload) => { (payload["altTexts"] as string[])[0] = "falsch"; },
      reason: /alt text changed/,
    },
    {
      name: "person coordinates",
      prepare: (f) => {
        f.repo.addPersonTag({
          draftId: f.draftId, assetId: f.assetIds[0] ?? null,
          handle: "friend", role: "image_tag", x: 0.2, y: 0.3, confirmed: true,
        });
      },
      mutate: (payload) => {
        const people = payload["people"] as { x: number | null; y: number | null }[];
        const person = people[0];
        if (person !== undefined) person.x = 0.9;
      },
      reason: /person tags changed/,
    },
    {
      name: "media hash order",
      prepare: (f) => {
        writeFileSync(
          join(f.config.mediaDir, f.assetIds[1] ?? "", "derivative.jpg"),
          jpegFixture({ width: 1080, height: 1342 }),
        );
      },
      options: { accountId: "acc" },
      mutate: (payload) => { (payload["mediaHashes"] as string[]).reverse(); },
      reason: /media changed since approval/,
    },
    {
      name: "yellow asset version",
      options: { accountId: "acc", yellowNoNamesConfirmed: true },
      mutate: (payload) => {
        const yellow = payload["yellow"] as { assetVersions: Record<string, string> };
        const assetId = Object.keys(yellow.assetVersions)[0] as string;
        yellow.assetVersions[assetId] = "v0";
      },
      reason: /policy versions changed/,
    },
  ];
  for (const entry of cases) {
    const f = fixture({
      format: entry.name === "media hash order" ? "carousel" : "feed",
      count: entry.name === "media hash order" ? 2 : 1,
      classification: entry.name === "yellow asset version" ? "yellow" : "green",
    });
    try {
      entry.prepare?.(f);
      const created = createApproval(
        f.repo, f.config, f.draftId,
        entry.options ?? { accountId: "acc" },
      );
      assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true, entry.name);
      reSignPayload(f, created.approvalId, (payload) => entry.mutate(payload, f));
      const result = verifyApproval(f.repo, f.config, created.approvalId);
      assert.equal(result.ok, false, entry.name);
      assert.equal(result.reasons.some((reason) => /signature/.test(reason)), false, entry.name);
      assert.match(result.reasons.join(" "), entry.reason, entry.name);
    } finally {
      f.close();
    }
  }
});

test("a tampered signature makes the pipeline fail with zero graph calls", async () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const signature = approvalRow(f, created.approvalId).signature;
    patchApproval(f, created.approvalId, {
      signature: `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`,
    });
    const graph = new NoCallGraph();
    const job = await runPublishJob(created.jobId, deps(f, graph));
    assert.equal(job.state, "failed");
    assert.match(job.error ?? "", /approval verification failed/);
    assert.equal(graph.calls, 0);
  } finally {
    f.close();
  }
});

test("post-approval edits invalidate the signed record", () => {
  const cases: { name: string; change: (f: Fixture, id: string) => void; reason: RegExp }[] = [
    {
      name: "confirmed person tag",
      reason: /person tags changed/,
      change: (f) => {
        f.repo.addPersonTag({
          draftId: f.draftId, assetId: f.assetIds[0] ?? null,
          handle: "newperson", role: "image_tag", x: 0.2, y: 0.3, confirmed: true,
        });
      },
    },
    {
      name: "alt text",
      reason: /alt text changed/,
      change: (f) => {
        f.repo.setDraftImageFields(f.draftId, f.assetIds[0] ?? "", { altText: "Anders" });
      },
    },
    {
      name: "caption (revision bump)",
      reason: /draft changed since approval/,
      change: (f) => {
        f.repo.updateDraft(f.draftId, 1, { caption: "Anders" });
      },
    },
  ];
  for (const entry of cases) {
    const f = fixture();
    try {
      const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
      assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);
      entry.change(f, created.approvalId);
      const result = verifyApproval(f.repo, f.config, created.approvalId);
      assert.equal(result.ok, false, entry.name);
      assert.match(result.reasons[0] ?? "", entry.reason, entry.name);
    } finally {
      f.close();
    }
  }
});

test("a direct schedule edit without a revision bump invalidates approval", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, {
      accountId: "acc", scheduleLocal: "2026-12-20T18:00",
    });
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);
    f.repo.db.prepare("UPDATE drafts SET schedule_local = ? WHERE id = ?")
      .run("2026-12-21T18:00", f.draftId);
    assert.equal(f.repo.getDraft(f.draftId).revision, 1); // no revision bump
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(" "), /schedule changed since approval/);
  } finally {
    f.close();
  }
});

test("yellow confirmation is mandatory and bound to the signed payload", () => {
  const f = fixture({ classification: "yellow" });
  try {
    assert.throws(
      () => createApproval(f.repo, f.config, f.draftId, { accountId: "acc" }),
      (error: unknown) => error instanceof AppError && error.code === "policy" &&
        /manual confirmation required/.test(error.message),
    );
    const created = createApproval(f.repo, f.config, f.draftId, {
      accountId: "acc", yellowNoNamesConfirmed: true,
    });
    assert.deepEqual(created.payload.yellow?.statement, "no_depicted_person_named");
    assert.deepEqual(created.payload.yellow?.assetVersions, { [f.assetIds[0] ?? ""]: currentEligibilityVersion(f.repo) });
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);

    // A re-signed payload with an old policy version is still rejected.
    const row = approvalRow(f, created.approvalId);
    const payload = JSON.parse(row.payload_json as string) as {
      yellow: { assetVersions: Record<string, string> };
    };
    payload.yellow.assetVersions[f.assetIds[0] ?? ""] = "v0";
    const reSigned = JSON.stringify(payload);
    patchApproval(f, created.approvalId, {
      payload_json: reSigned,
      signature: FileKeyStore.loadOrCreate(f.config).sign(reSigned),
    });
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(" "), /policy versions changed/);
  } finally {
    f.close();
  }
});

test("a policy change after ingest makes the stored decision stale", () => {
  const f = fixture();
  try {
    // The stored version is compared against the CURRENT policy, whatever the
    // asset recorded: approval and verification must bind it to the current one.
    const current = currentEligibilityVersion(f.repo);
    f.assetIds.forEach((id, index) => {
      f.repo.registerAsset({ id, classification: "green", classificationVersion: current, contentHash: `hash-${index}` });
    });
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] });

    // Tightening the policy after the approval must invalidate it, not keep
    // the old decision silently valid.
    saveClassification(f.repo, {
      ...DEFAULT_CLASSIFICATION,
      forbidden: { ...DEFAULT_CLASSIFICATION.forbidden, filename: ["Neu"] },
    });
    assert.throws(
      () => createApproval(f.repo, f.config, f.draftId, { accountId: "acc" }),
      (error: unknown) => error instanceof AppError && error.code === "policy" && /stale_policy/.test(error.message),
    );
    const stale = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(stale.ok, false);
    assert.match(stale.reasons.join(" "), /stale_policy/u);

    // Re-evaluating the asset under the new policy (what `ingest revalidate`
    // records) makes the same green decision current again.
    const refreshed = currentEligibilityVersion(f.repo);
    f.assetIds.forEach((id, index) => {
      f.repo.registerAsset({ id, classification: "green", classificationVersion: refreshed, contentHash: `hash-${index}` });
    });
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] });

    // The hold flag is part of the policy version: changing it is just as
    // invalidating as changing the marker config.
    saveHoldUnlabeled(f.repo, false);
    const held = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(held.ok, false);
    assert.match(held.reasons.join(" "), /stale_policy/u);
  } finally {
    f.close();
  }
});

test("a legacy asset version is stale, not silently accepted", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] });

    // Simulate a database from an older release: the asset decision has an
    // opaque version that carries no comparable policy identity. It must be
    // treated as stale (fail closed), never as "matches itself".
    f.assetIds.forEach((id, index) => {
      f.repo.registerAsset({ id, classification: "green", classificationVersion: "v1", contentHash: `hash-${index}` });
    });
    const stale = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(stale.ok, false);
    assert.match(stale.reasons.join(" "), /stale_policy/u);

    // `ingest revalidate` heals it by recording the current version.
    f.assetIds.forEach((id, index) => {
      f.repo.registerAsset({ id, classification: "green", classificationVersion: currentEligibilityVersion(f.repo), contentHash: `hash-${index}` });
    });
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] });
  } finally {
    f.close();
  }
});

test("an unreadable classification setting fails verification instead of throwing", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    saveClassification(f.repo, DEFAULT_CLASSIFICATION);
    f.repo.db
      .prepare("UPDATE settings SET value_json = ? WHERE key = ?")
      .run("{not json", CLASSIFICATION_CONFIG_KEY);
    // run-due asks for a verdict, so this must be a reason, never an exception.
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(" "), /classification policy is unreadable/u);
  } finally {
    f.close();
  }
});

// ------------------------------------------------ dangerous actions are CLI-only
test("approval/export/preview/stop-all HTTP routes are gone, even with a valid session", async () => {
  const f = fixture();
  try {
    await withServer(f, async ({ url }) => {
      const endpoints: { method: string; path: string }[] = [
        { method: "POST", path: `/api/v1/drafts/${f.draftId}/approve` },
        { method: "POST", path: `/api/v1/drafts/${f.draftId}/export` },
        { method: "GET", path: `/api/v1/drafts/${f.draftId}/approval-preview` },
        { method: "POST", path: "/api/v1/stop-all" },
      ];
      // The UI token is handed out by GET /, so an agent can present it. It
      // must not unlock any dangerous action: those routes simply do not exist.
      const identities: Record<string, string>[] = [
        { "x-session-token": TOKEN },
        { authorization: "Bearer all-agent" },
      ];
      for (const auth of identities) {
        for (const endpoint of endpoints) {
          const init: RequestInit = { method: endpoint.method, headers: { ...auth, "content-type": "application/json" } };
          if (endpoint.method === "POST") init.body = JSON.stringify({ accountId: "acc" });
          const response = await fetch(`${url}${endpoint.path}`, init);
          assert.equal(response.status, 404, `${endpoint.method} ${endpoint.path}`);
        }
      }
      const operator = await fetch(`${url}/api/v1/operator`, { headers: { "x-session-token": TOKEN } });
      assert.equal(operator.status, 200);
      const raw = await operator.text();
      assert.equal(raw.includes("geheim-0.jpg"), false);
      assert.equal(raw.includes("PRIVATE KEY"), false);
      const unknown = await fetch(`${url}/api/v1/operator`, { headers: { authorization: "Bearer not-issued" } });
      assert.equal(unknown.status, 401);
    });
  } finally {
    f.close();
  }
});

test("the loopback UI only points to the terminal for approval/stop actions", async () => {
  const f = fixture();
  try {
    await withServer(f, async ({ url }) => {
      const page = await fetch(`${url}/`, { headers: { cookie: `igplan_session=${TOKEN}` } });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Freigabe, Export und Stopp erfolgen im Terminal: igplan approve\|approval-preview\|export\|stop-all/);
      for (const forbidden of [
        "Nur exportieren", "Jetzt veröffentlichen", "Terminieren", "Alles stoppen",
        "approval-panel", "/api/v1/stop-all", "/approval-preview",
      ]) {
        assert.equal(html.includes(forbidden), false, forbidden);
      }
    });
  } finally {
    f.close();
  }
});

test("keystore uses restrictive modes and a stable public fingerprint", () => {
  const f = fixture();
  try {
    const first = FileKeyStore.loadOrCreate(f.config);
    const second = FileKeyStore.loadOrCreate(f.config);
    assert.equal(first.fingerprint, second.fingerprint);
    const keysDir = join(f.config.dataDir, "keys");
    assert.equal(statSync(keysDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(keysDir, "approval.key.pem")).mode & 0o777, 0o600);
    assert.equal(statSync(join(keysDir, "approval.pub.pem")).mode & 0o777, 0o644);
    const privatePem = readFileSync(join(keysDir, "approval.key.pem"), "utf8");
    assert.match(privatePem, /BEGIN PRIVATE KEY/);
    assert.equal(Object.prototype.hasOwnProperty.call(first, "privatePem"), false);
  } finally {
    f.close();
  }
});

// --------------------------------------------------------------- stop and status

test("stop-all parks unsent jobs, closes sessions and leaves published work intact", async () => {
  const f = fixture();
  let session: Awaited<ReturnType<typeof startImageJobSession>> | undefined;
  try {
    const approved = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const scheduled = createApproval(f.repo, f.config, f.draftId, {
      accountId: "acc", scheduleLocal: "2099-01-01T12:00",
    });
    const publishing = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const published = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const failed = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    f.repo.updateJob(publishing.jobId, { state: "publishing" });
    assert.equal(f.repo.acquireJobLease(publishing.jobId, "runner", 60_000), true);
    f.repo.updateJob(published.jobId, { state: "published", mediaId: "media_1" });
    f.repo.updateJob(failed.jobId, { state: "failed", error: "old" });

    const openTarget = f.repo.createPublishTarget({
      draftId: f.draftId, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
      approvedRevision: 1, state: "approved",
    });
    f.repo.acquirePublishTargetLease(openTarget.id, "runner", 60_000);
    const failedTarget = f.repo.createPublishTarget({
      draftId: f.draftId, platform: "instagram", accountId: "acc", targetExternalId: "ig-2",
      approvedRevision: 1,
    });
    f.repo.setPublishTargetState(failedTarget.id, "failed");
    const uncertainTarget = f.repo.createPublishTarget({
      draftId: f.draftId, platform: "instagram", accountId: "acc", targetExternalId: "ig-3",
      approvedRevision: 1, state: "approved",
    });
    f.repo.setPublishTargetState(uncertainTarget.id, "needs_reconcile");
    const publishedTarget = f.repo.createPublishTarget({
      draftId: f.draftId, platform: "facebook_page", accountId: "acc", targetExternalId: "page-1",
      approvedRevision: 1, state: "approved",
    });
    f.repo.setPublishTargetState(publishedTarget.id, "published", { publishedAt: "2026-12-17T00:00:00.000Z" });

    session = await startImageJobSession({
      images: [Buffer.from("fixture-image")],
      provider: new SimulatedTunnelProvider(),
      inProcess: true,
    });
    assert.equal(activeImageSessionCount(), 1);
    const assetCountBefore = f.repo.db.prepare("SELECT COUNT(*) AS c FROM assets").get();
    const imageUrl = session.publicUrls[0] as string;

    const result = await stopAll(f.repo);
    assert.deepEqual(result, { jobsStopped: 3, targetsStopped: 1, sessionsStopped: 1 });
    assert.equal(f.repo.getJob(approved.jobId).state, "stopped");
    assert.equal(f.repo.getJob(scheduled.jobId).state, "stopped");
    assert.equal(f.repo.getJob(publishing.jobId).state, "stopped");
    assert.equal(f.repo.getJob(publishing.jobId).leaseOwner, null);
    assert.equal(f.repo.getJob(publishing.jobId).leaseUntil, null);
    assert.equal(f.repo.getJob(published.jobId).state, "published");
    assert.equal(f.repo.getJob(failed.jobId).state, "failed");
    assert.equal(f.repo.getPublishTarget(openTarget.id).state, "cancelled");
    assert.equal(f.repo.getPublishTarget(openTarget.id).leaseOwner, null);
    // A failed target stays parked for a human retry decision, like a failed job.
    assert.equal(f.repo.getPublishTarget(failedTarget.id).state, "failed");
    assert.equal(f.repo.getPublishTarget(uncertainTarget.id).state, "needs_reconcile");
    assert.equal(f.repo.getPublishTarget(publishedTarget.id).state, "published");
    assert.equal(activeImageSessionCount(), 0);
    await assert.rejects(() => fetch(imageUrl, { redirect: "error" }));
    const assetCountAfter = f.repo.db.prepare("SELECT COUNT(*) AS c FROM assets").get();
    assert.deepEqual(assetCountAfter, assetCountBefore);
    const approvalCount = f.repo.db.prepare("SELECT COUNT(*) AS c FROM approvals").get() as { c: number } | undefined;
    assert.equal(approvalCount?.c, 5);
    const graph = new NoCallGraph();
    await assert.rejects(
      () => runPublishJob(approved.jobId, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
  } finally {
    if (session !== undefined) await session.stop();
    f.close();
  }
});

test("stop-all also parks status_unknown jobs and reconciliation then conflicts", async () => {
  const f = fixture();
  try {
    const unknownJob = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const published = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const failed = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    f.repo.updateJob(unknownJob.jobId, { state: "status_unknown", error: "outcome unknown" });
    f.repo.acquireJobLease(unknownJob.jobId, "runner", 60_000);
    f.repo.updateJob(published.jobId, { state: "published", mediaId: "media_1" });
    f.repo.updateJob(failed.jobId, { state: "failed", error: "old" });

    const result = await stopAll(f.repo);
    assert.equal(result.jobsStopped, 1);
    assert.equal(f.repo.getJob(unknownJob.jobId).state, "stopped");
    assert.equal(f.repo.getJob(unknownJob.jobId).leaseOwner, null);
    assert.equal(f.repo.getJob(published.jobId).state, "published");
    assert.equal(f.repo.getJob(failed.jobId).state, "failed");
    const graph = new NoCallGraph();
    await assert.rejects(
      () => reconcilePublishJob(unknownJob.jobId, deps(f, graph)),
      (error: unknown) => error instanceof AppError && error.code === "conflict",
    );
    assert.equal(graph.calls, 0);
  } finally {
    f.close();
  }
});

test("operator overview exposes route names but no opaque image ids, URLs or tokens", async () => {
  const f = fixture();
  let session: Awaited<ReturnType<typeof startImageJobSession>> | undefined;
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    f.repo.upsertSyncState({
      source: "instagram", lastSuccessAt: "2026-01-01T00:00:00Z", status: "idle",
    });
    session = await startImageJobSession({
      images: [Buffer.from("fixture-image")],
      provider: new SimulatedTunnelProvider(),
      inProcess: true,
    });
    const overview = operatorOverview(f.repo);
    assert.ok(overview.accounts.some((account) => account.username === "tester"));
    assert.equal(overview.approvals.some((approval) => approval.id === created.approvalId), true);
    assert.ok(overview.jobs.some((job) => job.id === created.jobId));
    assert.equal(overview.lastArchiveSync?.status, "idle");
    assert.equal(overview.imageSessions.active, 1);
    assert.deepEqual(overview.imageSessions.routes.map((route) => route.routeName), [session.routeName]);
    assert.equal(overview.imageSessions.routes[0]?.imageCount, 1);

    const opaque = /\/m\/([^.]+)\.jpg/u.exec(session.publicUrls[0] as string)?.[1] ?? "";
    assert.ok(opaque.length > 0);
    const serialised = JSON.stringify(overview);
    assert.equal(serialised.includes(opaque), false);
    assert.equal(serialised.includes("http"), false);
    assert.equal(serialised.includes("igplan_session"), false);
    assert.equal(serialised.includes("PRIVATE KEY"), false);
  } finally {
    if (session !== undefined) await session.stop();
    f.close();
  }
});

test("operator overview shows open and uncertain targets", () => {
  const f = fixture();
  try {
    const base = {
      draftId: f.draftId, platform: "instagram" as const, accountId: "acc", approvedRevision: 1,
    };
    const open = f.repo.createPublishTarget({ ...base, targetExternalId: "ig-1", state: "approved" });
    const uncertain = f.repo.createPublishTarget({ ...base, targetExternalId: "ig-2", state: "approved" });
    f.repo.setPublishTargetState(uncertain.id, "needs_reconcile", { lastError: "outcome unknown" });
    const stopped = f.repo.createPublishTarget({ ...base, targetExternalId: "ig-3", state: "approved" });
    f.repo.stopPublishTarget(stopped.id);
    const missed = f.repo.createPublishTarget({ ...base, targetExternalId: "ig-4", state: "approved" });
    f.repo.setPublishTargetState(missed.id, "missed");

    const overview = operatorOverview(f.repo);
    // An uncertain target is already locked, so it is not in the stoppable list.
    assert.deepEqual(overview.targets.map((target) => target.id), [open.id]);
    const entry = overview.targetAttention.find((target) => target.id === uncertain.id);
    assert.ok(entry !== undefined);
    assert.equal(entry.state, "needs_reconcile");
    assert.equal(entry.error, "outcome unknown");
    assert.equal(overview.targets.some((target) => target.id === stopped.id), false);
    assert.equal(overview.targetAttention.some((target) => target.id === stopped.id), false);
    assert.equal(overview.targetAttention.some((target) => target.id === missed.id), true);
  } finally {
    f.close();
  }
});

test("operator overview shows a missed job with reason and timestamp", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const message = "missed run: scheduled 2026-01-10T11:00:00.000Z, late by 125 min; needs fresh human decision";
    const missed = f.repo.markJobMissed(created.jobId, message);
    const overview = operatorOverview(f.repo);
    const entry = overview.attention.find((item) => item.id === created.jobId);
    assert.ok(entry !== undefined);
    assert.equal(entry.state, "missed");
    assert.equal(entry.draftId, f.draftId);
    assert.match(entry.error ?? "", /2026-01-10T11:00:00\.000Z/u);
    assert.match(entry.updatedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(entry.error, missed.error);
    const json = JSON.stringify(overview);
    assert.equal(json.includes(message), true);
    assert.equal(json.includes(entry.updatedAt), true);
    assert.equal(overview.jobs.some((job) => job.id === created.jobId), false);
  } finally {
    f.close();
  }
});

// ------------------------------------------------------------------------- CLI

test("CLI approve signs on a seeded DB and status/stop-all read the overview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-approval-cli-"));
  try {
    const config = resolveConfig({ dataDir: join(dir, "data"), create: true });
    const db = openDatabase(config.databasePath);
    let draftId = "";
    try {
      const repo = new Repository(db);
      repo.db
        .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
        .run();
      const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "CLI", accountId: "acc" });
      draftId = draft.id;
      const assetId = repo.registerAsset({
        classification: "green", classificationVersion: currentEligibilityVersion(repo), contentHash: "h", originalName: "privat-cli.jpg",
      });
      repo.addDraftImage(draft.id, assetId, { altText: "Alt" });
      grantRights(repo, [assetId]);
      mkdirSync(join(config.mediaDir, assetId), { recursive: true });
      writeFileSync(join(config.mediaDir, assetId, "derivative.jpg"), jpegFixture({ width: 1080, height: 1350 }));
    } finally {
      db.close();
    }

    const approved = await cli([
      "approve", "--draft", draftId, "--account", "acc", "--data-dir", config.dataDir,
    ]);
    assert.equal(approved.code, 0, approved.stderr);
    const [jsonLine, humanLine] = approved.stdout.trim().split("\n");
    const result = JSON.parse(jsonLine as string) as {
      approvalId: string; fingerprint: string; signer: string; userPresence: boolean;
      jobId: string | null; state: string; mediaHashesCount: number;
    };
    assert.match(result.approvalId, /^ap_/);
    assert.equal(result.jobId !== null, true);
    assert.equal(result.state, "approved");
    assert.equal(result.mediaHashesCount, 1);
    assert.equal(result.fingerprint.length, 16);
    assert.equal(result.signer, `local-key:${result.fingerprint}`);
    assert.equal(result.userPresence, false);
    assert.match(humanLine ?? "", /^Jetzt veröffentlichen: ap_/);
    assert.match(humanLine ?? "", /\(no OS user-presence proof\)$/);

    const preview = await cli([
      "approval-preview", "--draft", draftId, "--data-dir", config.dataDir, "--json",
    ]);
    assert.equal(preview.code, 0, preview.stderr);
    const body = JSON.parse(preview.stdout) as {
      originals: { assetId: string; originalName: string; classification: string }[];
      public: { caption: string; altTexts: { altText: string }[] };
    };
    assert.equal(body.originals[0]?.originalName, "privat-cli.jpg");
    assert.equal(body.public.altTexts[0]?.altText, "Alt");
    const previewHuman = await cli([
      "approval-preview", "--draft", draftId, "--data-dir", config.dataDir,
    ]);
    assert.match(previewHuman.stdout, /privat-cli\.jpg/);

    const beforeExportOnly = await cli(["status", "--data-dir", config.dataDir]);
    const statusBody = JSON.parse(beforeExportOnly.stdout) as {
      approvals: unknown[]; attention: unknown[]; nextDue: unknown; scheduleWarnings: unknown[];
    };
    const approvalsBefore = statusBody.approvals.length;
    assert.ok(Array.isArray(statusBody.attention)); // CLI status prints the attention list
    assert.deepEqual(statusBody.scheduleWarnings, []);
    const exportOnly = await cli([
      "approve", "--draft", draftId, "--account", "acc", "--export-only", "--data-dir", config.dataDir,
    ]);
    assert.equal(exportOnly.code, 0, exportOnly.stderr);
    const [exportJson, exportHuman] = exportOnly.stdout.trim().split("\n");
    const exportResult = JSON.parse(exportJson as string) as {
      approvalId: string | null; jobId: string | null; state: string; mediaHashesCount: number;
    };
    assert.equal(exportResult.approvalId, null);
    assert.equal(exportResult.jobId, null);
    assert.equal(exportResult.state, "exported");
    assert.equal(exportResult.mediaHashesCount, 1);
    assert.match(exportHuman ?? "", /^Nur exportieren: 1 Dateien in /);
    const afterExportOnly = await cli(["status", "--data-dir", config.dataDir]);
    const approvalsAfter = (JSON.parse(afterExportOnly.stdout) as { approvals: unknown[] }).approvals.length;
    assert.equal(approvalsAfter, approvalsBefore);

    const conflicting = await cli([
      "approve", "--draft", draftId, "--account", "acc", "--export-only",
      "--schedule-local", "2026-12-20T18:00", "--data-dir", config.dataDir,
    ]);
    assert.equal(conflicting.code, 2);
    assert.match(conflicting.stderr, /mutually exclusive/);

    const scheduled = await cli([
      "approve", "--draft", draftId, "--account", "acc",
      "--schedule-local", "2026-12-20T18:00", "--data-dir", config.dataDir,
    ]);
    assert.equal(scheduled.code, 0, scheduled.stderr);
    const scheduledHuman = scheduled.stdout.trim().split("\n")[1] ?? "";
    assert.match(scheduledHuman, /^Terminieren für 2026-12-20T18:00: ap_/);

    const status = await cli(["status", "--data-dir", config.dataDir]);
    assert.equal(status.code, 0, status.stderr);
    const overview = JSON.parse(status.stdout) as { approvals: { id: string }[] };
    assert.ok(overview.approvals.some((approval) => approval.id === result.approvalId));

    const stopped = await cli(["stop-all", "--data-dir", config.dataDir]);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stdout, /stopped 2 job\(s\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the file signer is one implementation of the platform-neutral boundary", () => {
  const f = fixture();
  try {
    // Deterministic: no real Keychain lookup, so a migrated login Keychain on
    // the developer machine can never prompt or change the outcome.
    const exec = (): never => {
      throw Object.assign(new Error("not found"), {
        stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      });
    };
    const signer = loadApprovalSigner(f.config, { exec });
    assert.equal(signer.kind, "local-key");
    assert.equal(signer.label, `local-key:${signer.fingerprint}`);
    assert.deepEqual(signer.capabilities, { userPresence: false, exportable: true });
    assert.equal(Object.isFrozen(signer.capabilities), true, "capabilities cannot be altered");
  } finally {
    f.close();
  }
});

test("a stored signer label matches only a known kind and the verifying fingerprint", () => {
  const fp = "0123456789abcdef";
  assert.equal(signerMatches(`local-key:${fp}`, fp), true, "legacy approvals keep verifying");
  assert.equal(signerMatches(`keychain-secure-enclave:${fp}`, fp), true,
    "only the explicit-key path accepts a known OS kind; the default path requires the recorded label");
  assert.equal(signerMatches(`local-key:${fp}`, "fedcba9876543210"), false, "another key never matches");
  assert.equal(signerMatches(`unknown-kind:${fp}`, fp), false, "an unknown kind fails closed");
  assert.equal(signerMatches(fp, fp), false, "a bare fingerprint is not a label");
  assert.equal(signerMatches(`local-key:${fp}:extra`, fp), false, "the whole suffix is the fingerprint");
});

test("the default verification path never loads or creates the private key", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    assert.equal(created.signer, `local-key:${created.fingerprint}`);
    assert.equal(created.userPresence, false);
    rmSync(join(f.config.dataDir, "keys", "approval.key.pem"));
    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] },
      "the public half is enough to verify");
    assert.equal(existsSync(join(f.config.dataDir, "keys", "approval.key.pem")), false,
      "verification never generates a key");
  } finally {
    f.close();
  }
});

test("a relabelled signer kind is rejected by the default verification path", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    f.repo.db
      .prepare("UPDATE approvals SET signer = ? WHERE id = ?")
      .run(`dpapi:${created.fingerprint}`, created.approvalId);
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons[0] ?? "", /signer does not match/);
    // A legacy install without the recorded label still verifies as local-key.
    rmSync(join(f.config.dataDir, "keys", "approval.signer"));
    rmSync(join(f.config.dataDir, "keys", `${created.fingerprint}.signer`));
    f.repo.db
      .prepare("UPDATE approvals SET signer = ? WHERE id = ?")
      .run(`local-key:${created.fingerprint}`, created.approvalId);
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);
  } finally {
    f.close();
  }
});

test("the signer interface module imports no implementation", () => {
  const source = readFileSync(new URL("../src/approval/signer.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from "\.\//, "signer.ts is the boundary: no implementation imports");
});

test("a signer switch keeps old approvals verifiable and the label path bound", () => {
  const f = fixture();
  const other = mkdtempSync(join(tmpdir(), "igplan-second-signer-"));
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const keysDir = join(f.config.dataDir, "keys");
    const oldPublicPem = readFileSync(join(keysDir, "approval.pub.pem"), "utf8");

    // A second signer becomes the current key (as a future OS backend would).
    const second = FileKeyStore.fromDataDir(other);
    writeFileSync(join(keysDir, "approval.pub.pem"), second.publicKeyPem);
    writeFileSync(join(keysDir, "approval.signer"), second.label);

    assert.deepEqual(verifyApproval(f.repo, f.config, created.approvalId), { ok: true, reasons: [] },
      "the archived public key of the old signer is still found");
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId, oldPublicPem).ok, true,
      "the explicit-key path accepts the key recorded for its label");

    f.repo.db
      .prepare("UPDATE approvals SET signer = ? WHERE id = ?")
      .run(`dpapi:${created.fingerprint}`, created.approvalId);
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId, oldPublicPem).ok, false,
      "a relabelled row is rejected on the explicit-key path too");
  } finally {
    rmSync(other, { recursive: true, force: true });
    f.close();
  }
});

test("a missing verification key fails closed and never creates one", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    const keysDir = join(f.config.dataDir, "keys");
    rmSync(join(keysDir, "approval.pub.pem"));
    rmSync(join(keysDir, `${created.fingerprint}.pub.pem`));
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons[0] ?? "", /verification key is unavailable/);
    assert.equal(existsSync(join(keysDir, "approval.pub.pem")), false, "no key is written");
    assert.equal(existsSync(join(keysDir, "approval.key.pem")), true, "the private key is untouched");
  } finally {
    f.close();
  }
});

test("a crafted signer label is never used as a path", () => {
  const f = fixture();
  try {
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
    f.repo.db
      .prepare("UPDATE approvals SET signer = ? WHERE id = ?")
      .run("local-key:../../etc/passwd", created.approvalId);
    const result = verifyApproval(f.repo, f.config, created.approvalId);
    assert.equal(result.ok, false);
    assert.match(result.reasons[0] ?? "", /signer does not match/);
    assert.throws(() => archivedPublicPath(f.config.dataDir, "../../etc/passwd"), /invalid signer fingerprint/);
  } finally {
    f.close();
  }
});

test("approval verification accepts a P-256 signer and stays fail-closed", () => {
  const ecdsa = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecdsaPem = ecdsa.publicKey.export({ type: "spki", format: "pem" }).toString();
  const payload = JSON.stringify({ v: 1, draftId: "draft", revision: 0 });
  const signature = sign("sha256", Buffer.from(payload, "utf8"), ecdsa.privateKey).toString("base64");
  assert.equal(verifyWithPublicKey(payload, signature, ecdsaPem), true);
  // A changed payload no longer verifies, even with a valid signature value.
  assert.equal(verifyWithPublicKey(`${payload} `, signature, ecdsaPem), false);
  // The scheme follows the key: an Ed25519 key never accepts an ECDSA signature.
  const ed = generateKeyPairSync("ed25519");
  const edPem = ed.publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal(verifyWithPublicKey(payload, signature, edPem), false);
  // Unknown or malformed inputs fail closed instead of throwing.
  assert.equal(verifyWithPublicKey(payload, "not-base64", "not-a-pem"), false);
});
