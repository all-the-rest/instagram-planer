/**
 * On-disk retention of signer public keys, independent of any signer backend.
 *
 * Every signer archives its public half and labels by fingerprint. Labels are
 * append-only: a later signer over the *same* key (file key migrated into the
 * Keychain) adds its label but never removes the earlier one, so approvals
 * signed before the switch stay verifiable. The helpers validate the
 * fingerprint before it is used in a path: a label from the approval row is
 * data, not a path segment.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

export interface ArchivedSignerKey {
  fingerprint: string;
  publicKeyPem: string;
  /** Every label ever recorded for this key, oldest first. */
  labels: string[];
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

/** Current pair or any per-fingerprint archive; the marker is not a signer. */
const RECORDED_ENTRY = /^[0-9a-f]{16}\.(?:pub\.pem|signer)$/u;

/**
 * True when any signer was ever recorded under `keys/`: the current public
 * key/label or an archived fingerprint pair. The private key's absence must
 * not mint a new identity while the history still proves an old one existed.
 */
export function hasRecordedSigner(dataDir: string): boolean {
  const dir = keysDir(dataDir);
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some(
    (name) => name === PUBLIC_FILE || name === LABEL_FILE || RECORDED_ENTRY.test(name),
  );
}

function readLabels(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

/** Keep this signer's public key and label for later verification. */
export function archiveSignerPublicKey(dataDir: string, signer: SignerMetadata): void {
  mkdirSync(keysDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(archivedPublicPath(dataDir, signer.fingerprint), signer.publicKeyPem, {
    encoding: "utf8",
    mode: 0o644,
  });
  const labels = readLabels(archivedLabelPath(dataDir, signer.fingerprint));
  if (!labels.includes(signer.label)) labels.push(signer.label);
  writeFileSync(archivedLabelPath(dataDir, signer.fingerprint), `${labels.join("\n")}\n`, {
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
 * Every label recorded for this verification key, or an empty list. Only
 * labels with a known kind and the matching fingerprint are accepted, so a
 * relabelled row cannot claim an OS user-presence boundary.
 */
export function signerLabelsForFingerprint(dataDir: string, fingerprint: string): string[] {
  if (!FINGERPRINT_PATTERN.test(fingerprint)) return [];
  const labels = new Set(readLabels(archivedLabelPath(dataDir, fingerprint)));
  const currentPath = join(keysDir(dataDir), LABEL_FILE);
  if (existsSync(currentPath)) {
    const current = readFileSync(currentPath, "utf8").trim();
    if (signerMatches(current, fingerprint)) labels.add(current);
  }
  return [...labels].filter((label) => signerMatches(label, fingerprint));
}

/**
 * Read the verification key WITHOUT touching a private key or generating a
 * new pair: unattended publishing must never need the signing secret (#31).
 *
 * The stored label selects the archived key first, so approvals signed before
 * a signer switch stay verifiable; the current key is the fallback (and the
 * only source on legacy installs).
 */
export function loadApprovalPublicKey(dataDir: string, storedLabel: string): ArchivedSignerKey {
  try {
    return loadUnsanitized(dataDir, storedLabel);
  } catch {
    // Never leak a path, PEM fragment or OS error detail.
    throw new AppError(ERROR_CODES.unavailable, "approval verification key is unavailable");
  }
}

function loadUnsanitized(dataDir: string, storedLabel: string): ArchivedSignerKey {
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
    const labels = signerLabelsForFingerprint(dataDir, fingerprint);
    if (labels.length === 0) {
      unlabelled ??= { publicKeyPem, fingerprint };
      continue;
    }
    return { publicKeyPem, fingerprint, labels };
  }
  // Legacy install: no label was ever recorded, so the file signer is the
  // only boundary that can have produced the key.
  if (unlabelled !== null) return { ...unlabelled, labels: [`local-key:${unlabelled.fingerprint}`] };
  throw new AppError(ERROR_CODES.unavailable, "approval verification key is unavailable");
}
