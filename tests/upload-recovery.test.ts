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
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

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
