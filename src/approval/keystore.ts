/**
 * Local Ed25519 signing key for human approvals.
 *
 * The private key lives only in `<dataDir>/keys/approval.key.pem` (mode 0600)
 * and is never returned by an API, printed in a log or included in an error.
 * On non-macOS hosts this file key is the default signer (#69); on macOS the
 * Keychain-confirmed signer (`keychain-prompt`) can replace it.
 *
 * This is a *host-file* boundary: it keeps approval out of the agent's browser
 * and capability tokens, but it is not a Keychain/Secure Enclave user-presence
 * proof. See docs/security-model.md and the increment plan in docs/decisions.md.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { fingerprintOfPublicKey, signerLabel, type ApprovalSigner, type SignerCapabilities, type SignerKind } from "./signer.ts";
import { archiveSignerPublicKey, recordCurrentSigner } from "./signer-archive.ts";

const KEYS_DIR = "keys";
const PRIVATE_FILE = "approval.key.pem";
const CURRENT_PUBLIC_FILE = "approval.pub.pem";
const CURRENT_LABEL_FILE = "approval.signer";
const KEY_FILE_MODE = 0o600;
const KEYS_DIR_MODE = 0o700;

export const APPROVAL_KEY_UNAVAILABLE_MESSAGE = "local approval signing key is unavailable";
export const APPROVAL_KEY_PERMISSIONS_MESSAGE =
  "approval key file must be owned by the current user with mode 0600";
export const APPROVAL_KEY_MISSING_MESSAGE =
  "approval key file is missing; restore it from a backup or remove the recorded signer to create a new one";

function unavailable(): AppError {
  return new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_UNAVAILABLE_MESSAGE);
}

function permissions(): AppError {
  return new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_PERMISSIONS_MESSAGE);
}

/**
 * The private key itself must be owned by this user and unreadable for group
 * and others. Unlike the keys directory it is never chmodded: a too-open key is
 * refused (the operator fixes it), so a load cannot silently change host state.
 */
function checkOwnerAndMode(path: string): void {
  const info = statSync(path);
  if (!info.isFile()) throw unavailable();
  if (process.platform === "win32") return;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && info.uid !== uid) throw permissions();
  if ((info.mode & 0o077) !== 0) throw permissions();
}

function ensureKeysDir(dataDir: string): string {
  const keysDir = join(dataDir, KEYS_DIR);
  mkdirSync(keysDir, { recursive: true, mode: KEYS_DIR_MODE });
  chmodSync(keysDir, KEYS_DIR_MODE);
  return keysDir;
}

/** A signer was recorded before: a missing private key must never mint a new identity. */
function signerRecorded(keysDir: string): boolean {
  return [CURRENT_PUBLIC_FILE, CURRENT_LABEL_FILE].some((name) => existsSync(join(keysDir, name)));
}

/**
 * Durability best effort: fsync the directory so the new name survives a
 * crash. The link already happened, so a failure here is not a failed write.
 */
function syncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(directory, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is not supported everywhere (e.g. some network FS).
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the constant error surface; never leak an OS detail.
      }
    }
  }
}

/**
 * Write the first key atomically and without ever replacing an existing one:
 * an fsynced temporary file in the same directory is published with a hard
 * link, which fails with EEXIST instead of overwriting. The PEM is never
 * logged; every failure is the same constant error.
 */
function createKeyAtomically(keysDir: string, privatePath: string, privatePem: string): void {
  const temporary = join(keysDir, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", KEY_FILE_MODE);
    writeSync(fd, privatePem, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    // The mode argument only applies at creation and is masked by umask.
    chmodSync(temporary, KEY_FILE_MODE);
    linkSync(temporary, privatePath);
    syncDirectory(keysDir);
  } catch {
    throw unavailable();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the constant error; never surface a path or OS detail.
      }
    }
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Keep the constant error; never surface a path or OS detail.
    }
  }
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

  /**
   * Load the existing key pair, or create one once on a fresh data directory.
   * An existing key is read or the load fails closed - never rewritten.
   */
  static loadOrCreate(config: AppConfig): FileKeyStore {
    return FileKeyStore.fromDataDir(config.dataDir);
  }

  static fromDataDir(dataDir: string): FileKeyStore {
    try {
      const keysDir = ensureKeysDir(dataDir);
      const privatePath = join(keysDir, PRIVATE_FILE);

      let privatePem: string;
      if (existsSync(privatePath)) {
        checkOwnerAndMode(privatePath);
        privatePem = readFileSync(privatePath, "utf8");
      } else {
        if (signerRecorded(keysDir)) {
          // The signer archive proves a key existed: fail closed instead of
          // silently replacing the approval identity.
          throw new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_MISSING_MESSAGE);
        }
        privatePem = generateKeyPairSync("ed25519")
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString();
        createKeyAtomically(keysDir, privatePath, privatePem);
      }
      const privateKey = createPrivateKey(privatePem);
      // The public half is derived from the private key and written by the
      // archive module (one owner for every keys/ path), so verification can
      // never disagree with signing.
      const derived = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
      const store = new FileKeyStore(privateKey, derived);
      recordCurrentSigner(dataDir, store);
      archiveSignerPublicKey(dataDir, store);
      return store;
    } catch (error) {
      // Constant messages only: never a path, PEM fragment or OS error detail.
      if (error instanceof AppError) throw error;
      throw unavailable();
    }
  }

  sign(payloadJson: string): string {
    try {
      return sign(null, Buffer.from(payloadJson, "utf8"), this.privateKey).toString("base64");
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "approval signing failed");
    }
  }
}
