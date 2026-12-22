/**
 * A stored source reference is public only when it cannot be a filesystem
 * path. Shared by the draft projection (routes) and the delivery projection;
 * both must drop private paths alike.
 */
export function publicSourceRef(value: string | null): string | null {
  if (value === null) return null;
  if (value.includes("/") || value.includes("\\") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) return null;
  return value;
}
