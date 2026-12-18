/**
 * Local Ed25519 signing key for human approvals.
 *
 * The private key lives only in `<dataDir>/keys/approval.key.pem` (mode 0600)
 * and is never returned by an API, printed in a log or included in an error.
 * This is a *host-file* boundary: it keeps approval out of the agent's browser
 * and capability tokens, but it is not a Keychain/Secure Enclave user-presence
 * proof. The OS-backed signer remains open (#31); see docs/security-model.md
 * and the increment plan in docs/decisions.md.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { signerLabel, signerMatches, type ApprovalSigner, type SignerCapabilities, type SignerKind } from "./signer.ts";

const KEYS_DIR = "keys";
const PRIVATE_FILE = "approval.key.pem";
const PUBLIC_FILE = "approval.pub.pem";
/** Records which signer wrote the current public key; absent on legacy installs. */
const LABEL_FILE = "approval.signer";

/** Per-fingerprint archive: a signer switch never makes old approvals unverifiable. */
function archivedPublicPath(keysDir: string, fingerprint: string): string {
  return join(keysDir, `${fingerprint}.pub.pem`);
}

function archivedLabelPath(keysDir: string, fingerprint: string): string {
  return join(keysDir, `${fingerprint}.signer`);
}

/**
 * The signer label recorded for this verification key, or null. Only a label
 * with a known kind and the matching fingerprint is accepted.
 */
export function signerLabelForFingerprint(dataDir: string, fingerprint: string): string | null {
  const keysDir = join(dataDir, KEYS_DIR);
  for (const file of [archivedLabelPath(keysDir, fingerprint), join(keysDir, LABEL_FILE)]) {
    if (!existsSync(file)) continue;
    const label = readFileSync(file, "utf8").trim();
    if (signerMatches(label, fingerprint)) return label;
  }
  return null;
}

/** Short stable identifier of the public key; safe to store and display. */
export function fingerprintOfPublicKey(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** Signature check with an explicitly supplied public key (PEM). */
export function verifyWithPublicKey(payloadJson: string, signature: string, publicKeyPem: string): boolean {
  try {
    return verify(null, Buffer.from(payloadJson, "utf8"), createPublicKey(publicKeyPem), Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export interface ApprovalPublicKey {
  publicKeyPem: string;
  fingerprint: string;
  /** The signer label recorded beside the public key (`local-key` on legacy installs). */
  label: string;
}

/**
 * Read the verification key WITHOUT touching the private key or generating a
 * new pair: unattended publishing must never need the signing secret (#31).
 *
 * The stored label selects the archived key first, so approvals signed before
 * a signer switch stay verifiable; the current key is the fallback (and the
 * only source on legacy installs).
 */
export function loadApprovalPublicKey(dataDir: string, storedLabel: string): ApprovalPublicKey {
  try {
    const keysDir = join(dataDir, KEYS_DIR);
    const storedFingerprint = storedLabel.includes(":") ? storedLabel.slice(storedLabel.indexOf(":") + 1) : "";
    const candidates = [
      ...(storedFingerprint === "" ? [] : [archivedPublicPath(keysDir, storedFingerprint)]),
      join(keysDir, PUBLIC_FILE),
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
    if (unlabelled !== null) {
      return { ...unlabelled, label: signerLabel("local-key", unlabelled.fingerprint) };
    }
  } catch {
    // Never leak a path, PEM fragment or OS error detail.
  }
  throw new AppError(ERROR_CODES.unavailable, "local approval verification key is unavailable");
}

export class FileKeyStore implements ApprovalSigner {
  readonly kind: SignerKind = "local-key";
  readonly capabilities: SignerCapabilities = Object.freeze({ userPresence: false, exportable: true });
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  readonly label: string;
  private readonly privateKey: ReturnType<typeof createPrivateKey>;

  private constructor(privateKey: ReturnType<typeof createPrivateKey>, publicKeyPem: string) {
    this.privateKey = privateKey;
    this.publicKeyPem = publicKeyPem;
    this.fingerprint = fingerprintOfPublicKey(publicKeyPem);
    this.label = signerLabel(this.kind, this.fingerprint);
  }

  /** Load the existing key pair or create one with restrictive file modes. */
  static loadOrCreate(config: AppConfig): FileKeyStore {
    return FileKeyStore.fromDataDir(config.dataDir);
  }

  static fromDataDir(dataDir: string): FileKeyStore {
    try {
      const keysDir = join(dataDir, KEYS_DIR);
      mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      chmodSync(keysDir, 0o700);
      const privatePath = join(keysDir, PRIVATE_FILE);
      const publicPath = join(keysDir, PUBLIC_FILE);

      let privatePem: string;
      if (existsSync(privatePath)) {
        privatePem = readFileSync(privatePath, "utf8");
        chmodSync(privatePath, 0o600);
      } else {
        const generated = generateKeyPairSync("ed25519");
        privatePem = generated.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        writeFileSync(privatePath, privatePem, { encoding: "utf8", mode: 0o600 });
      }
      const privateKey = createPrivateKey(privatePem);
      // Derive the public half from the private key; a stale or edited public
      // file is replaced so verification can never disagree with signing.
      const derived = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
      if (!existsSync(publicPath) || readFileSync(publicPath, "utf8") !== derived) {
        writeFileSync(publicPath, derived, { encoding: "utf8", mode: 0o644 });
      }
      chmodSync(publicPath, 0o644);
      const store = new FileKeyStore(privateKey, derived);
      writeFileSync(join(keysDir, LABEL_FILE), store.label, { encoding: "utf8", mode: 0o644 });
      // Archive by fingerprint: a later signer switch keeps old approvals
      // verifiable and never overwrites another signer's public half.
      writeFileSync(archivedPublicPath(keysDir, store.fingerprint), derived, { encoding: "utf8", mode: 0o644 });
      writeFileSync(archivedLabelPath(keysDir, store.fingerprint), store.label, { encoding: "utf8", mode: 0o644 });
      return store;
    } catch {
      // Never leak a path, PEM fragment or OS error detail.
      throw new AppError(ERROR_CODES.unavailable, "local approval signing key is unavailable");
    }
  }

  sign(payloadJson: string): string {
    try {
      return sign(null, Buffer.from(payloadJson, "utf8"), this.privateKey).toString("base64");
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "approval signing failed");
    }
  }

  verify(payloadJson: string, signature: string): boolean {
    return verifyWithPublicKey(payloadJson, signature, this.publicKeyPem);
  }
}
