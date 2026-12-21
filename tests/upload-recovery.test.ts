import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Classification, EligibilityPlugin } from "../src/policy/contract.ts";
import { revalidateAsset, revalidationAllowsPublish, type RevalidateOutcome } from "../src/ingest/ingest.ts";
import { sanitizeJpeg } from "../src/ingest/jpeg.ts";
import { repairUploads } from "../src/ingest/upload-derivative.ts";
import { evaluatePublishGate } from "../src/policy/gate.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { jpegFixture, testClassification } from "./helpers/jpeg.ts";

/**
 * Upload recovery (#70, finding N1): a held upload may come back from history,
 * but never weaker than what the plugin decides right now.
 */

interface UploadFixture {
  dir: string;
  db: ReturnType<typeof openDatabase>;
  repo: Repository;
  mediaDir: string;
  assetId: string;
  volumeId: string;
  contentHash: string;
  derivativePath: string;
  cleanup: () => void;
}

/** One upload asset with an intact derivative and a green history entry. */
function setupUpload(): UploadFixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-upload-recovery-"));
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const mediaDir = join(dir, "media");
  const assetId = "as_recovery";
  const sanitized = sanitizeJpeg(jpegFixture()).data;
  const contentHash = createHash("sha256").update(sanitized).digest("hex");
  const derivativeDir = join(mediaDir, assetId);
  mkdirSync(derivativeDir, { recursive: true });
  const derivativePath = join(derivativeDir, `${contentHash}.jpg`);
  writeFileSync(derivativePath, sanitized);
  const volumeId = repo.ensureVolume({ label: "Upload", identity: `upload:${dir}`, kind: "other" });
  repo.registerAsset({
    id: assetId,
    sourceVolumeId: volumeId,
    relativePath: null,
    originalName: "szene.jpg",
    contentHash,
    classification: "green",
    classificationReason: "no_labels",
    classificationVersion: "test:1",
  });
  hold({ repo, assetId, volumeId, contentHash });
  return {
    dir,
    db,
    repo,
    mediaDir,
    assetId,
    volumeId,
    contentHash,
    derivativePath,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function hold(s: Pick<UploadFixture, "repo" | "assetId" | "volumeId" | "contentHash">): void {
  s.repo.registerAsset({
    id: s.assetId,
    sourceVolumeId: s.volumeId,
    relativePath: null,
    originalName: "szene.jpg",
    contentHash: s.contentHash,
    classification: "unknown",
    classificationReason: "held_for_test",
    classificationVersion: "test:1",
  });
}

/** Re-register the fixture as an accepted (green) upload. */
function accept(s: Pick<UploadFixture, "repo" | "assetId" | "volumeId" | "contentHash">): void {
  s.repo.registerAsset({
    id: s.assetId,
    sourceVolumeId: s.volumeId,
    relativePath: null,
    originalName: "szene.jpg",
    contentHash: s.contentHash,
    classification: "green",
    classificationReason: "no_labels",
    classificationVersion: "test:1",
  });
}

/** Append a non-hold history entry for exactly the archived bytes. */
function seedHistory(
  s: UploadFixture,
  classification: Exclude<Classification, "unknown">,
  reason: string,
  version = "history:1",
): void {
  s.repo.registerAsset({
    id: s.assetId,
    sourceVolumeId: s.volumeId,
    relativePath: null,
    originalName: "szene.jpg",
    contentHash: s.contentHash,
    classification,
    classificationReason: reason,
    classificationVersion: version,
  });
}

function fixedPlugin(classification: Classification, reasonCode = `stub_${classification}`, policyVersion = "stub:1"): EligibilityPlugin {
  return {
    id: "fixed",
    version: "1",
    evaluate: (candidate) => ({
      assetId: candidate.assetId,
      classification,
      reasonCode,
      policyVersion,
      pluginId: "fixed",
    }),
  };
}

function revalidate(s: UploadFixture, plugin: EligibilityPlugin) {
  return revalidateAsset(
    { repo: s.repo, plugin, mediaDir: s.mediaDir },
    { assetId: s.assetId, volumeRoot: join(s.dir, "not-mounted") },
  );
}

// ------------------------------------------------------------ recovery floor

test("a current yellow decision is never downgraded to a historical green", () => {
  const s = setupUpload();
  try {
    const outcome = revalidate(s, fixedPlugin("yellow"));
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "yellow");
    assert.equal(outcome.reasonCode, "stub_yellow");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "yellow");
    assert.equal(asset.classificationReason, "stub_yellow");
    assert.equal(asset.classificationVersion, "stub:1");
  } finally {
    s.cleanup();
  }
});

test("a current unknown decision stays a hold instead of a historical green", () => {
  const s = setupUpload();
  try {
    const outcome = revalidate(s, fixedPlugin("unknown"));
    assert.equal(outcome.status, "held");
    assert.equal(outcome.classification, "unknown");
    assert.equal(outcome.reasonCode, "stub_unknown");
    assert.equal(s.repo.getAsset(s.assetId).classification, "unknown");
  } finally {
    s.cleanup();
  }
});

test("a stricter historical yellow is restored over a current green", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "yellow", "historical_yellow");
    hold(s);
    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "yellow");
    assert.equal(outcome.reasonCode, "historical_yellow");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "yellow");
    assert.equal(asset.classificationReason, "historical_yellow");
    assert.equal(asset.classificationVersion, "history:1");
  } finally {
    s.cleanup();
  }
});

test("a current red decision stays red despite a historical green", () => {
  const s = setupUpload();
  try {
    const outcome = revalidate(s, fixedPlugin("red"));
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.reasonCode, "stub_red");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "red");
    assert.equal(asset.classificationReason, "stub_red");
  } finally {
    s.cleanup();
  }
});

test("a historical red is restored over a current green", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "red", "historical_red");
    hold(s);
    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.reasonCode, "historical_red");
    assert.equal(s.repo.getAsset(s.assetId).classification, "red");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ ties
// On equal strictness the current decision wins, so the stored reason and
// policy version always describe the classification that was actually set.

test("a yellow tie keeps the current decision, not the stored one", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "yellow", "historical_yellow", "history:1");
    hold(s);
    const outcome = revalidate(s, fixedPlugin("yellow", "current_yellow", "stub:2"));
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "yellow");
    assert.equal(outcome.reasonCode, "current_yellow");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classificationReason, "current_yellow");
    assert.equal(asset.classificationVersion, "stub:2", "the current policy version wins over the stored one");
  } finally {
    s.cleanup();
  }
});

test("a green tie refreshes the stored policy version", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "green", "historical_green", "history:1");
    hold(s);
    const outcome = revalidate(s, fixedPlugin("green", "current_green", "stub:2"));
    assert.equal(outcome.classification, "green");
    assert.equal(outcome.reasonCode, "current_green");
    assert.equal(s.repo.getAsset(s.assetId).classificationVersion, "stub:2");
  } finally {
    s.cleanup();
  }
});

test("a red tie keeps the current red reason", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "red", "historical_red", "history:1");
    hold(s);
    const outcome = revalidate(s, fixedPlugin("red", "current_red", "stub:2"));
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.reasonCode, "current_red");
    assert.equal(s.repo.getAsset(s.assetId).classificationVersion, "stub:2");
  } finally {
    s.cleanup();
  }
});

test("a restored history entry without a reason is not called derivative_unchanged", () => {
  const s = setupUpload();
  try {
    // A stricter historical yellow whose legacy row carries no reason.
    s.repo.registerAsset({
      id: s.assetId,
      sourceVolumeId: s.volumeId,
      relativePath: null,
      originalName: "szene.jpg",
      contentHash: s.contentHash,
      classification: "yellow",
      classificationVersion: "history:1",
    });
    hold(s);
    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.classification, "yellow");
    assert.equal(outcome.reasonCode, "history_restored");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------ current policy (#78)

test("a stricter policy re-checks an accepted upload by its stored name", () => {
  const s = setupUpload();
  try {
    accept(s);
    const stricter = {
      ...testClassification,
      forbidden: { ...testClassification.forbidden, filename: ["szene"] },
    };
    const outcome = revalidate(s, new ReferenceProtectPlugin(stricter, false));
    assert.equal(outcome.status, "reclassified");
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.reasonCode, "filename_forbidden");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "red");
    assert.equal(asset.classificationReason, "filename_forbidden");
  } finally {
    s.cleanup();
  }
});

test("an unmarked accepted upload stays accepted under the default hold", () => {
  const s = setupUpload();
  try {
    accept(s);
    // A full plugin decision would now be unknown (unlabeled_held); the
    // red-only re-check must not hold an otherwise unchanged upload.
    const plugin = new ReferenceProtectPlugin(testClassification, true);
    const outcome = revalidate(s, plugin);
    assert.equal(outcome.status, "unchanged");
    assert.equal(outcome.classification, "green");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "green");
    assert.equal(asset.classificationVersion, plugin.version, "the current version is stored without a hold");
  } finally {
    s.cleanup();
  }
});

test("a yellow re-check is ignored for an accepted upload", () => {
  const s = setupUpload();
  try {
    accept(s);
    const anonymous = {
      ...testClassification,
      anonymous: { ...testClassification.anonymous, filename: ["szene"] },
    };
    const plugin = new ReferenceProtectPlugin(anonymous, false);
    const outcome = revalidate(s, plugin);
    assert.equal(outcome.status, "unchanged");
    assert.equal(outcome.classification, "green", "only red acts on an accepted upload");
    const asset = s.repo.getAsset(s.assetId);
    assert.equal(asset.classification, "green");
    assert.equal(asset.classificationVersion, plugin.version, "the version is refreshed");
  } finally {
    s.cleanup();
  }
});

test("a revalidated upload no longer leaves the gate stale after a policy change", () => {
  const s = setupUpload();
  try {
    accept(s);
    const draft = s.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Abend" });
    s.repo.addDraftImage(draft.id, s.assetId, { altText: "" });
    // A policy change without a new forbidden marker: the upload stays green.
    const changed = {
      ...testClassification,
      forbidden: { ...testClassification.forbidden, lightroomLabel: ["Red"] },
    };
    const plugin = new ReferenceProtectPlugin(changed, false);
    const gateFor = () => {
      const assets = s.repo.draftPolicyAssets(draft.id);
      const expectedVersions: Record<string, string> = {};
      for (const asset of assets) expectedVersions[asset.assetId] = plugin.version;
      return evaluatePublishGate({
        decisions: assets.map((asset) => ({
          assetId: asset.assetId,
          classification: asset.classification as Classification,
          reasonCode: "approved-asset",
          policyVersion: s.repo.getAsset(asset.assetId).classificationVersion ?? "unknown",
          pluginId: "trusted-checker",
        })),
        expectedVersions,
        post: { draftId: draft.id, revision: draft.revision, caption: draft.caption, altTexts: [], personTags: [] },
      });
    };

    const before = gateFor();
    assert.equal(before.allowed, false);
    assert.ok(before.blockers.some((blocker) => blocker.code === "stale_policy"), "the old asset version is stale");

    revalidate(s, plugin);

    const after = gateFor();
    assert.equal(after.allowed, true);
    assert.equal(after.blockers.some((blocker) => blocker.code === "stale_policy"), false);
  } finally {
    s.cleanup();
  }
});

test("a failing plugin holds an accepted upload instead of passing it", () => {
  const s = setupUpload();
  try {
    accept(s);
    const broken: EligibilityPlugin = {
      id: "broken",
      version: "1",
      evaluate: () => {
        throw new Error("plugin failed");
      },
    };
    const outcome = revalidate(s, broken);
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "policy_unavailable");
    assert.equal(s.repo.getAsset(s.assetId).classification, "unknown");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------- derivative integrity

test("an intact derivative never reports a red upload as unchanged", () => {
  const s = setupUpload();
  try {
    seedHistory(s, "red", "metadata_forbidden", "test:1");
    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.status, "held");
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.reasonCode, "metadata_forbidden");
    assert.equal(s.repo.getAsset(s.assetId).classification, "red", "a red decision is never weakened");
  } finally {
    s.cleanup();
  }
});

test("only non-red, non-unknown outcomes may proceed to publish", () => {
  const outcome = (status: RevalidateOutcome["status"], classification: RevalidateOutcome["classification"]): RevalidateOutcome => ({
    assetId: "as_x",
    status,
    classification,
    reasonCode: "test",
    derivativeRevoked: false,
  });
  assert.equal(revalidationAllowsPublish(outcome("unchanged", "green")), true);
  assert.equal(revalidationAllowsPublish(outcome("unchanged", "yellow")), true);
  assert.equal(revalidationAllowsPublish(outcome("reclassified", "green")), true);
  assert.equal(revalidationAllowsPublish(outcome("unchanged", "red")), false);
  assert.equal(revalidationAllowsPublish(outcome("held", "red")), false);
  assert.equal(revalidationAllowsPublish(outcome("held", "unknown")), false);
  assert.equal(revalidationAllowsPublish(outcome("reclassified", "yellow")), false);
});

test("a symlinked asset directory is unreadable", () => {
  const s = setupUpload();
  try {
    const realDir = join(s.mediaDir, `${s.assetId}-real`);
    renameSync(join(s.mediaDir, s.assetId), realDir);
    symlinkSync(realDir, join(s.mediaDir, s.assetId));

    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "derivative_unreadable");
    assert.equal(s.repo.getAsset(s.assetId).classification, "unknown");
  } finally {
    s.cleanup();
  }
});

test("a symlinked derivative file is unreadable", () => {
  const s = setupUpload();
  try {
    const target = join(s.dir, "outside.jpg");
    writeFileSync(target, readFileSync(s.derivativePath));
    unlinkSync(s.derivativePath);
    symlinkSync(target, s.derivativePath);

    const outcome = revalidate(s, fixedPlugin("green"));
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "derivative_unreadable");
    assert.equal(s.repo.getAsset(s.assetId).classification, "unknown");
  } finally {
    s.cleanup();
  }
});

// ---------------------------------------------------------------- repair CLI

test("repair-uploads skips an ambiguous derivative directory", () => {
  const s = setupUpload();
  try {
    writeFileSync(join(s.mediaDir, s.assetId, "decoy.jpg"), Buffer.from("second jpg"));
    const summary = repairUploads({ repo: s.repo, mediaDir: s.mediaDir });
    assert.equal(summary.checked, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.repaired, 0);
    assert.equal(summary.unchanged, 0);
  } finally {
    s.cleanup();
  }
});
