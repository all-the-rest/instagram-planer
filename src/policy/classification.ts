import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Repository } from "../store/repository.ts";

/**
 * Photo classification policy (#67, #71).
 *
 * Two independent sources are mapped per class:
 * - `filename`: the export convention, German and token-delimited (`-Rot`)
 * - `lightroomLabel`: the XMP `xmp:Label` value, English colour names (`Red`)
 *
 * A photo is classified by the strictest match across both sources; forbidden
 * wins over anonymous. The configuration lives in SQLite, not in a profile
 * JSON file, and `classificationVersion` is the policy version recorded on
 * decisions.
 */

/** Canonical Lightroom/XMP label values; Lightroom writes English colour names. */
export const LIGHTROOM_LABEL = {
  forbidden: "Red",
  anonymous: "Yellow",
} as const;

/** Filename convention markers (German, token-delimited, e.g. `motiv-Rot.jpg`). */
export const FILENAME_MARKER = {
  forbidden: "Rot",
  anonymous: "Gelb",
} as const;

export interface ClassificationClass {
  filename: string[];
  lightroomLabel: string[];
}

export interface PhotoClassificationConfig {
  forbidden: ClassificationClass;
  anonymous: ClassificationClass;
}

export const DEFAULT_CLASSIFICATION: PhotoClassificationConfig = {
  forbidden: {
    filename: [FILENAME_MARKER.forbidden, LIGHTROOM_LABEL.forbidden],
    lightroomLabel: [LIGHTROOM_LABEL.forbidden, FILENAME_MARKER.forbidden],
  },
  anonymous: {
    filename: [FILENAME_MARKER.anonymous, LIGHTROOM_LABEL.anonymous],
    lightroomLabel: [LIGHTROOM_LABEL.anonymous, FILENAME_MARKER.anonymous],
  },
};

export const CLASSIFICATION_CONFIG_KEY = "classification.config";
export const CLASSIFICATION_HOLD_UNLABELED_KEY = "classification.holdUnlabeled";

export const CLASSIFICATION_LIMITS = {
  maxMarkers: 20,
  maxMarkerLength: 100,
} as const;

/** The one validation message; it never echoes the offending value. */
export const INVALID_CLASSIFICATION_MESSAGE =
  "classification config must be { forbidden, anonymous } with non-empty " +
  "filename and lightroomLabel arrays (max 20 markers of 100 characters)";

const CLASS_KEYS = ["forbidden", "anonymous"] as const;
const SOURCE_KEYS = ["filename", "lightroomLabel"] as const;

function invalid(): AppError {
  return new AppError(ERROR_CODES.validation, INVALID_CLASSIFICATION_MESSAGE);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exactly the expected keys: no unknown, no missing ones. */
function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function parseMarkers(raw: unknown): string[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > CLASSIFICATION_LIMITS.maxMarkers
  ) {
    throw invalid();
  }
  return raw.map((entry) => {
    if (typeof entry !== "string") throw invalid();
    const marker = entry.trim();
    if (marker === "" || marker.length > CLASSIFICATION_LIMITS.maxMarkerLength) throw invalid();
    return marker;
  });
}

function parseClass(raw: unknown): ClassificationClass {
  if (!isPlainObject(raw) || !hasExactKeys(raw, SOURCE_KEYS)) throw invalid();
  return {
    filename: parseMarkers(raw["filename"]),
    lightroomLabel: parseMarkers(raw["lightroomLabel"]),
  };
}

/** Strict parser for a stored or imported classification config. */
export function parseClassification(value: unknown): PhotoClassificationConfig {
  if (!isPlainObject(value) || !hasExactKeys(value, CLASS_KEYS)) throw invalid();
  return {
    forbidden: parseClass(value["forbidden"]),
    anonymous: parseClass(value["anonymous"]),
  };
}

/** Short stable hash over the canonical config; the policy version of decisions. */
export function classificationVersion(config: PhotoClassificationConfig): string {
  const canonical = JSON.stringify([
    ["forbidden", config.forbidden.filename, config.forbidden.lightroomLabel],
    ["anonymous", config.anonymous.filename, config.anonymous.lightroomLabel],
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Format version of the eligibility policy string. It is part of every stored
 * asset version, so bumping it invalidates older decisions:
 * - 1: export-profile JSON (`1:<profile>@<version>`)
 * - 2: SQLite classification config before the #75 matcher fixes (no XMP
 *   label trim, no marker dash normalization)
 * - 3: current matcher semantics
 */
export const ELIGIBILITY_FORMAT_VERSION = 3;

/**
 * The full eligibility version stored on every asset decision:
 * `<semantics>:<classification hash>@<hold|open>`. The CLI shows both this
 * and the bare hash, so an asset's stored version can be traced back to a
 * config (`classification show`).
 */
export function eligibilityVersion(config: PhotoClassificationConfig, holdUnlabeled: boolean): string {
  return `${ELIGIBILITY_FORMAT_VERSION}:${classificationVersion(config)}@${holdUnlabeled ? "hold" : "open"}`;
}

/** The eligibility version of the currently stored settings. */
export function currentEligibilityVersion(repo: Repository): string {
  const settings = loadClassificationSettings(repo);
  return eligibilityVersion(settings.config, settings.holdUnlabeled);
}

// ------------------------------------------------------------------ settings

export interface ClassificationSettings {
  config: PhotoClassificationConfig;
  holdUnlabeled: boolean;
}

/**
 * Config and hold from ONE statement. Two separate reads could interleave
 * with a concurrent `classification set` and yield a mixed policy snapshot
 * (old config, new hold or vice versa).
 */
export function loadClassificationSettings(repo: Repository): ClassificationSettings {
  const rows = repo.db
    .prepare("SELECT key, value_json FROM settings WHERE key IN (?, ?)")
    .all(CLASSIFICATION_CONFIG_KEY, CLASSIFICATION_HOLD_UNLABELED_KEY) as Record<string, unknown>[];
  let configRaw: unknown = null;
  let holdRaw: unknown = null;
  for (const row of rows) {
    const key = String(row["key"]);
    let value: unknown;
    try {
      value = JSON.parse(String(row["value_json"]));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Corrupted JSON: the config is a validation error, the hold stays closed.
      if (key === CLASSIFICATION_CONFIG_KEY) throw invalid();
      continue;
    }
    if (key === CLASSIFICATION_CONFIG_KEY) configRaw = value;
    else holdRaw = value;
  }
  const config = configRaw === null ? parseClassification(DEFAULT_CLASSIFICATION) : parseClassification(configRaw);
  // Only an explicit stored `false` opens the hold.
  return { config, holdUnlabeled: holdRaw !== false };
}

/** Stored config, or the defaults while the setting is unset. */
export function loadClassification(repo: Repository): PhotoClassificationConfig {
  let stored: unknown;
  try {
    stored = repo.getSetting<unknown>(CLASSIFICATION_CONFIG_KEY, null);
  } catch (error) {
    // Corrupted JSON in the settings row is a validation problem, not a crash.
    if (error instanceof SyntaxError) throw invalid();
    throw error;
  }
  return stored === null ? parseClassification(DEFAULT_CLASSIFICATION) : parseClassification(stored);
}

/** Validate first, then persist; an invalid config never reaches the DB. */
export function saveClassification(repo: Repository, config: PhotoClassificationConfig): PhotoClassificationConfig {
  const parsed = parseClassification(config);
  repo.setSetting(CLASSIFICATION_CONFIG_KEY, parsed);
  return parsed;
}

/**
 * Whether an otherwise unmarked photo stays `unknown`. Defaults to `true`
 * (fail closed); only an explicit stored `false` opens the path to `green`.
 */
export function loadHoldUnlabeled(repo: Repository): boolean {
  try {
    return repo.getSetting<unknown>(CLASSIFICATION_HOLD_UNLABELED_KEY, true) !== false;
  } catch (error) {
    // An unreadable setting stays fail-closed; other DB errors still surface.
    if (error instanceof SyntaxError) return true;
    throw error;
  }
}

export function saveHoldUnlabeled(repo: Repository, hold: boolean): void {
  repo.setSetting(CLASSIFICATION_HOLD_UNLABELED_KEY, hold);
}

/**
 * Restore both settings atomically: a crash between the two writes must never
 * leave the default config combined with a weaker `hold off`.
 */
export function resetClassification(repo: Repository): {
  config: PhotoClassificationConfig;
  holdUnlabeled: boolean;
} {
  return repo.transaction(() => {
    const config = saveClassification(repo, DEFAULT_CLASSIFICATION);
    saveHoldUnlabeled(repo, true);
    return { config, holdUnlabeled: true };
  });
}

// ----------------------------------------------------------------- document

export interface ClassificationDocument {
  config: PhotoClassificationConfig;
  /** Present only when the document carried the hold setting. */
  holdUnlabeled?: boolean;
}

const DOCUMENT_KEYS = new Set(["forbidden", "anonymous", "holdUnlabeled", "version", "policyVersion"]);

/**
 * Parse a `classification show --json` document for `classification set`.
 * The display-only version fields are verified, never trusted: a file edited
 * without updating them is refused instead of stored with a misleading
 * version. `holdUnlabeled`, when present, is applied together with the config
 * in one transaction by the caller.
 */
export function parseClassificationDocument(value: unknown, currentHold: boolean): ClassificationDocument {
  if (!isPlainObject(value)) throw invalid();
  if (Object.keys(value).some((key) => !DOCUMENT_KEYS.has(key))) throw invalid();
  const config = parseClassification({
    forbidden: value["forbidden"],
    anonymous: value["anonymous"],
  });
  const holdRaw = value["holdUnlabeled"];
  if (holdRaw !== undefined && typeof holdRaw !== "boolean") throw invalid();
  const hold = holdRaw ?? currentHold;
  const version = value["version"];
  if (version !== undefined && version !== classificationVersion(config)) {
    throw new AppError(
      ERROR_CODES.validation,
      "classification file version does not match its config; re-run classification show",
    );
  }
  const policyVersion = value["policyVersion"];
  if (policyVersion !== undefined && policyVersion !== eligibilityVersion(config, hold)) {
    throw new AppError(
      ERROR_CODES.validation,
      "classification file policyVersion does not match its config and hold setting; re-run classification show",
    );
  }
  return holdRaw === undefined ? { config } : { config, holdUnlabeled: holdRaw };
}
