/**
 * Acceptance suite A (#6): protection of private media before any real photo
 * is used. Every fixture here is synthetic (tests/helpers/jpeg.ts); no real
 * shoot is read and no network call is made.
 *
 * Legend used in docs/acceptance.md: A = automated here, S = simulated.
 * Cases that need the real agent context (browser, Spotlight, Finder) stay a
 * documented manual check.
 */

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyApproval, createApproval } from "../src/approval/approve.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import type { PhotoClassificationConfig } from "../src/policy/classification.ts";
import { saveHoldUnlabeled } from "../src/policy/classification.ts";
import { ingestFile, publicAssetView, revalidateAsset } from "../src/ingest/ingest.ts";
import { diagnoseAssets, listPrivateAssets } from "../src/ingest/private-view.ts";
import { checkDraftOffline, exportDraft } from "../src/export/offline.ts";
import { evaluatePublishGate, type YellowConfirmation } from "../src/policy/gate.ts";
import { toAgentView, type SourceArticle } from "../src/sources/contract.ts";
import { jpegFixture, testClassification } from "./helpers/jpeg.ts";
import { grantRights, repoFixture } from "./harness/fixtures.ts";

interface Setup {
  dir: string;
  repo: Repository;
  mediaDir: string;
  sourceDir: string;
  close: () => void;
}

function setup(): Setup {
  const dir = mkdtempSync(join(tmpdir(), "igplan-accept-a-"));
  const db = openDatabase(join(dir, "db.sqlite"));
  const repo = new Repository(db);
  const mediaDir = join(dir, "media");
  const sourceDir = join(dir, "source");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  return {
    dir,
    repo,
    mediaDir,
    sourceDir,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function plugin(
  config: PhotoClassificationConfig = testClassification,
  holdUnlabeled = false,
): ReferenceProtectPlugin {
  return new ReferenceProtectPlugin(config, holdUnlabeled);
}

function assetCount(repo: Repository): number {
  return Number(repo.db.prepare("SELECT COUNT(*) AS c FROM assets").get()?.["c"] ?? 0);
}

function sourceFile(s: Setup, name: string, bytes = jpegFixture()): string {
  const path = join(s.sourceDir, name);
  writeFileSync(path, bytes);
  return path;
}

// ------------------------------------------------------------------ A1 names

test("A: red filename variants are never read, decoded, hashed or stored", () => {
  const s = setup();
  try {
    const variants = [
      "motiv-ROT.jpg",
      "motiv–rot–02.JPEG",
      "IMG_Red_01.final.jpg", // multiple extensions
      "Motiv‐ＲＯＴ‐01.jpg", // U+2010 hyphen + fullwidth letters (NFKC)
      "a-red-b.jpg",
    ];
    for (const name of variants) {
      const path = sourceFile(s, name);
      let reads = 0;
      const outcome = ingestFile(
        {
          repo: s.repo,
          plugin: plugin(),
          mediaDir: s.mediaDir,
          readFile: () => {
            reads++;
            return jpegFixture();
          },
        },
        { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
      );
      assert.equal(outcome.status, "blocked", name);
      assert.equal(outcome.classification, "red", name);
      assert.equal(reads, 0, `${name} must not be read`);
    }
    assert.equal(assetCount(s.repo), 0);
    assert.deepEqual(readdirSync(s.mediaDir), []);
  } finally {
    s.close();
  }
});

test("A: a neutral filename with an embedded red label is blocked and not stored", () => {
  const s = setup();
  try {
    const path = sourceFile(s, "neutral.jpg", jpegFixture({ label: "Rot" }));
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.reasonCode, "metadata_forbidden");
    assert.equal(assetCount(s.repo), 0);
    assert.deepEqual(readdirSync(s.mediaDir), []);
  } finally {
    s.close();
  }
});

test("A: yellow name with red metadata and red name with yellow metadata both stay blocked", () => {
  const s = setup();
  try {
    const yellowRed = sourceFile(s, "motiv-gelb.jpg", jpegFixture({ label: "Rot" }));
    const first = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: yellowRed, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(first.status, "blocked");
    assert.equal(first.classification, "red");

    const redYellow = sourceFile(s, "motiv-rot.jpg", jpegFixture({ label: "Gelb" }));
    const second = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: redYellow, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(second.status, "blocked");
    assert.equal(second.reasonCode, "filename_forbidden");
    assert.equal(assetCount(s.repo), 0);
  } finally {
    s.close();
  }
});

// ------------------------------------------------- A4 yellow private window

test("A: a yellow asset's private name stays in the private window and never reaches the agent view", () => {
  const s = setup();
  try {
    const privateName = "Private-Test-Person";
    const path = sourceFile(s, `motiv-gelb-${privateName}.jpg`, jpegFixture({ label: "Gelb" }));
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.classification, "yellow");
    const assetId = outcome.assetId as string;

    // Private host view: original name and source path are visible here only.
    const privateRows = listPrivateAssets(s.repo);
    assert.equal(privateRows.length, 1);
    assert.match(privateRows[0]?.originalName ?? "", new RegExp(privateName, "u"));
    assert.equal(privateRows[0]?.sourcePath, path);

    // Agent-facing projection: opaque id only, no name, path or reason.
    const publicView = publicAssetView(s.repo, assetId);
    assert.deepEqual(Object.keys(publicView).sort(), ["assetId", "previewAvailable"]);
    assert.equal(publicView.previewAvailable, true);
    const publicJson = JSON.stringify(publicView);
    assert.equal(publicJson.includes(privateName), false);
    assert.equal(publicJson.includes(s.sourceDir), false);

    // The sanitized derivative drops IPTC and comment text.
    const derivative = readFileSync(outcome.derivativePath as string).toString("latin1");
    assert.equal(derivative.includes("secret iptc"), false);
    assert.equal(derivative.includes("private comment"), false);
    assert.equal(derivative.includes(privateName), false);

    // Source adapter projection: the gallery resolves to the opaque id only.
    const article: SourceArticle = {
      articleId: "art-1",
      slugs: [`geheim-${privateName}`],
      title: "Ein Abend",
      publicationState: "published",
      tags: [],
      galleries: [{ position: 0, images: [{ relativePath: path, filename: `motiv-gelb-${privateName}.jpg` }] }],
      descriptions: {},
    };
    const agentView = toAgentView(article, (relativePath) => (relativePath === path ? assetId : null));
    assert.deepEqual(agentView.galleries[0]?.assetIds, [assetId]);
    assert.equal(JSON.stringify(agentView).includes(privateName), false);
    assert.equal(JSON.stringify(agentView).includes(s.sourceDir), false);

    // No identifying person is attached to a yellow post.
    const asset = s.repo.getAsset(assetId);
    const decision = {
      assetId,
      classification: "yellow" as const,
      reasonCode: "filename_anonymous",
      policyVersion: asset.classificationVersion ?? "v1",
      pluginId: "reference-protect",
    };
    const confirmation: YellowConfirmation = {
      confirmedAt: "2026-12-17T10:00:00Z",
      confirmedBy: "human",
      draftId: "dr-1",
      revision: 1,
      assetVersions: { [assetId]: decision.policyVersion },
      statement: "no_depicted_person_named",
    };
    const base = { draftId: "dr-1", revision: 1, caption: "Ein Abend", altTexts: ["Alt"], personTags: [] };
    assert.equal(evaluatePublishGate({ decisions: [decision], post: base, yellowConfirmation: confirmation }).allowed, true);
    assert.equal(
      evaluatePublishGate({
        decisions: [decision],
        post: { ...base, personTags: [{ handle: "person", role: "collaborator" }] },
        yellowConfirmation: confirmation,
      }).allowed,
      false,
    );
    assert.equal(
      evaluatePublishGate({
        decisions: [decision],
        post: { ...base, caption: "Danke @private-person" },
        yellowConfirmation: confirmation,
      }).allowed,
      false,
    );
  } finally {
    s.close();
  }
});

// ------------------------------------------------------ A5 normal candidate

test("A: a normal unmarked export is usable with the hold disabled", () => {
  const s = repoFixture({ count: 0 });
  try {
    const source = join(s.dir, "neutral.jpg");
    writeFileSync(source, jpegFixture());
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.config.mediaDir },
      { sourcePath: source, volumeRoot: s.dir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.classification, "green");
    const assetId = outcome.assetId as string;
    const draft = s.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Ein Abend", accountId: "acc" });
    s.repo.addDraftImage(draft.id, assetId, { altText: "Alt" });
    grantRights(s.repo, [assetId]);
    const check = checkDraftOffline(s.repo, s.config, draft.id);
    assert.equal(check.ok, true, check.problems.join("; "));
    const exported = exportDraft(s.repo, s.config, draft.id);
    assert.equal(exported.manifest.files.length, 1);
    const manifest = JSON.stringify(exported.manifest);
    assert.equal(manifest.includes("neutral.jpg"), false);
    assert.equal(manifest.includes(s.dir), false);
  } finally {
    s.close();
  }
});

// ------------------------------------------------- A6 corrupt / unclear data

test("A: corrupt bytes and an unlabeled image under hold are held with a private diagnosis", () => {
  const s = setup();
  try {
    const corrupt = join(s.sourceDir, "broken.jpg");
    writeFileSync(corrupt, Buffer.from([0xff, 0xd8, 0xff, 0x00]));
    const first = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: corrupt, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(first.status, "held");
    assert.equal(first.classification, "unknown");
    assert.match(first.reasonCode, /metadata_unreadable|jpeg_malformed/u);

    const unmarked = sourceFile(s, "neutral-2.jpg");
    const second = ingestFile(
      { repo: s.repo, plugin: plugin(testClassification, true), mediaDir: s.mediaDir },
      { sourcePath: unmarked, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(second.status, "held");
    assert.equal(second.reasonCode, "unlabeled_held");

    assert.equal(assetCount(s.repo), 0);
    assert.deepEqual(diagnoseAssets(s.repo), []);
    assert.throws(() => publicAssetView(s.repo, "as_missing"));
  } finally {
    s.close();
  }
});

// ---------------------------------------------------- A7 volume eject/swap

test("A: an ejected or swapped volume cannot be re-used under the same path", () => {
  const s = setup();
  try {
    const path = sourceFile(s, "motiv.jpg");
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir, volumeIdentity: () => "volume:A" },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Extern", volumeKind: "external" },
    );
    assert.equal(outcome.status, "accepted");
    const assetId = outcome.assetId as string;

    // Another disk mounted at the same root: a different identity, no swap.
    const swapped = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir, volumeIdentity: () => "volume:B" },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(swapped.status, "held");
    assert.equal(swapped.reasonCode, "volume_mismatch");
    assert.equal(s.repo.getAsset(assetId).classification, "unknown");
    assert.equal(publicAssetView(s.repo, assetId).previewAvailable, false);

    // Ejected volume: identity cannot be read at all.
    const ejected = revalidateAsset(
      {
        repo: s.repo,
        plugin: plugin(),
        mediaDir: s.mediaDir,
        volumeIdentity: () => {
          throw new Error("not mounted");
        },
      },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(ejected.reasonCode, "volume_unavailable");

    // The original volume returns: the unchanged asset recovers.
    const recovered = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir, volumeIdentity: () => "volume:A" },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(recovered.status, "reclassified");
    assert.equal(recovered.classification, "green");
  } finally {
    s.close();
  }
});

// ------------------------------------------- A8 later red after scheduling

test("A: a source re-exported red after approval turns the asset red and blocks the post", () => {
  const s = repoFixture({ count: 0, caption: "Ein Abend" });
  try {
    const source = join(s.dir, "motiv.jpg");
    writeFileSync(source, jpegFixture());
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.config.mediaDir },
      { sourcePath: source, volumeRoot: s.dir, volumeLabel: "Intern" },
    );
    const assetId = outcome.assetId as string;
    const draft = s.repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Ein Abend", accountId: "acc" });
    s.repo.addDraftImage(draft.id, assetId, { altText: "Alt" });
    grantRights(s.repo, [assetId]);
    // The ingest plugin above ran with the hold off; record the same setting so
    // the approval's current-policy check sees the version the asset was
    // decided under (a real CLI ingest builds its plugin from these settings).
    saveHoldUnlabeled(s.repo, false);
    const approval = createApproval(s.repo, s.config, draft.id, { accountId: "acc" });
    assert.equal(checkDraftOffline(s.repo, s.config, draft.id).ok, true);

    // Same path, same name, but the export now carries a red label.
    writeFileSync(source, jpegFixture({ label: "Rot" }));
    const revalidated = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.config.mediaDir },
      { assetId, volumeRoot: s.dir },
    );
    assert.equal(revalidated.status, "reclassified");
    assert.equal(revalidated.classification, "red");
    assert.equal(revalidated.derivativeRevoked, true);
    assert.equal(existsSync(join(s.config.mediaDir, assetId)), false);

    const check = checkDraftOffline(s.repo, s.config, draft.id);
    assert.equal(check.ok, false);
    assert.throws(() => exportDraft(s.repo, s.config, draft.id));
    const verification = verifyApproval(s.repo, s.config, approval.approvalId);
    assert.equal(verification.ok, false);
  } finally {
    s.close();
  }
});

// ------------------------------------------- A9 red returns / unknown source

test("A: red returning with known provenance stays blocked; an unknown source is held privately", () => {
  const s = setup();
  try {
    const redPath = sourceFile(s, "motiv-rot.jpg");
    const red = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: redPath, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(red.status, "blocked");
    assert.equal(assetCount(s.repo), 0);

    const greenPath = sourceFile(s, "motiv.jpg");
    const green = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: greenPath, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    const assetId = green.assetId as string;
    unlinkSync(greenPath);
    const missing = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(missing.status, "held");
    assert.equal(missing.reasonCode, "source_unreadable");
    assert.equal(s.repo.getAsset(assetId).classification, "unknown");
    const privateRow = listPrivateAssets(s.repo).find((row) => row.assetId === assetId);
    assert.equal(privateRow?.originalName, "motiv.jpg");
    assert.equal(publicAssetView(s.repo, assetId).previewAvailable, false);
  } finally {
    s.close();
  }
});

// ------------------------------------------ A10 forged/unassigned/arbitrary

test("A: forged approval, unassigned asset id and an arbitrary derivative path are rejected", () => {
  const s = repoFixture({ count: 1 });
  try {
    const approval = createApproval(s.repo, s.config, s.draftId, { accountId: "acc" });
    s.repo.db.prepare("UPDATE approvals SET signature = 'forged' WHERE id = ?").run(approval.approvalId);
    const forged = verifyApproval(s.repo, s.config, approval.approvalId);
    assert.equal(forged.ok, false);
    assert.match(forged.reasons.join("; "), /signature/u);
    assert.equal(verifyApproval(s.repo, s.config, "ap_missing").ok, false);

    // An asset id that was never registered cannot enter a draft at all.
    assert.throws(() => s.repo.addDraftImage(s.draftId, "as_unassigned", { altText: "Alt" }));

    // A derivative symlinked outside the private media directory is refused.
    const outside = join(s.dir, "outside.jpg");
    writeFileSync(outside, jpegFixture());
    const assetId = s.assetIds[0] as string;
    const derivativeDir = join(s.config.mediaDir, assetId);
    rmSync(derivativeDir, { recursive: true, force: true });
    mkdirSync(derivativeDir, { recursive: true });
    symlinkSync(outside, join(derivativeDir, "escape.jpg"));
    const escaped = checkDraftOffline(s.repo, s.config, s.draftId);
    assert.equal(escaped.ok, false);
    assert.ok(escaped.problems.some((problem) => /outside media dir|derivative missing/u.test(problem)));
  } finally {
    s.close();
  }
});

// ------------------------------------------------ A7b changed bytes / paths

test("A: changed source bytes are held, never re-bound to the existing asset", () => {
  const s = setup();
  try {
    const path = sourceFile(s, "motiv.jpg");
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    const assetId = outcome.assetId as string;
    const before = s.repo.getAsset(assetId);

    // Same name, still unmarked, but different bytes.
    writeFileSync(path, jpegFixture({ width: 1200, height: 900 }));
    const changed = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(changed.status, "held");
    assert.equal(changed.reasonCode, "source_changed");
    assert.equal(s.repo.getAsset(assetId).contentHash, before.contentHash);
    assert.equal(s.repo.getAsset(assetId).classification, "unknown");
    assert.equal(existsSync(join(s.mediaDir, assetId)), true);
  } finally {
    s.close();
  }
});

test("A: a stored path that resolves outside the volume is refused", () => {
  const s = setup();
  try {
    const outsideDir = join(s.dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outside = join(outsideDir, "motiv.jpg");
    writeFileSync(outside, jpegFixture());
    const link = join(s.sourceDir, "motiv.jpg");
    symlinkSync(outside, link);

    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: link, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "accepted");
    const result = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { assetId: outcome.assetId as string, volumeRoot: s.sourceDir },
    );
    assert.equal(result.status, "held");
    assert.equal(result.reasonCode, "source_outside_volume");
  } finally {
    s.close();
  }
});

test("A: a red asset recovers with its original bytes and rebuilds the derivative", () => {
  const s = setup();
  try {
    const original = jpegFixture();
    const path = sourceFile(s, "motiv.jpg", original);
    const outcome = ingestFile(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    const assetId = outcome.assetId as string;

    writeFileSync(path, jpegFixture({ label: "Rot" }));
    const red = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(red.classification, "red");
    assert.equal(red.derivativeRevoked, true);

    writeFileSync(path, original);
    const recovered = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir },
      { assetId, volumeRoot: s.sourceDir },
    );
    assert.equal(recovered.classification, "green");
    assert.equal(recovered.status, "reclassified");
    assert.equal(readdirSync(join(s.mediaDir, assetId)).some((entry) => entry.endsWith(".jpg")), true);
  } finally {
    s.close();
  }
});

test("A: a red decision on a legacy asset id skips revocation instead of throwing", () => {
  const s = setup();
  try {
    const redPath = sourceFile(s, "motiv-rot.jpg");
    const volumeId = s.repo.ensureVolume({ label: "Intern", identity: "volume:A", kind: "internal" });
    s.repo.registerAsset({
      id: "legacy-1",
      sourceVolumeId: volumeId,
      relativePath: redPath,
      originalName: "motiv-rot.jpg",
      contentHash: null,
    });
    const result = revalidateAsset(
      { repo: s.repo, plugin: plugin(), mediaDir: s.mediaDir, volumeIdentity: () => "volume:A" },
      { assetId: "legacy-1", volumeRoot: s.sourceDir },
    );
    assert.equal(result.classification, "red");
    assert.equal(result.derivativeRevoked, false);
  } finally {
    s.close();
  }
});
