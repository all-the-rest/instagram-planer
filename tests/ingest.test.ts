import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import { ingestFile, publicAssetView } from "../src/ingest/ingest.ts";
import { diagnoseAssets, listPrivateAssets } from "../src/ingest/private-view.ts";
import { inspectJpeg, sanitizeJpeg } from "../src/ingest/jpeg.ts";
import { jpegFixture as jpeg, testClassification } from "./helpers/jpeg.ts";

// ------------------------------------------------------------------ fixtures

function setup(): { dir: string; repo: Repository; mediaDir: string; sourceDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "igplan-ingest-"));
  const db = openDatabase(join(dir, "db.sqlite"));
  const repo = new Repository(db);
  const mediaDir = join(dir, "media");
  const sourceDir = join(dir, "source");
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  return {
    dir, repo, mediaDir, sourceDir,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- jpeg layer

test("inspectJpeg reads dimensions, orientation and XMP label", () => {
  const info = inspectJpeg(jpeg({ orientation: 6, label: "Rot" }));
  assert.equal(info.width, 1440);
  assert.equal(info.height, 960);
  assert.equal(info.orientation, 6);
  assert.deepEqual(info.xmpLabels, ["Rot"]);
  assert.equal(info.hadExif, true);
  assert.equal(info.hadXmp, true);
  assert.equal(info.hadIptc, true);
  assert.equal(info.hadComment, true);
});

test("sanitizeJpeg keeps image structure, drops private metadata and trailing previews", () => {
  const original = jpeg({ orientation: 6, label: "Rot", trailing: true });
  const result = sanitizeJpeg(original);
  const text = result.data.toString("latin1");
  assert.equal(text.includes("xmp:Label"), false);
  assert.equal(text.includes("secret iptc"), false);
  assert.equal(text.includes("private comment"), false);
  assert.equal(text.includes("EMBEDDED-PREVIEW-DATA"), false);
  assert.ok(result.removed.includes("exif"));
  assert.ok(result.removed.includes("comment"));

  const info = inspectJpeg(result.data);
  assert.equal(info.width, 1440);
  assert.equal(info.height, 960);
  assert.equal(info.orientation, 6, "orientation is preserved as a minimal EXIF tag");
  assert.deepEqual(info.xmpLabels, []);
  assert.equal(info.hadIptc, false);
  assert.equal(info.hadComment, false);
});

test("sanitizeJpeg drops EXIF entirely when orientation is upright", () => {
  const result = sanitizeJpeg(jpeg({ orientation: 1 }));
  assert.equal(inspectJpeg(result.data).hadExif, false);
});

// -------------------------------------------------------------------- ingest

test("red filename is blocked before metadata is read and nothing is written", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "motiv-Rot.jpg"), jpeg({ label: "Gelb" }));
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "motiv-Rot.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.reasonCode, "filename_forbidden");
    assert.equal(outcome.assetId, undefined);
    assert.equal(s.repo.db.prepare("SELECT COUNT(*) AS c FROM assets").get()?.["c"], 0);
  } finally {
    s.cleanup();
  }
});

test("embedded red label is blocked and not stored", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "neutral.jpg"), jpeg({ label: "RED" }));
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "neutral.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.classification, "red");
    assert.equal(s.repo.db.prepare("SELECT COUNT(*) AS c FROM assets").get()?.["c"], 0);
  } finally {
    s.cleanup();
  }
});

test("yellow asset is accepted with flag, sanitized derivative and private name only", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "neutral.jpg"), jpeg({ label: "Yellow", trailing: true }));
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "neutral.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Extern", volumeKind: "external" },
    );
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.classification, "yellow");
    assert.ok(outcome.assetId);

    const derivative = readFileSync(outcome.derivativePath as string);
    assert.equal(derivative.toString("latin1").includes("xmp:Label"), false);

    const privateRows = listPrivateAssets(s.repo);
    assert.equal(privateRows.length, 1);
    assert.equal(privateRows[0]?.originalName, "neutral.jpg");

    const publicView = JSON.stringify(publicAssetView(s.repo, outcome.assetId as string));
    assert.equal(publicView.includes("neutral.jpg"), false);
    assert.equal(publicView.includes(s.dir), false);

    const diagnosis = diagnoseAssets(s.repo);
    assert.equal(diagnosis[0]?.classification, "yellow");
  } finally {
    s.cleanup();
  }
});

test("unmarked export with the hold off is a green normal candidate", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "normal.jpg"), jpeg());
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "normal.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.classification, "green");
  } finally {
    s.cleanup();
  }
});

test("unmarked export with the hold on stays unknown and is not stored", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "normal.jpg"), jpeg());
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, true), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "normal.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "held");
    assert.equal(outcome.classification, "unknown");
    assert.equal(outcome.reasonCode, "unlabeled_held");
  } finally {
    s.cleanup();
  }
});

test("a file changed between check and copy is held", () => {
  const s = setup();
  try {
    const path = join(s.sourceDir, "normal.jpg");
    writeFileSync(path, jpeg());
    const outcome = ingestFile(
      {
        repo: s.repo,
        plugin: new ReferenceProtectPlugin(testClassification, false),
        mediaDir: s.mediaDir,
        readFile: (p) => {
          const bytes = readFileSync(p);
          appendFileSync(p, Buffer.from([0]));
          return bytes;
        },
      },
      { sourcePath: path, volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "source_changed_during_read");
  } finally {
    s.cleanup();
  }
});

test("same filename on two volumes yields two distinct assets", () => {
  const s = setup();
  try {
    const volumeA = join(s.dir, "volume-a");
    const volumeB = join(s.dir, "volume-b");
    writeFileSync(join(s.dir, "a.jpg"), jpeg());
    writeFileSync(join(s.dir, "b.jpg"), jpeg({ label: "Gelb" }));
    const options = {
      repo: s.repo,
      plugin: new ReferenceProtectPlugin(testClassification, false),
      mediaDir: s.mediaDir,
      volumeIdentity: (root: string) => `identity:${root}`,
    };
    const a = ingestFile(options, { sourcePath: join(s.dir, "a.jpg"), volumeRoot: volumeA, volumeLabel: "Intern", volumeKind: "internal" });
    const b = ingestFile(options, { sourcePath: join(s.dir, "b.jpg"), volumeRoot: volumeB, volumeLabel: "Extern", volumeKind: "external" });
    assert.notEqual(a.assetId, b.assetId);
    const volumes = s.repo.db.prepare("SELECT COUNT(*) AS c FROM source_volumes").get();
    assert.equal(volumes?.["c"], 2);
  } finally {
    s.cleanup();
  }
});

test("malformed JPEG is held, never stored", () => {
  const s = setup();
  try {
    writeFileSync(join(s.sourceDir, "broken.jpg"), Buffer.from("not a jpeg"));
    const outcome = ingestFile(
      { repo: s.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: s.mediaDir },
      { sourcePath: join(s.sourceDir, "broken.jpg"), volumeRoot: s.sourceDir, volumeLabel: "Intern" },
    );
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "jpeg_malformed");
    assert.equal(readdirSync(s.mediaDir).length, 0);
  } finally {
    s.cleanup();
  }
});
