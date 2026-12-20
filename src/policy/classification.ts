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

// ------------------------------------------------------------------ settings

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
