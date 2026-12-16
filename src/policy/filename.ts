/**
 * Filename screening runs before any metadata read, decoding, hashing,
 * thumbnailing or model call. It is deliberately conservative:
 *
 * - case-insensitive,
 * - Unicode NFKC-normalized,
 * - all hyphen/dash variants normalized,
 * - the full basename including suffixes and multiple extensions is checked,
 * - the marker is a token delimited by non-alphanumerics, so `motiv-ROT-02.jpg`
 *   matches but `Brot.jpg` does not.
 */

const DASH_VARIANTS = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g;

export function normalizeFilename(filename: string): string {
  return filename.normalize("NFKC").toLowerCase().replace(DASH_VARIANTS, "-");
}

/** True when `marker` appears as its own token anywhere in the name. */
export function hasNameMarker(filename: string, marker: string): boolean {
  const normalized = normalizeFilename(filename);
  const token = marker.normalize("NFKC").toLowerCase();
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, "u").test(normalized);
}

/** Filename-level red check: blocks no matter what metadata would say. */
export function isRedName(filename: string): boolean {
  return hasNameMarker(filename, "rot") || hasNameMarker(filename, "red");
}

/** Filename-level yellow check (only evaluated after red). */
export function isYellowName(filename: string): boolean {
  return hasNameMarker(filename, "gelb") || hasNameMarker(filename, "yellow");
}
