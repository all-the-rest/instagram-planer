/** Issue #27: rights gate, proposal integrity, acknowledgement and consent. */

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { approvalPayload, createApproval, verifyApproval } from "../src/approval/approve.ts";
import { AppError, ERROR_CODES } from "../src/core/errors.ts";
import { checkDraftOffline, exportDraft } from "../src/export/offline.ts";
import {
  CONSENT_ACTIONS, grantConsent, listConsent, requireConsent, revokeConsent,
} from "../src/policy/consent.ts";
import { evaluateRights, type RightsView, type UseCase } from "../src/policy/rights.ts";
import { runPublishJob } from "../src/publish/pipeline.ts";
import { freshRepo, grantRights, publishDeps, repoFixture } from "./harness/fixtures.ts";
import { createMetaGraphMock } from "./harness/meta-graph-mock.ts";

const run = promisify(execFile);
const NOW = new Date("2026-06-01T12:00:00Z");
const USES: readonly UseCase[] = ["export", "instagram", "ai"];

function view(overrides: Partial<RightsView> = {}): RightsView {
  return {
    id: "rd_test",
    scopeKind: "asset",
    scopeId: "as_1",
    rights: "cleared",
    accreditation: null,
    embargoUntil: null,
    externalProcessing: "allowed",
    instagramAllowed: true,
    aiAllowed: true,
    note: null,
    ...overrides,
  };
}

function codes(blockerCodes: { code: string }[]): string[] {
  return blockerCodes.map((blocker) => blocker.code);
}

// ------------------------------------------------------------- evaluateRights

test("unknown rights hold every use case locally", () => {
  for (const use of USES) {
    const result = evaluateRights({ assets: [{ assetId: "as_1", decision: null }], now: NOW, use });
    assert.equal(result.allowed, false, use);
    assert.deepEqual(codes(result.blockers), ["rights_unknown"], use);
    assert.equal(result.blockers[0]?.message, "usage rights not recorded (hold locally)");
  }
  // A confirmed decision whose status is `unknown` is still a hold.
  const result = evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ rights: "unknown" }) }], now: NOW, use: "export",
  });
  assert.deepEqual(codes(result.blockers), ["rights_unknown"]);
});

test("denied and restricted rights block every use case", () => {
  for (const rights of ["denied", "restricted"] as const) {
    for (const use of USES) {
      const result = evaluateRights({
        assets: [{ assetId: "as_1", decision: view({ rights }) }], now: NOW, use,
      });
      assert.equal(result.allowed, false);
      assert.ok(codes(result.blockers).includes(`rights_${rights}`), `${use}/${rights}`);
    }
  }
});

test("a future embargo blocks with a date-only message; a past embargo does not", () => {
  const future = evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ embargoUntil: "2099-03-04T12:34:56Z" }) }],
    now: NOW, use: "export",
  });
  assert.equal(future.allowed, false);
  assert.deepEqual(codes(future.blockers), ["rights_embargo"]);
  assert.equal(future.blockers[0]?.message, "embargo until 2099-03-04");
  assert.equal(future.blockers[0]?.message.includes("T12"), false);

  const past = evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ embargoUntil: "2020-01-02" }) }],
    now: NOW, use: "instagram",
  });
  assert.equal(past.allowed, true);
  assert.deepEqual(past.blockers, []);
});

test("instagram needs its own flag and allowed external processing (strict)", () => {
  const notAllowed = evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ instagramAllowed: false }) }], now: NOW, use: "instagram",
  });
  assert.ok(codes(notAllowed.blockers).includes("rights_instagram_not_allowed"));

  for (const externalProcessing of ["denied", "unknown"] as const) {
    const result = evaluateRights({
      assets: [{ assetId: "as_1", decision: view({ externalProcessing }) }], now: NOW, use: "instagram",
    });
    assert.ok(codes(result.blockers).includes(`rights_external_processing_${externalProcessing}`));
  }
  const good = evaluateRights({
    assets: [{ assetId: "as_1", decision: view() }], now: NOW, use: "instagram",
  });
  assert.equal(good.allowed, true);
});

test("AI needs its own flag and allowed external processing", () => {
  const notAllowed = evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ aiAllowed: false }) }], now: NOW, use: "ai",
  });
  assert.ok(codes(notAllowed.blockers).includes("rights_ai_not_allowed"));
  for (const externalProcessing of ["denied", "unknown"] as const) {
    const result = evaluateRights({
      assets: [{ assetId: "as_1", decision: view({ externalProcessing }) }], now: NOW, use: "ai",
    });
    assert.ok(codes(result.blockers).includes(`rights_external_processing_${externalProcessing}`));
  }
  assert.equal(evaluateRights({
    assets: [{ assetId: "as_1", decision: view({ instagramAllowed: false }) }], now: NOW, use: "ai",
  }).allowed, true);
});

test("local export ignores external processing and instagram/ai flags", () => {
  const result = evaluateRights({
    assets: [{
      assetId: "as_1",
      decision: view({ externalProcessing: "denied", instagramAllowed: false, aiAllowed: false }),
    }],
    now: NOW, use: "export",
  });
  assert.equal(result.allowed, true);
  assert.deepEqual(result.blockers, []);
});

test("article decisions fallback per asset; an asset decision takes precedence", () => {
  const article = view({ scopeKind: "article", scopeId: "art_1", rights: "cleared" });
  const deniedAsset = view({ scopeId: "as_2", rights: "denied" });
  const clearedAsset = view({ scopeId: "as_3", rights: "cleared", externalProcessing: "denied" });
  const result = evaluateRights({
    assets: [
      { assetId: "as_1", decision: null },
      { assetId: "as_2", decision: deniedAsset },
      { assetId: "as_3", decision: clearedAsset },
    ],
    articleDecision: article,
    now: NOW, use: "instagram",
  });
  assert.equal(result.blockers.some((blocker) => blocker.assetId === "as_1"), false);
  assert.ok(result.blockers.some((blocker) => blocker.assetId === "as_2" && blocker.code === "rights_denied"));
  // as_3 uses the asset decision, not the article fallback (export flag ignored
  // for instagram either way, but the asset's denial must be present if set).
  assert.equal(result.blockers.some((blocker) => blocker.assetId === "as_3" && blocker.code === "rights_denied"), false);
  assert.ok(result.blockers.some((blocker) => blocker.assetId === "as_3" && blocker.code === "rights_external_processing_denied"));
});

test("accreditations are collected, deduped and non-empty", () => {
  const result = evaluateRights({
    assets: [
      { assetId: "as_1", decision: view({ accreditation: "  Foto A  " }) },
      { assetId: "as_2", decision: view({ accreditation: "Foto A" }) },
      { assetId: "as_3", decision: view({ accreditation: null }) },
      { assetId: "as_4", decision: view({ accreditation: "   " }) },
    ],
    now: NOW, use: "instagram",
  });
  assert.deepEqual(result.accreditations, ["Foto A"]);
  assert.deepEqual(result.warnings, ["accreditation required if set"]);
  assert.equal(evaluateRights({
    assets: [{ assetId: "as_1", decision: view() }], now: NOW, use: "instagram",
  }).warnings.length, 0);
});

// --------------------------------------------------- repository proposals/gate

test("an import can only propose: no decision is effective until a human confirms", () => {
  const f = repoFixture({ rights: "none" });
  try {
    const assetId = f.assetIds[0] as string;
    const base = {
      scopeKind: "asset" as const,
      scopeId: assetId,
      source: "import" as const,
      rights: "cleared" as const,
      externalProcessing: "allowed" as const,
      instagramAllowed: true,
      aiAllowed: true,
    };
    // An external script cannot flip a decision by writing 'confirmed'.
    assert.throws(
      () => f.repo.addRightsDecision({ ...base, status: "confirmed" }),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy,
    );
    assert.throws(
      () => f.repo.addRightsDecision({ ...base, decidedBy: "script" }),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy,
    );

    const proposal = f.repo.addRightsDecision(base);
    assert.equal(proposal.status, "proposed");
    assert.deepEqual(f.repo.listRightsDecisions({ scopeKind: "asset", scopeId: assetId, status: "proposed" }).map((row) => row.id), [proposal.id]);
    assert.equal(f.repo.effectiveRights([assetId])[0]?.decision, null);
    const blocked = checkDraftOffline(f.repo, f.config, f.draftId);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.problems.some((problem) => problem.startsWith("rights_unknown")));

    const confirmed = f.repo.decideRightsProposal(proposal.id, "confirmed", "human-1");
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.decidedBy, "human-1");
    assert.equal(f.repo.effectiveRights([assetId])[0]?.decision?.rights, "cleared");
    assert.equal(checkDraftOffline(f.repo, f.config, f.draftId).ok, true);

    // A confirmed decision is immutable: no silent flip by a later script.
    assert.throws(
      () => f.repo.decideRightsProposal(proposal.id, "rejected", "script"),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.conflict,
    );
  } finally {
    f.close();
  }
});

test("rights validation rejects bad embargos; latest confirmed wins only", () => {
  const { repo, close } = freshRepo();
  try {
    for (const embargoUntil of ["2026-02-30", "nonsense", "01.02.2026"]) {
      assert.throws(
        () => repo.addRightsDecision({ scopeKind: "asset", scopeId: "as_x", source: "human", embargoUntil }),
        (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.validation,
      );
    }
    const first = repo.addRightsDecision({
      scopeKind: "asset", scopeId: "as_x", source: "human", rights: "cleared",
      externalProcessing: "allowed", instagramAllowed: true, aiAllowed: true,
      createdAt: "2026-01-01T00:00:00Z",
    });
    const second = repo.addRightsDecision({
      scopeKind: "asset", scopeId: "as_x", source: "human", rights: "denied",
      createdAt: "2026-02-01T00:00:00Z",
    });
    assert.equal(repo.effectiveRights(["as_x"])[0]?.decision?.id, second.id);
    assert.notEqual(first.id, second.id);
    repo.decideRightsProposal(repo.addRightsDecision({
      scopeKind: "asset", scopeId: "as_y", source: "import", rights: "cleared",
    }).id, "rejected", "human-1");
    assert.equal(repo.effectiveRights(["as_y"])[0]?.decision, null);
    assert.equal(repo.listRightsDecisions({ scopeKind: "asset", scopeId: "as_y", status: "proposed" }).length, 0);
  } finally {
    close();
  }
});

// ------------------------------------------------------------ pipeline / ack

test("a later denial or missing instagram flag blocks with zero graph calls", async () => {
  for (const override of [{ rights: "denied" as const }, { instagram: false }]) {
    const f = repoFixture();
    const graph = createMetaGraphMock();
    try {
      const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc" });
      grantRights(f.repo, f.assetIds, override);
      const job = await runPublishJob(created.jobId, publishDeps(f, graph));
      assert.equal(job.state, "failed");
      assert.match(job.error ?? "", /rights_(denied|instagram_not_allowed)/u);
      assert.equal(graph.calls.length, 0);
    } finally {
      f.close();
    }
  }
});

test("unknown rights refuse approval; a signed acknowledgement allows publish", async () => {
  const f = repoFixture({ rights: "none" });
  const graph = createMetaGraphMock();
  try {
    assert.throws(
      () => createApproval(f.repo, f.config, f.draftId, { accountId: "acc" }),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy &&
        /rights_unknown/u.test(error.message),
    );
    const created = createApproval(f.repo, f.config, f.draftId, { accountId: "acc", rightsAcknowledged: true });
    const approval = f.repo.getApproval(created.approvalId);
    assert.equal(approvalPayload(approval).rightsAcknowledged, true);
    assert.equal(verifyApproval(f.repo, f.config, created.approvalId).ok, true);

    const job = await runPublishJob(created.jobId, publishDeps(f, graph));
    assert.equal(job.state, "published");
    assert.ok(graph.calls.length > 0);
  } finally {
    f.close();
  }
});

test("acknowledgement never overrides a recorded denial, embargo or external block", () => {
  const cases: { options: Parameters<typeof grantRights>[2]; pattern: RegExp }[] = [
    { options: { rights: "denied" }, pattern: /rights_denied/u },
    { options: { embargoUntil: "2099-01-01" }, pattern: /rights_embargo/u },
    { options: { external: "denied" }, pattern: /rights_external_processing_denied/u },
    { options: { instagram: false }, pattern: /rights_instagram_not_allowed/u },
  ];
  for (const item of cases) {
    const f = repoFixture({ rights: "none" });
    try {
      grantRights(f.repo, f.assetIds, item.options);
      assert.throws(
        () => createApproval(f.repo, f.config, f.draftId, { accountId: "acc", rightsAcknowledged: true }),
        (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy &&
          item.pattern.test(error.message),
      );
    } finally {
      f.close();
    }
  }
});

test("checkDraftOffline reports rights blockers and export refuses them", () => {
  const f = repoFixture({ rights: "none" });
  try {
    const check = checkDraftOffline(f.repo, f.config, f.draftId);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => /^rights_unknown/u.test(problem)));
    assert.throws(
      () => exportDraft(f.repo, f.config, f.draftId),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy,
    );
  } finally {
    f.close();
  }
});

// ------------------------------------------------------------------- consent

test("consent: --yes persists, a stored grant is sticky, revoke throws again", async () => {
  const { repo, close } = freshRepo();
  try {
    await assert.rejects(
      () => requireConsent(repo, "start_tunnel"),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy &&
        /operator consent required for start_tunnel/u.test(error.message),
    );
    await requireConsent(repo, "start_tunnel", { confirmed: true });
    assert.equal(repo.getSetting("consent.start_tunnel", false), true);
    await requireConsent(repo, "start_tunnel"); // no prompt needed any more
    revokeConsent(repo, "start_tunnel");
    await assert.rejects(() => requireConsent(repo, "start_tunnel"), (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy);
  } finally {
    close();
  }
});

test("consent: interactive yes persists and no throws", async () => {
  const { repo, close } = freshRepo();
  try {
    await requireConsent(repo, "first_external_transfer", {
      interactive: true,
      ask: async (question) => {
        assert.match(question, /first_external_transfer/u);
        return true;
      },
    });
    assert.equal(repo.getSetting("consent.first_external_transfer", false), true);
    await assert.rejects(
      () => requireConsent(repo, "link_meta_account", { interactive: true, ask: async () => false }),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.policy,
    );
    assert.equal(repo.getSetting("consent.link_meta_account", false), false);
  } finally {
    close();
  }
});

test("consent: all six actions are enumerable and unknown actions are refused", async () => {
  const { repo, close } = freshRepo();
  try {
    assert.deepEqual(listConsent(repo).map((state) => state.action), [...CONSENT_ACTIONS]);
    grantConsent(repo, "mount_source");
    assert.equal(listConsent(repo).find((state) => state.action === "mount_source")?.granted, true);
    await assert.rejects(
      () => requireConsent(repo, "not_an_action"),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.validation,
    );
  } finally {
    close();
  }
});

test("CLI consent list/grant/revoke persist in the private settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-consent-cli-"));
  try {
    const dataDir = join(dir, "data");
    const listed = await run(process.execPath, ["src/cli.ts", "consent", "list", "--data-dir", dataDir, "--json"]);
    const states = JSON.parse(listed.stdout) as { action: string; granted: boolean }[];
    assert.deepEqual(states.map((state) => state.action), [...CONSENT_ACTIONS]);
    assert.equal(states.every((state) => state.granted === false), true);

    const granted = await run(process.execPath, ["src/cli.ts", "consent", "grant", "change_os_permissions", "--data-dir", dataDir]);
    assert.equal(granted.stdout.trim(), "change_os_permissions  granted");
    const again = await run(process.execPath, ["src/cli.ts", "consent", "list", "--data-dir", dataDir, "--json"]);
    assert.deepEqual(JSON.parse(again.stdout), states.map((state) => ({
      ...state, granted: state.action === "change_os_permissions",
    })));

    await run(process.execPath, ["src/cli.ts", "consent", "revoke", "change_os_permissions", "--data-dir", dataDir]);
    const revoked = await run(process.execPath, ["src/cli.ts", "consent", "list", "--data-dir", dataDir, "--json"]);
    assert.deepEqual(JSON.parse(revoked.stdout), states);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
