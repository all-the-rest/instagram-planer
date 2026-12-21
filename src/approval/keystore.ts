/**
 * Local Ed25519 signing key for human approvals.
 *
 * The private key lives only in `<dataDir>/keys/approval.key.pem` (owner-only
 * mode, 0600 or stricter) and is never returned by an API, printed in a log or
 * included in an error. On non-macOS hosts this file key is the default signer
 * (#69); on macOS the Keychain-confirmed signer (`keychain-prompt`) can replace
 * it. The owner/mode check applies on every platform, macOS included: a
 * too-open key is refused rather than chmodded, because a silently tightened
 * file may already have been copied (see docs/security-model.md).
 *
 * This is a *host-file* boundary: it keeps approval out of the agent's browser
 * and capability tokens, but it is not a Keychain/Secure Enclave user-presence
 * proof. See docs/security-model.md and the increment plan in docs/decisions.md.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { fingerprintOfPublicKey, signerLabel, type ApprovalSigner, type SignerCapabilities, type SignerKind } from "./signer.ts";
import { archiveSignerPublicKey, hasRecordedSigner, recordCurrentSigner } from "./signer-archive.ts";

const KEYS_DIR = "keys";
const PRIVATE_FILE = "approval.key.pem";
const KEY_FILE_MODE = 0o600;
const KEYS_DIR_MODE = 0o700;

export const APPROVAL_KEY_UNAVAILABLE_MESSAGE = "local approval signing key is unavailable";
export const APPROVAL_KEY_PERMISSIONS_MESSAGE =
  "approval key file must be owned by the current user and readable only by the owner (mode 0600 or stricter)";
export const APPROVAL_KEY_MISSING_MESSAGE =
  "approval key file is missing; restore it from a backup or remove the recorded signer to create a new one";

function unavailable(): AppError {
  return new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_UNAVAILABLE_MESSAGE);
}

function permissions(): AppError {
  return new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_PERMISSIONS_MESSAGE);
}

/**
 * Read the private key through one descriptor: `O_NOFOLLOW` refuses a symlink
 * and `fstat` checks the opened file itself, so a path swap between a check
 * and a read cannot redirect the load. `O_NONBLOCK` matters before that check:
 * opening a FIFO read-only would block forever waiting for a writer; it is a
 * no-op for regular files. The encrypted token store reads its key the same
 * way (`src/accounts/token-store-file.ts`). The file must be owned by this
 * user and unreadable for group and others. Unlike the keys directory it is
 * never chmodded: a too-open key is refused (the operator fixes it), so a load
 * cannot silently change host state. Returns null only when the file does not
 * exist.
 */
export function readApprovalPrivateKey(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw unavailable();
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw unavailable();
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && info.uid !== uid) throw permissions();
      if ((info.mode & 0o077) !== 0) throw permissions();
    }
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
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

function requirePrivateKey(path: string): string {
  const pem = readApprovalPrivateKey(path);
  if (pem === null) throw unavailable();
  return pem;
}

function ensureKeysDir(dataDir: string): string {
  const keysDir = join(dataDir, KEYS_DIR);
  mkdirSync(keysDir, { recursive: true, mode: KEYS_DIR_MODE });
  chmodSync(keysDir, KEYS_DIR_MODE);
  return keysDir;
}

/**
 * A signer was recorded before: a missing private key must never mint a new
 * identity. Archived per-fingerprint keys count too - deleting only the two
 * current files must not discard the identity history.
 */
function signerRecorded(dataDir: string): boolean {
  return hasRecordedSigner(dataDir);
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
 * link, which fails with EEXIST instead of overwriting. `false` means another
 * process won that race; the caller then loads the winner's key. The PEM is
 * never logged; every other failure is the same constant error.
 * Exported for the race and cleanup tests; production uses it through
 * `fromDataDir`.
 */
export function createKeyAtomically(keysDir: string, privatePath: string, privatePem: string): boolean {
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
    try {
      linkSync(temporary, privatePath);
    } catch (error) {
      // A concurrent first start published its key first: not an error, the
      // winner's key is complete (it was fsynced before the link).
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    syncDirectory(keysDir);
    return true;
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

/**
 * Load the private key, or publish the first one. A concurrent first start is
 * not an error: when `publish` loses the hard-link race it returns false and
 * the winner's key is loaded through the same checked reader. `publish` is a
 * seam (default: the real atomic link) so this EEXIST composition is testable
 * without a real process race.
 *
 * Contract for `publish`: return true only after the key is durably readable
 * at `privatePath`. The result is re-read from disk in every case, so the
 * returned PEM is exactly the stored key - a claimed success without a
 * readable key fails closed instead of returning an unpublished PEM.
 */
export function loadOrCreatePrivateKey(
  dataDir: string,
  keysDir: string,
  privatePath: string,
  publish: (keysDir: string, privatePath: string, privatePem: string) => boolean = createKeyAtomically,
): string {
  const existing = readApprovalPrivateKey(privatePath);
  if (existing !== null) return existing;
  if (signerRecorded(dataDir)) {
    // A concurrent first start publishes the key before it records the
    // signer: one re-read distinguishes that from a genuinely lost key.
    const reread = readApprovalPrivateKey(privatePath);
    if (reread === null) {
      // The signer history proves a key existed: fail closed instead of
      // silently replacing the approval identity.
      throw new AppError(ERROR_CODES.unavailable, APPROVAL_KEY_MISSING_MESSAGE);
    }
    return reread;
  }
  const generated = generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  publish(keysDir, privatePath, generated);
  return requirePrivateKey(privatePath);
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
      const privatePem = loadOrCreatePrivateKey(dataDir, keysDir, join(keysDir, PRIVATE_FILE));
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
