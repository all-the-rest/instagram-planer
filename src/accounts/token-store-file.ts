/**
 * Platform-neutral encrypted token file store (#69, first slice).
 *
 * One file per account in a configured directory (0700, file 0600, atomic
 * write via fsynced temporary file + rename). The file name is
 * sha256(accountId), never the account id itself. The payload is AES-256-GCM
 * with a fresh 12-byte nonce and a 16-byte auth tag per write; the account id is
 * bound as AAD so a token file cannot be copied onto another account.
 *
 * The 32-byte master key is read from an operator-provided key file (no
 * default, and it must not live inside the token directory, also not through a
 * symlink). The key file must be owned by the current user and not readable by
 * group or others; a missing, short, wrong, foreign-owned or too-open key is a
 * constant, secret-free `unavailable` error. There is no plaintext fallback and
 * no automatic key generation. This protects tokens at rest; it is not a
 * boundary against code execution inside the app process (or any process of
 * the same OS user), which can read the key file. See docs/security-model.md.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { StoredToken, TokenStore, TokenStoreStatus } from "./token-store.ts";

export interface EncryptedFileTokenStoreOptions {
  /** Directory holding one encrypted token file per account (created 0700). */
  directory: string;
  /** Operator-managed 32-byte master key; never inside `directory`. */
  keyFile: string;
}

const ENVELOPE_VERSION = 1;
const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

export const TOKEN_KEY_UNAVAILABLE_MESSAGE =
  "token key file is missing, unreadable or not exactly 32 bytes";
export const TOKEN_KEY_PERMISSIONS_MESSAGE =
  "token key file must be owned by the current user and readable only by the owner (mode 0600 or stricter)";
export const TOKEN_DECRYPT_FAILED_MESSAGE =
  "stored token could not be decrypted; reconnect the account or restore the token key";
export const TOKEN_FILE_UNAVAILABLE_MESSAGE = "token file is unavailable";
export const TOKEN_WRITE_FAILED_MESSAGE = "token file could not be written";
export const TOKEN_KEY_LOCATION_MESSAGE =
  "token key file must not live inside the token directory";

interface Envelope {
  nonce: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

function decryptFailure(): AppError {
  return new AppError(ERROR_CODES.unavailable, TOKEN_DECRYPT_FAILED_MESSAGE);
}

function keyUnavailable(): AppError {
  return new AppError(ERROR_CODES.unavailable, TOKEN_KEY_UNAVAILABLE_MESSAGE);
}

/** Domain-separated AAD: a file copied to another account id never decrypts. */
function associatedData(accountId: string): Buffer {
  return Buffer.from(`igplan-token-store:v1:${accountId}`, "utf8");
}

function tokenFileName(accountId: string): string {
  return `token-${createHash("sha256").update(accountId, "utf8").digest("hex")}.json`;
}

/**
 * Physical (symlink-free) form of a path that may not exist yet: resolve the
 * existing prefix with realpath, then append the missing components. A lexical
 * resolve alone would miss a symlink pointing into the token directory.
 */
function physicalPath(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function decodeBase64(value: unknown): Buffer {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) throw decryptFailure();
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw decryptFailure();
  const decoded = Buffer.from(value, "base64");
  // Round-trip rejects non-canonical padding/characters that Buffer tolerates.
  if (decoded.toString("base64") !== value) throw decryptFailure();
  return decoded;
}

/** Strict envelope parser: unknown version/algorithm or malformed fields fail closed. */
function parseEnvelope(raw: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw decryptFailure();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw decryptFailure();
  const record = parsed as Record<string, unknown>;
  if (record["v"] !== ENVELOPE_VERSION || record["alg"] !== ALGORITHM) throw decryptFailure();
  const nonce = decodeBase64(record["nonce"]);
  const tag = decodeBase64(record["tag"]);
  const ciphertext = decodeBase64(record["ciphertext"]);
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
    throw decryptFailure();
  }
  return { nonce, tag, ciphertext };
}

export class EncryptedFileTokenStore implements TokenStore {
  private readonly directory: string;
  private readonly keyFile: string;

  constructor(options: EncryptedFileTokenStoreOptions) {
    this.directory = resolve(options.directory);
    this.keyFile = resolve(options.keyFile);
    // Keep the key outside the data it protects: a directory backup must not
    // contain its own decryption key. Compare physical paths so a symlink into
    // the token directory is refused as well.
    const keyRelative = relative(physicalPath(this.directory), physicalPath(this.keyFile));
    if (!keyRelative.startsWith("..") && !isAbsolute(keyRelative)) {
      throw new AppError(ERROR_CODES.usage, TOKEN_KEY_LOCATION_MESSAGE);
    }
  }

  private pathFor(accountId: string): string {
    return join(this.directory, tokenFileName(accountId));
  }

  /**
   * Reads the master key through one descriptor; every failure is a constant,
   * key-free error. `O_NOFOLLOW` refuses a symlink, `O_NONBLOCK` keeps a FIFO
   * from blocking the open, and `fstat` checks the opened file itself (no
   * stat -> read TOCTOU). A key that group or others can access (or that
   * belongs to another user) is refused instead of silently trusted; this
   * check is also why `status()` stays a pure probe and never chmods the
   * operator's file.
   */
  private readKey(): Buffer {
    let fd: number | undefined;
    let key: Buffer;
    try {
      fd = openSync(
        this.keyFile,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
    } catch {
      throw keyUnavailable();
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw keyUnavailable();
      if (process.platform !== "win32") {
        const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
        if (uid !== undefined && info.uid !== uid) {
          throw new AppError(ERROR_CODES.unavailable, TOKEN_KEY_PERMISSIONS_MESSAGE);
        }
        if ((info.mode & 0o077) !== 0) {
          throw new AppError(ERROR_CODES.unavailable, TOKEN_KEY_PERMISSIONS_MESSAGE);
        }
      }
      key = readFileSync(fd);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw keyUnavailable();
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Keep the constant error surface; never leak an OS detail.
        }
      }
    }
    if (key.length !== KEY_BYTES) throw keyUnavailable();
    return key;
  }

  private ensureDirectory(): void {
    mkdirSync(this.directory, { recursive: true, mode: DIRECTORY_MODE });
    chmodSync(this.directory, DIRECTORY_MODE);
  }

  /**
   * Durability best effort: fsync the directory so the rename survives a
   * crash. The rename already happened, so a failure here is not reported as
   * a failed write.
   */
  private syncDirectory(): void {
    let fd: number | undefined;
    try {
      fd = openSync(this.directory, "r");
      fsyncSync(fd);
    } catch {
      // Directory fsync is not supported everywhere (e.g. some network FS).
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Keep the constant write error surface; never leak an OS detail.
        }
      }
    }
  }

  private writeAtomic(target: string, content: string): void {
    const temporary = join(
      this.directory,
      `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
    );
    let fd: number | undefined;
    try {
      this.ensureDirectory();
      fd = openSync(temporary, "wx", FILE_MODE);
      writeSync(fd, content, null, "utf8");
      // The payload must be on disk before the rename publishes the file.
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      // The mode argument only applies at creation and is masked by umask.
      chmodSync(temporary, FILE_MODE);
      renameSync(temporary, target);
      this.syncDirectory();
    } catch {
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
      throw new AppError(ERROR_CODES.unavailable, TOKEN_WRITE_FAILED_MESSAGE);
    }
  }

  async get(accountId: string): Promise<StoredToken | null> {
    let raw: string;
    try {
      raw = readFileSync(this.pathFor(accountId), "utf8");
    } catch (error) {
      // Only a genuinely absent file means "no token"; every other read error
      // (permissions, directory, I/O) is unavailable.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new AppError(ERROR_CODES.unavailable, TOKEN_FILE_UNAVAILABLE_MESSAGE);
    }
    const key = this.readKey();
    const envelope = parseEnvelope(raw);
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv(ALGORITHM, key, envelope.nonce);
      decipher.setAAD(associatedData(accountId));
      decipher.setAuthTag(envelope.tag);
      plaintext = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
    } catch {
      // Wrong key, tampered ciphertext/tag or swapped account all land here.
      throw decryptFailure();
    }
    try {
      return JSON.parse(plaintext.toString("utf8")) as StoredToken;
    } catch {
      throw decryptFailure();
    }
  }

  async set(accountId: string, token: StoredToken): Promise<void> {
    const key = this.readKey();
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, nonce);
    cipher.setAAD(associatedData(accountId));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(token), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = JSON.stringify({
      v: ENVELOPE_VERSION,
      alg: ALGORITHM,
      nonce: nonce.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    });
    this.writeAtomic(this.pathFor(accountId), envelope);
  }

  async delete(accountId: string): Promise<void> {
    try {
      rmSync(this.pathFor(accountId), { force: true }); // idempotent
    } catch {
      throw new AppError(ERROR_CODES.unavailable, TOKEN_FILE_UNAVAILABLE_MESSAGE);
    }
  }

  /**
   * Pure probe (no side effects): validates the key (length, owner, mode) and
   * checks that the token directory - or the nearest existing ancestor used to
   * create it - is writable/searchable. It never creates or chmods anything,
   * so calling `status()` cannot change host state.
   */
  async status(): Promise<TokenStoreStatus> {
    try {
      this.readKey();
    } catch {
      return "unsupported";
    }
    let probe = this.directory;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return "unsupported";
      probe = parent;
    }
    try {
      if (!statSync(probe).isDirectory()) return "unsupported";
      accessSync(probe, constants.W_OK | constants.X_OK);
      return "available";
    } catch {
      return "unsupported";
    }
  }
}
