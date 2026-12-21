import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  CLASSIFICATION_CONFIG_KEY,
  CLASSIFICATION_HOLD_UNLABELED_KEY,
  classificationVersion,
  currentEligibilityVersion,
  DEFAULT_CLASSIFICATION,
  ELIGIBILITY_FORMAT_VERSION,
  eligibilityVersion,
  INVALID_CLASSIFICATION_MESSAGE,
  LIGHTROOM_LABEL,
  loadClassification,
  loadHoldUnlabeled,
  parseClassification,
  parseClassificationDocument,
  resetClassification,
  saveClassification,
  saveHoldUnlabeled,
  type PhotoClassificationConfig,
} from "../src/policy/classification.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { AppError, ERROR_CODES } from "../src/core/errors.ts";

function repoFixture(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  return { repo: new Repository(db), close: () => db.close() };
}

test("the default config maps German filename markers and English XMP labels", () => {
  assert.deepEqual(DEFAULT_CLASSIFICATION, {
    forbidden: { filename: ["Rot", "Red"], lightroomLabel: ["Red", "Rot"] },
    anonymous: { filename: ["Gelb", "Yellow"], lightroomLabel: ["Yellow", "Gelb"] },
  });
  assert.equal(LIGHTROOM_LABEL.forbidden, "Red");
  assert.equal(LIGHTROOM_LABEL.anonymous, "Yellow");
  assert.deepEqual(parseClassification(DEFAULT_CLASSIFICATION), DEFAULT_CLASSIFICATION);
});

test("a valid config is parsed and markers are trimmed", () => {
  const parsed = parseClassification({
    forbidden: { filename: [" -Rot "], lightroomLabel: ["Red"] },
    anonymous: { filename: ["-Gelb"], lightroomLabel: ["Yellow"] },
  });
  assert.deepEqual(parsed.forbidden.filename, ["-Rot"]);
  assert.deepEqual(parsed.anonymous.lightroomLabel, ["Yellow"]);
});

test("invalid configs are rejected with one constant validation message", () => {
  const bad: unknown[] = [
    null,
    undefined,
    [],
    "config",
    {},
    { forbidden: { filename: ["Rot"], lightroomLabel: ["Red"] } },
    { forbidden: { filename: ["Rot"], lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] }, extra: {} },
    { forbidden: { filename: ["Rot"], lightroomLabel: ["Red"], extra: [] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: [], lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: ["Rot"], lightroomLabel: [""] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: ["   "], lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: [42], lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: ["Rot".repeat(40)], lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: { filename: Array.from({ length: 21 }, (_, index) => `rot-${index}`), lightroomLabel: ["Red"] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
    { forbidden: "Rot", anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } },
  ];
  for (const value of bad) {
    assert.throws(
      () => parseClassification(value),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === ERROR_CODES.validation &&
        error.message === INVALID_CLASSIFICATION_MESSAGE,
    );
  }
});

test("the policy version is a stable short hash and changes with the config", () => {
  const base = classificationVersion(DEFAULT_CLASSIFICATION);
  assert.match(base, /^[0-9a-f]{16}$/u);
  assert.equal(base, classificationVersion(parseClassification(DEFAULT_CLASSIFICATION)));
  const changed: PhotoClassificationConfig = {
    ...DEFAULT_CLASSIFICATION,
    anonymous: { ...DEFAULT_CLASSIFICATION.anonymous, lightroomLabel: ["Yellow"] },
  };
  assert.notEqual(base, classificationVersion(changed));
});

test("config and hold setting round-trip through SQLite", () => {
  const { repo, close } = repoFixture();
  try {
    // Unset settings: defaults and fail-closed hold.
    assert.deepEqual(loadClassification(repo), DEFAULT_CLASSIFICATION);
    assert.equal(loadHoldUnlabeled(repo), true);

    const custom: PhotoClassificationConfig = {
      forbidden: { filename: ["-Rot"], lightroomLabel: [LIGHTROOM_LABEL.forbidden] },
      anonymous: { filename: ["-Gelb"], lightroomLabel: [LIGHTROOM_LABEL.anonymous] },
    };
    saveClassification(repo, custom);
    assert.deepEqual(loadClassification(repo), custom);
    assert.deepEqual(repo.getSetting(CLASSIFICATION_CONFIG_KEY, null), custom);

    saveHoldUnlabeled(repo, false);
    assert.equal(loadHoldUnlabeled(repo), false);
    assert.equal(repo.getSetting(CLASSIFICATION_HOLD_UNLABELED_KEY, null), false);
  } finally {
    close();
  }
});

test("an invalid stored config fails as a validation error, an invalid hold stays closed", () => {
  const { repo, close } = repoFixture();
  try {
    repo.setSetting(CLASSIFICATION_CONFIG_KEY, { forbidden: { filename: ["Rot"] } });
    assert.throws(
      () => loadClassification(repo),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.validation,
    );
    repo.setSetting(CLASSIFICATION_HOLD_UNLABELED_KEY, "off");
    assert.equal(loadHoldUnlabeled(repo), true);
  } finally {
    close();
  }
});

test("saving an invalid config never reaches the database", () => {
  const { repo, close } = repoFixture();
  try {
    const invalid = { forbidden: { filename: [""], lightroomLabel: [] }, anonymous: { filename: ["Gelb"], lightroomLabel: ["Yellow"] } } as unknown as PhotoClassificationConfig;
    assert.throws(() => saveClassification(repo, invalid), AppError);
    assert.equal(repo.getSetting(CLASSIFICATION_CONFIG_KEY, null), null);
  } finally {
    close();
  }
});

test("the eligibility version embeds the classification hash and hold flag", () => {
  const hash = classificationVersion(DEFAULT_CLASSIFICATION);
  assert.equal(eligibilityVersion(DEFAULT_CLASSIFICATION, true), `${ELIGIBILITY_FORMAT_VERSION}:${hash}@hold`);
  assert.equal(eligibilityVersion(DEFAULT_CLASSIFICATION, false), `${ELIGIBILITY_FORMAT_VERSION}:${hash}@open`);
  // A matcher-semantics bump invalidates every older decision: a version with
  // an older format prefix is not the current one.
  assert.notEqual(`${ELIGIBILITY_FORMAT_VERSION - 1}:${hash}@hold`, eligibilityVersion(DEFAULT_CLASSIFICATION, true));
});

test("currentEligibilityVersion follows the stored settings", () => {
  const { repo, close } = repoFixture();
  try {
    assert.equal(currentEligibilityVersion(repo), eligibilityVersion(DEFAULT_CLASSIFICATION, true));
    saveHoldUnlabeled(repo, false);
    assert.equal(currentEligibilityVersion(repo), eligibilityVersion(DEFAULT_CLASSIFICATION, false));
  } finally {
    close();
  }
});

test("show documents round-trip through set and mismatched versions are refused", () => {
  const config: PhotoClassificationConfig = {
    forbidden: { filename: ["-Rot"], lightroomLabel: ["Red"] },
    anonymous: { filename: ["-Gelb"], lightroomLabel: ["Yellow"] },
  };
  const document = {
    ...config,
    holdUnlabeled: false,
    version: classificationVersion(config),
    policyVersion: eligibilityVersion(config, false),
  };
  assert.deepEqual(parseClassificationDocument(document, true), { config, holdUnlabeled: false });
  // Config-only documents still work and keep the current hold.
  assert.deepEqual(parseClassificationDocument(config, true), { config });
  // A stale display version is a refusal, never a silently stored wrong version.
  assert.throws(
    () => parseClassificationDocument({ ...document, version: "0".repeat(16) }, true),
    (error: unknown) => error instanceof AppError && /version does not match/u.test(error.message),
  );
  assert.throws(
    () => parseClassificationDocument({ ...document, policyVersion: "2:old@open" }, true),
    (error: unknown) => error instanceof AppError && /policyVersion does not match/u.test(error.message),
  );
  assert.throws(
    () => parseClassificationDocument({ ...document, holdUnlabeled: "off" }, true),
    (error: unknown) => error instanceof AppError && error.message === INVALID_CLASSIFICATION_MESSAGE,
  );
  assert.throws(
    () => parseClassificationDocument({ ...document, extra: true }, true),
    (error: unknown) => error instanceof AppError && error.message === INVALID_CLASSIFICATION_MESSAGE,
  );
});

test("reset writes config and hold atomically", () => {
  const { repo, close } = repoFixture();
  try {
    saveClassification(repo, {
      ...DEFAULT_CLASSIFICATION,
      forbidden: { filename: ["X"], lightroomLabel: ["Y"] },
    });
    saveHoldUnlabeled(repo, false);
    assert.deepEqual(resetClassification(repo), { config: DEFAULT_CLASSIFICATION, holdUnlabeled: true });
    assert.deepEqual(loadClassification(repo), DEFAULT_CLASSIFICATION);
    assert.equal(loadHoldUnlabeled(repo), true);
  } finally {
    close();
  }
});

test("a failing hold write rolls the reset back", () => {
  const db = openDatabase(":memory:");
  class FailingRepo extends Repository {
    override setSetting(key: string, value: unknown): void {
      if (key === CLASSIFICATION_HOLD_UNLABELED_KEY) throw new Error("disk full");
      super.setSetting(key, value);
    }
  }
  const repo = new FailingRepo(db);
  try {
    const custom: PhotoClassificationConfig = {
      ...DEFAULT_CLASSIFICATION,
      forbidden: { filename: ["X"], lightroomLabel: ["Y"] },
    };
    const insert = db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)");
    insert.run(CLASSIFICATION_CONFIG_KEY, JSON.stringify(custom), "x");
    insert.run(CLASSIFICATION_HOLD_UNLABELED_KEY, JSON.stringify(false), "x");
    assert.throws(() => resetClassification(repo), /disk full/u);
    assert.deepEqual(repo.getSetting(CLASSIFICATION_CONFIG_KEY, null), custom);
    assert.equal(repo.getSetting(CLASSIFICATION_HOLD_UNLABELED_KEY, null), false);
  } finally {
    db.close();
  }
});

test("unreadable JSON in the settings table is a validation error / stays closed", () => {
  const { repo, close } = repoFixture();
  try {
    repo.db
      .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run(CLASSIFICATION_CONFIG_KEY, "{not json", "x");
    assert.throws(
      () => loadClassification(repo),
      (error: unknown) => error instanceof AppError && error.code === ERROR_CODES.validation,
    );
    repo.db
      .prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run(CLASSIFICATION_HOLD_UNLABELED_KEY, "{not json", "x");
    assert.equal(loadHoldUnlabeled(repo), true);
  } finally {
    close();
  }
});
