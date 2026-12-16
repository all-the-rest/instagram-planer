import { randomBytes, randomUUID } from "node:crypto";

/**
 * Internal record IDs are UUIDs. They are stable but never used as public
 * media or tunnel identifiers.
 */
export function newId(): string {
  return randomUUID();
}

/** Short prefixed ID for human-readable internal references. */
export function newPrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * Opaque public identifier: 32 random bytes, base64url encoded. Used for
 * media served over the temporary tunnel and other agent-visible references
 * where no filename, slug or person name may appear.
 */
export function newOpaqueId(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
