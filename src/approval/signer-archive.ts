/**
 * On-disk retention of signer public keys, independent of any signer backend.
 *
 * Every signer archives its public half and label by fingerprint (never
 * overwritten), so switching signers keeps old approvals verifiable. The
 * helpers validate the fingerprint before it is used in a path: a label from
 * the approval row is data, not a path segment.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { fingerprintOfPublicKey, signerMatches } from "./signer.ts";

const KEYS_DIR = "keys";
const PUBLIC_FILE = "approval.pub.pem";
const LABEL_FILE = "approval.signer";

/** A fingerprint is the first 16 hex characters of the public-key digest. */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

export interface SignerMetadata {
  fingerprint: string;
  publicKeyPem: string;
  label: string;
}

function keysDir(dataDir: string): string {
  return join(dataDir, KEYS_DIR);
}

function checkedFingerprint(fingerprint: string): string {
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new AppError(ERROR_CODES.validation, "invalid signer fingerprint");
  }
  return fingerprint;
}

export function archivedPublicPath(dataDir: string, fingerprint: string): string {
  return join(keysDir(dataDir), `${checkedFingerprint(fingerprint)}.pub.pem`);
}

export function archivedLabelPath(dataDir: string, fingerprint: string): string {
  return join(keysDir(dataDir), `${checkedFingerprint(fingerprint)}.signer`);
}

/** Keep this signer's public key and label for later verification. */
export function archiveSignerPublicKey(dataDir: string, signer: SignerMetadata): void {
  mkdirSync(keysDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(archivedPublicPath(dataDir, signer.fingerprint), signer.publicKeyPem, {
    encoding: "utf8",
    mode: 0o644,
  });
  writeFileSync(archivedLabelPath(dataDir, signer.fingerprint), signer.label, {
    encoding: "utf8",
    mode: 0o644,
  });
}

/**
 * Record which signer wrote the current public key. This module owns every
 * `keys/` path: the file backend does not write the current key itself.
 */
export function recordCurrentSigner(dataDir: string, signer: SignerMetadata): void {
  mkdirSync(keysDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(join(keysDir(dataDir), PUBLIC_FILE), signer.publicKeyPem, { encoding: "utf8", mode: 0o644 });
  writeFileSync(join(keysDir(dataDir), LABEL_FILE), signer.label, { encoding: "utf8", mode: 0o644 });
}

/**
 * The signer label recorded for this verification key, or null. Only a label
 * with a known kind and the matching fingerprint is accepted.
 */
export function signerLabelForFingerprint(dataDir: string, fingerprint: string): string | null {
  if (!FINGERPRINT_PATTERN.test(fingerprint)) return null;
  for (const file of [archivedLabelPath(dataDir, fingerprint), join(keysDir(dataDir), LABEL_FILE)]) {
    if (!existsSync(file)) continue;
    const label = readFileSync(file, "utf8").trim();
    if (signerMatches(label, fingerprint)) return label;
  }
  return null;
}

/**
 * Read the verification key WITHOUT touching a private key or generating a
 * new pair: unattended publishing must never need the signing secret (#31).
 *
 * The stored label selects the archived key first, so approvals signed before
 * a signer switch stay verifiable; the current key is the fallback (and the
 * only source on legacy installs).
 */
export function loadApprovalPublicKey(dataDir: string, storedLabel: string): SignerMetadata {
  try {
    return loadUnsanitized(dataDir, storedLabel);
  } catch {
    // Never leak a path, PEM fragment or OS error detail.
    throw new AppError(ERROR_CODES.unavailable, "approval verification key is unavailable");
  }
}

function loadUnsanitized(dataDir: string, storedLabel: string): SignerMetadata {
  const storedFingerprint = storedLabel.includes(":") ? storedLabel.slice(storedLabel.indexOf(":") + 1) : "";
  const candidates = [
    ...(FINGERPRINT_PATTERN.test(storedFingerprint)
      ? [archivedPublicPath(dataDir, storedFingerprint)]
      : []),
    join(keysDir(dataDir), PUBLIC_FILE),
  ];
  let unlabelled: { publicKeyPem: string; fingerprint: string } | null = null;
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const publicKeyPem = readFileSync(path, "utf8");
    const fingerprint = fingerprintOfPublicKey(publicKeyPem);
    const label = signerLabelForFingerprint(dataDir, fingerprint);
    if (label === null) {
      unlabelled ??= { publicKeyPem, fingerprint };
      continue;
    }
    return { publicKeyPem, fingerprint, label };
  }
  // Legacy install: no label was ever recorded, so the file signer is the
  // only boundary that can have produced the key.
  if (unlabelled !== null) return { ...unlabelled, label: `local-key:${unlabelled.fingerprint}` };
  throw new AppError(ERROR_CODES.unavailable, "approval verification key is unavailable");
}
