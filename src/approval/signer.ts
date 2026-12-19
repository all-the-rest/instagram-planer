import { createHash, createPublicKey, verify } from "node:crypto";
/**
 * Platform-neutral approval signing boundary.
 *
 * Approval is a private host action. Every signer is loaded through this one
 * interface so an OS-backed signer can replace the file key without touching
 * the canonical payload or the publish-time re-verification: publishing only
 * needs the public key, never the signing secret.
 *
 * Increments (see docs/decisions.md):
 * 1. this interface + the file key (host-file boundary, no user presence);
 * 2. the macOS Keychain-confirmed signer (`keychain-prompt`: the OS dialog
 *    authorizes each key load), plus Secure Enclave/Touch ID (needs an Apple
 *    Developer provisioning profile), Linux Secret Service and Windows DPAPI
 *    backends, each failing closed when the OS store is unavailable.
 */
/**
 * Stored signer prefixes. `local-key` is the legacy file-key id: it must keep
 * verifying existing approvals, so new kinds are additive only. The array is
 * the single source of truth; the union is derived from it.
 */
const SIGNER_KINDS = ["local-key", "keychain-secure-enclave", "keychain-prompt", "secret-service", "dpapi"] as const;

export type SignerKind = (typeof SIGNER_KINDS)[number];

export interface SignerCapabilities {
  /**
   * The OS authorizes access to the key: a confirmation before the key is
   * loaded (macOS `keychain-prompt`), or per signature where the hardware
   * proves presence (Secure Enclave/Touch ID).
   */
  userPresence: boolean;
  /** The private key can leave its store (false = non-exportable). */
  exportable: boolean;
}

export interface ApprovalSigner {
  readonly kind: SignerKind;
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  readonly capabilities: SignerCapabilities;
  /** `kind:fingerprint`, stored verbatim with the approval. */
  readonly label: string;
  /**
   * Base64 signature over the exact UTF-8 payload bytes, in the key's
   * algorithm: Ed25519 (raw) for the file key, ECDSA P-256 (DER) for a
   * Secure-Enclave-backed key.
   */
  sign(payloadJson: string): string;
}

/** Short stable identifier of the public key; safe to store and display. */
export function fingerprintOfPublicKey(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/**
 * Signature check with an explicitly supplied public key (PEM). The key type
 * decides the scheme, so an OS-backed P-256 signer verifies with the same
 * archived-public-key path as the Ed25519 file key. Anything else fails
 * closed.
 */
export function verifyWithPublicKey(payloadJson: string, signature: string, publicKeyPem: string): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    const data = Buffer.from(payloadJson, "utf8");
    const bytes = Buffer.from(signature, "base64");
    if (key.asymmetricKeyType === "ed25519") return verify(null, data, key, bytes);
    if (key.asymmetricKeyType === "ec") return verify("sha256", data, key, bytes);
    return false;
  } catch {
    return false;
  }
}

export function signerLabel(kind: SignerKind, fingerprint: string): string {
  return `${kind}:${fingerprint}`;
}

/**
 * A stored signer label matches when its kind is known and its fingerprint is
 * the verifying key's. An unknown kind never matches (fail closed).
 */
export function signerMatches(stored: string, fingerprint: string): boolean {
  const separator = stored.indexOf(":");
  if (separator <= 0) return false;
  const kind = stored.slice(0, separator);
  return (SIGNER_KINDS as readonly string[]).includes(kind) && stored.slice(separator + 1) === fingerprint;
}
