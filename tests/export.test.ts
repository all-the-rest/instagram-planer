import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import {
  checkDraftOffline, DEFAULT_PUBLISH_LIMITS, exportDraft, simulateDraft,
  type AltTextEntry, type ExportManifest, type ExportResult,
} from "../src/export/offline.ts";
import { inspectJpeg } from "../src/ingest/jpeg.ts";
import type { Classification } from "../src/policy/contract.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository, type DraftFormat } from "../src/store/repository.ts";
import { grantRights } from "./harness/fixtures.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

const run = promisify(execFile);

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args]);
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
  close: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-"));
  const db = openDatabase(":memory:");
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  return {
    repo: new Repository(db),
    config,
    dir,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function putDerivative(config: AppConfig, assetId: string, bytes: Buffer<ArrayBufferLike>): void {
  const assetDir = join(config.mediaDir, assetId);
  mkdirSync(assetDir, { recursive: true });
  writeFileSync(join(assetDir, "derivative.jpg"), bytes);
}

interface SeedOptions {
  format?: DraftFormat;
  caption?: string;
  classification?: Classification;
  altTexts?: string[];
  bytes?: Buffer<ArrayBufferLike>;
  writeDerivative?: boolean;
  rights?: "cleared" | "none";
}

function seedDraft(f: Fixture, options: SeedOptions = {}): { draftId: string; assetIds: string[] } {
  const classification = options.classification ?? "green";
  const draft = f.repo.createDraft({
    format: options.format ?? "feed",
    sourceKind: "folder",
    caption: options.caption ?? "Ein schöner Abend.",
    timezone: "Europe/Vienna",
  });
  const altTexts = options.altTexts ?? ["Alternativtext"];
  const bytes = options.bytes ?? jpegFixture();
  const assetIds = altTexts.map((altText, index) => {
    const assetId = f.repo.registerAsset({ classification, contentHash: `hash-${index}` });
    f.repo.addDraftImage(draft.id, assetId, { altText });
    if (options.writeDerivative !== false) putDerivative(f.config, assetId, bytes);
    return assetId;
  });
  if (options.rights !== "none") grantRights(f.repo, assetIds);
  return { draftId: draft.id, assetIds };
}

test("default-created green draft passes the offline check and exports", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f);
    // createDraft leaves policy_state at the schema default; no backdoor write.
    assert.equal(f.repo.getDraft(draftId).policyState, "unknown");
    const result = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
    assert.ok(result.warnings.some((warning) => /sRGB not verifiable locally/u.test(warning)));
    assert.ok(result.warnings.some((warning) => /policy state not computed yet; asset-derived state used: green/u.test(warning)));
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0]?.width, 1440);
    assert.equal(result.images[0]?.height, 960);
    assert.ok((result.images[0]?.aspect ?? 0) > 1.49);
    const exported = exportDraft(f.repo, f.config, draftId);
    assert.equal(existsSync(join(exported.dir, "001.jpg")), true);
  } finally {
    f.close();
  }
});

test("configurable width limit rejects a width the default accepts", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f, { bytes: jpegFixture({ width: 1200, height: 1500 }) });
    assert.equal(checkDraftOffline(f.repo, f.config, draftId).ok, true);
    const stricter = { ...DEFAULT_PUBLISH_LIMITS, widthMax: 1000 };
    const result = checkDraftOffline(f.repo, f.config, draftId, stricter);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((problem) => /width 1200 outside 320-1000 px/u.test(problem)));
    assert.throws(() => exportDraft(f.repo, f.config, draftId, stricter), /offline validation failed/);
  } finally {
    f.close();
  }
});

test("export writes ordered sanitized JPEGs with matching hashes and exact caption", () => {
  const f = fixture();
  try {
    const caption = "Zwei Bilder\nmit Zeilenumbruch";
    const { draftId, assetIds } = seedDraft(f, {
      format: "carousel",
      caption,
      altTexts: ["Erstes Bild", "Zweites Bild"],
      bytes: jpegFixture({ label: "GEHEIM-LABEL" }),
    });
    const result = exportDraft(f.repo, f.config, draftId);
    assert.deepEqual(result.files, ["001.jpg", "002.jpg"]);
    assert.equal(result.dir, join(f.config.exportDir, `${draftId}-r1`));
    assert.deepEqual(readdirSync(result.dir).sort(), ["001.jpg", "002.jpg", "alt-texts.json", "caption.txt", "manifest.json"]);

    const manifest = JSON.parse(readFileSync(join(result.dir, "manifest.json"), "utf8")) as ExportManifest;
    assert.equal(manifest.draftId, draftId);
    assert.equal(manifest.revision, 1);
    assert.equal(manifest.format, "carousel");
    assert.equal(manifest.caption, caption);
    assert.equal(manifest.timezone, "Europe/Vienna");
    assert.equal(readFileSync(join(result.dir, "caption.txt"), "utf8"), caption);
    assert.deepEqual(manifest.files.map((file) => file.name), ["001.jpg", "002.jpg"]);

    for (let index = 0; index < 2; index++) {
      const bytes = readFileSync(join(result.dir, result.files[index] as string));
      const info = inspectJpeg(bytes);
      assert.equal(info.hadExif, false);
      assert.equal(info.hadXmp, false);
      assert.equal(info.hadIptc, false);
      assert.equal(info.hadComment, false);
      assert.deepEqual(info.xmpLabels, []);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.files[index]?.sha256);
      assert.equal(manifest.files[index]?.width, 1440);
      assert.equal(manifest.files[index]?.height, 960);
      assert.equal(bytes.includes("GEHEIM-LABEL"), false);
      assert.equal(bytes.includes("secret iptc"), false);
      assert.equal(bytes.includes("private comment"), false);
    }

    const altTexts = JSON.parse(readFileSync(join(result.dir, "alt-texts.json"), "utf8")) as AltTextEntry[];
    assert.deepEqual(altTexts.map((entry) => entry.altText), ["Erstes Bild", "Zweites Bild"]);
    assert.deepEqual(altTexts.map((entry) => entry.assetId), assetIds);
    assert.deepEqual(manifest.people, []);
    assert.equal(manifest.policy.yellow, false);
    assert.equal(manifest.policy.srgbVerified, false);
    assert.ok(manifest.policy.warnings.some((warning) => /sRGB not verifiable locally/u.test(warning)));
  } finally {
    f.close();
  }
});

test("export never leaks original names, source paths, comments or tokens", () => {
  const f = fixture();
  try {
    const sourceBytes = jpegFixture({ orientation: 6, label: "GEHEIM-LABEL" });
    const { draftId, assetIds } = seedDraft(f, { caption: "Öffentlicher Text", bytes: sourceBytes });
    const originalName = "DSCF9182-Privat.jpg";
    const absolutePath = "/Volumes/Geheim/Shoot-2026/DSCF9182.arw";
    const marker = "GEHEIM-MARKER-4711";
    const assetId = assetIds[0] as string;
    assert.equal(inspectJpeg(sourceBytes).hadExif, true);
    assert.equal(inspectJpeg(readFileSync(join(f.config.mediaDir, assetId, "derivative.jpg"))).hadExif, true);
    f.repo.db
      .prepare("UPDATE assets SET original_name = ?, relative_path = ? WHERE id = ?")
      .run(originalName, absolutePath, assetId);
    f.repo.db.prepare("UPDATE drafts SET source_ref = ? WHERE id = ?").run(absolutePath, draftId);
    f.repo.addComment({
      draftId, targetKind: "post", body: marker, author: "human", origin: "ui", sourceRevision: 1,
    });
    f.repo.addSuggestion({ draftId, baseRevision: 1, changes: { caption: marker } });

    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, true);
    assert.ok(check.warnings.some((warning) => /open comment/u.test(warning)));
    assert.ok(check.warnings.some((warning) => /suggestion/u.test(warning)));

    const exported = exportDraft(f.repo, f.config, draftId);
    const exportedInfo = inspectJpeg(readFileSync(join(exported.dir, "001.jpg")));
    assert.equal(exportedInfo.hadExif, true); // minimal orientation-only EXIF
    assert.equal(exportedInfo.orientation, 6);
    assert.equal(exportedInfo.hadXmp, false);
    assert.equal(exportedInfo.hadIptc, false);
    assert.equal(exportedInfo.hadComment, false);
    assert.deepEqual(exportedInfo.xmpLabels, []);
    const names = readdirSync(exported.dir);
    let contents = names.join("\n");
    for (const name of names) contents += readFileSync(join(exported.dir, name)).toString("latin1");
    for (const forbidden of [originalName, absolutePath, marker, "GEHEIM-LABEL", "token", "secret iptc", "private comment"]) {
      assert.equal(contents.includes(forbidden), false, `export leaked ${forbidden}`);
    }
    assert.equal(JSON.stringify(exported.manifest).includes("originalName"), false);
    assert.equal(JSON.stringify(exported.manifest).includes("sourceRef"), false);
  } finally {
    f.close();
  }
});

function assertBlocked(options: SeedOptions, pattern: RegExp): void {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f, options);
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => pattern.test(problem)), `problems: ${check.problems.join("; ")}`);
    assert.throws(
      () => exportDraft(f.repo, f.config, draftId),
      (error: unknown) => error instanceof AppError && error.code === "policy",
    );
  } finally {
    f.close();
  }
}

test("red asset blocks check and export", () => {
  assertBlocked({ classification: "red" }, /red/);
});

test("unknown asset blocks check and export", () => {
  assertBlocked({ classification: "unknown" }, /unknown/);
});

test("missing alt text blocks check and export", () => {
  assertBlocked({ altTexts: [" "] }, /missing alt text/);
});

test("out-of-range aspect blocks check and export", () => {
  assertBlocked({ bytes: jpegFixture({ width: 2400, height: 600 }) }, /aspect/);
});

test("widths outside 320-1440 px block check and export; 800 px passes", () => {
  assertBlocked({ bytes: jpegFixture({ width: 1600, height: 900 }) }, /width 1600 outside 320-1440 px/);
  assertBlocked({ bytes: jpegFixture({ width: 300, height: 300 }) }, /width 300 outside 320-1440 px/);
  const f = fixture();
  try {
    const { draftId } = seedDraft(f, { bytes: jpegFixture({ width: 800, height: 600 }) });
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, true);
    assert.equal(check.problems.length, 0);
    assert.equal(exportDraft(f.repo, f.config, draftId).files.length, 1);
  } finally {
    f.close();
  }
});

test("draft policyState red blocks check and export", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f);
    f.repo.updateDraft(draftId, 1, { policyState: "red" });
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => /policy state red blocks/u.test(problem)));
    assert.throws(
      () => exportDraft(f.repo, f.config, draftId),
      (error: unknown) => error instanceof AppError && error.code === "policy",
    );
  } finally {
    f.close();
  }
});

test("draft policyState unknown only warns and still exports", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f);
    assert.equal(f.repo.getDraft(draftId).policyState, "unknown");
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, true);
    assert.deepEqual(check.problems, []);
    assert.ok(check.warnings.some((warning) => /policy state not computed yet; asset-derived state used: green/u.test(warning)));
    assert.equal(exportDraft(f.repo, f.config, draftId).files.length, 1);

    // An explicit patch to unknown also stays a warning, never a block.
    f.repo.updateDraft(draftId, 1, { policyState: "unknown" });
    const afterPatch = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(afterPatch.ok, true);
    assert.ok(afterPatch.warnings.some((warning) => /policy state not computed yet/u.test(warning)));
    assert.equal(exportDraft(f.repo, f.config, draftId).files.length, 1);
  } finally {
    f.close();
  }
});

test("missing derivative blocks check and export", () => {
  assertBlocked({ writeDerivative: false }, /derivative/);
});

test("format count rules and empty drafts are enforced", () => {
  assertBlocked({ altTexts: ["A", "B"] }, /expects 1-1 images/);
  const f = fixture();
  try {
    const draft = f.repo.createDraft({ format: "feed", sourceKind: "folder" });
    const check = checkDraftOffline(f.repo, f.config, draft.id);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => /no images/u.test(problem)));
  } finally {
    f.close();
  }
});

test("derivative symlink out of the media directory is rejected", () => {
  const f = fixture();
  try {
    const { draftId, assetIds } = seedDraft(f, { writeDerivative: false });
    const assetId = assetIds[0] as string;
    const outside = join(f.dir, "outside.jpg");
    writeFileSync(outside, jpegFixture());
    mkdirSync(join(f.config.mediaDir, assetId), { recursive: true });
    symlinkSync(outside, join(f.config.mediaDir, assetId, "linked.jpg"));
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((problem) => /outside media dir/u.test(problem)));
  } finally {
    f.close();
  }
});

test("yellow draft warns instead of blocking and exports confirmation flag", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f, { classification: "yellow" });
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, true);
    assert.ok(check.warnings.some((warning) => /manual confirmation/u.test(warning)));
    const exported = exportDraft(f.repo, f.config, draftId);
    assert.equal(exported.manifest.policy.yellow, true);
    assert.equal(exported.manifest.policy.yellowConfirmationRequired, true);

    f.repo.addPersonTag({ draftId, handle: "fotograf", role: "mention" });
    const withTag = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(withTag.ok, false);
    assert.ok(withTag.problems.some((problem) => /person/u.test(problem)));
  } finally {
    f.close();
  }
});

test("unconfirmed person tags warn but do not block", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f);
    f.repo.addPersonTag({ draftId, handle: "freund", role: "collaborator" });
    const check = checkDraftOffline(f.repo, f.config, draftId);
    assert.equal(check.ok, true);
    assert.ok(check.warnings.some((warning) => /unconfirmed person tag/u.test(warning)));
    const exported = exportDraft(f.repo, f.config, draftId);
    assert.deepEqual(exported.manifest.people, []);
  } finally {
    f.close();
  }
});

test("simulate shows planned handoff steps without writing files", () => {
  const f = fixture();
  try {
    const { draftId } = seedDraft(f, { format: "carousel", altTexts: ["A", "B"] });
    assert.equal(existsSync(f.config.exportDir), false);
    const simulation = simulateDraft(f.repo, f.config, draftId);
    assert.equal(simulation.imageCount, 2);
    assert.equal(simulation.yellowConfirmationRequired, false);
    assert.ok(simulation.steps.some((step) => /container/u.test(step.detail) && /planned/u.test(step.detail)));
    assert.ok(simulation.steps.some((step) => /publish/iu.test(step.detail)));
    assert.ok(simulation.steps.some((step) => /issue #18/u.test(step.detail)));
    assert.ok(simulation.steps.some((step) => /no network/u.test(step.detail)));
    assert.equal(existsSync(f.config.exportDir), false);

    const yellow = fixture();
    try {
      const seeded = seedDraft(yellow, { classification: "yellow" });
      const yellowSimulation = simulateDraft(yellow.repo, yellow.config, seeded.draftId);
      assert.equal(yellowSimulation.yellowConfirmationRequired, true);
      assert.ok(yellowSimulation.steps.some((step) => step.step === "manual-confirmation"));
      assert.equal(existsSync(yellow.config.exportDir), false);
    } finally {
      yellow.close();
    }
  } finally {
    f.close();
  }
});

test("CLI check --offline --draft missing exits not_found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-cli-"));
  try {
    const result = await cli([
      "check", "--offline", "--draft", "dr_missing", "--data-dir", join(dir, "data"), "--json",
    ]);
    assert.equal(result.code, 4);
    assert.match(result.stderr, /not_found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI export and archive link-manual work on a seeded database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-cli-"));
  try {
    const dataDir = join(dir, "data");
    const config = resolveConfig({ dataDir });
    mkdirSync(config.mediaDir, { recursive: true });
    const db = openDatabase(config.databasePath);
    db.prepare(
      "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')",
    ).run();
    const repo = new Repository(db);
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "CLI Text" });
    const assetId = repo.registerAsset({ classification: "green", contentHash: "cli" });
    repo.addDraftImage(draft.id, assetId, { altText: "CLI Alt" });
    grantRights(repo, [assetId]);
    putDerivative(config, assetId, jpegFixture());
    repo.upsertArticle({ id: "art-1", title: "Artikel" });
    repo.upsertMedia({
      id: "ig-1", accountId: "acc", mediaType: "IMAGE",
      timestampUtc: new Date().toISOString(), origin: "manual",
    });
    db.close();

    const exported = await cli(["export", "--draft", draft.id, "--data-dir", dataDir, "--json"]);
    assert.equal(exported.code, 0, exported.stderr);
    const bundle = JSON.parse(exported.stdout) as ExportResult;
    assert.equal(existsSync(join(bundle.dir, "001.jpg")), true);
    assert.equal(existsSync(join(bundle.dir, "manifest.json")), true);

    const linked = await cli([
      "archive", "link-manual", "--article", "art-1", "--media", "ig-1", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(linked.code, 0, linked.stderr);
    assert.deepEqual(JSON.parse(linked.stdout), { linked: true, evidence: "manual", verifiedPublished: false });
    const again = await cli([
      "archive", "link-manual", "--article", "art-1", "--media", "ig-1", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(again.code, 0, again.stderr); // manual confirmed link is idempotent

    const verify = openDatabase(config.databasePath);
    const links = new Repository(verify).listLinks({ kind: "article_post", articleId: "art-1" });
    assert.equal(links.length, 1);
    assert.equal(links[0]?.evidence, "manual");
    assert.equal(links[0]?.manual, true);
    verify.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedArchiveLink(
  dataDir: string,
  link: { status: "confirmed" | "rejected"; evidence: "own_publish" | "manual"; manual: boolean },
): void {
  const db = openDatabase(join(dataDir, "planer.sqlite"));
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')",
  ).run();
  const repo = new Repository(db);
  repo.upsertArticle({ id: "art-1", title: "Artikel" });
  repo.upsertMedia({
    id: "ig-1", accountId: "acc", mediaType: "IMAGE",
    timestampUtc: new Date().toISOString(), origin: "own",
  });
  repo.upsertLink({
    kind: "article_post", articleId: "art-1", mediaId: "ig-1",
    status: link.status, evidence: link.evidence,
    evidenceLevel: link.evidence === "own_publish" ? 2 : 1, manual: link.manual,
  });
  db.close();
}

test("CLI link-manual refuses to overwrite own_publish evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-cli-"));
  try {
    const dataDir = join(dir, "data");
    seedArchiveLink(dataDir, { status: "confirmed", evidence: "own_publish", manual: false });
    const result = await cli([
      "archive", "link-manual", "--article", "art-1", "--media", "ig-1", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(result.code, 5);
    assert.match(result.stderr, /conflict/);
    const db = openDatabase(join(dataDir, "planer.sqlite"));
    const links = new Repository(db).listLinks({ kind: "article_post", articleId: "art-1" });
    assert.equal(links.length, 1);
    assert.equal(links[0]?.evidence, "own_publish");
    assert.equal(links[0]?.status, "confirmed");
    assert.equal(links[0]?.manual, false);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI link-manual reports a conflict for a rejected manual decision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-cli-"));
  try {
    const dataDir = join(dir, "data");
    seedArchiveLink(dataDir, { status: "rejected", evidence: "manual", manual: true });
    const result = await cli([
      "archive", "link-manual", "--article", "art-1", "--media", "ig-1", "--data-dir", dataDir, "--json",
    ]);
    assert.equal(result.code, 5);
    assert.match(result.stderr, /conflict/);
    const db = openDatabase(join(dataDir, "planer.sqlite"));
    const links = new Repository(db).listLinks({ kind: "article_post", articleId: "art-1" });
    assert.equal(links.length, 1);
    assert.equal(links[0]?.evidence, "manual");
    assert.equal(links[0]?.status, "rejected");
    assert.equal(links[0]?.manual, true);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI check exits with validation code when a draft has hard problems", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-export-cli-"));
  try {
    const dataDir = join(dir, "data");
    const db = openDatabase(join(dataDir, "planer.sqlite"));
    const repo = new Repository(db);
    const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
    repo.addDraftImage(draft.id, repo.registerAsset({ classification: "red" }), { altText: "Alt" });
    db.close();
    const result = await cli(["check", "--offline", "--data-dir", dataDir, "--json"]);
    assert.equal(result.code, 3);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; checked: number; problems: string[] };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.checked, 1);
    assert.ok(parsed.problems.some((problem) => /red/u.test(problem)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
