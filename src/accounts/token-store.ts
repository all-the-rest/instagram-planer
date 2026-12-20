/**
 * Per-account token storage (#9).
 *
 * On macOS only the secret lives in the login Keychain. On other hosts an
 * operator-configured encrypted file store (`IGPLAN_TOKEN_KEY_FILE`) can hold
 * it instead; without one the store fails closed. Non-secret metadata (expiry,
 * scopes, account id, username, IG id, login method, revoked flag) lives in the
 * private SQLite settings table under `token.meta.<accountId>`; see
 * `TokenMetadata` below. The Keychain item is a generic password with service
 * `com.all-the-rest.instagram-planer` and one item per account id.
 *
 * IMPORTANT, documented limitation: the macOS `security(1)` CLI has no reliable
 * non-interactive way to read a password from stdin. `add-generic-password`
 * therefore has to receive the secret via `-w <value>`, which is visible in the
 * process list for the brief lifetime of the child process. We mitigate this by
 * using `execFile` with an argument array (no shell, no injection, no logging of
 * arguments, never `-A`), but we do NOT claim the secret is absent from argv.
 * A stronger host mechanism (Keychain Access API helper / Secure Enclave) is
 * future work; see docs/decisions.md and docs/security-model.md.
 */

import { execFile } from "node:child_process";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { LoginMethod } from "./oauth.ts";
import { EncryptedFileTokenStore } from "./token-store-file.ts";

export { EncryptedFileTokenStore };
export type { EncryptedFileTokenStoreOptions } from "./token-store-file.ts";

export interface StoredToken {
  accessToken: string;
  expiresAt: string | null;
  issuedAt: string;
  scopes: string[];
  tokenType: "long_lived" | "short_lived" | "bisu_system_user";
  refreshedAt: string | null;
}

export type TokenStoreStatus = "available" | "locked" | "unsupported";

export interface TokenStore {
  get(accountId: string): Promise<StoredToken | null>;
  set(accountId: string, token: StoredToken): Promise<void>;
  delete(accountId: string): Promise<void>;
  status(): Promise<TokenStoreStatus>;
}

/** Non-secret projection of a token; safe to keep in the private DB settings. */
export interface TokenMetadata {
  accountId: string;
  username: string;
  igUserId: string | null;
  loginMethod: LoginMethod;
  accountType: string | null;
  expiresAt: string | null;
  issuedAt: string;
  refreshedAt: string | null;
  scopes: string[];
  tokenType: StoredToken["tokenType"];
  /** Set when Meta rejected the token (e.g. error 190); needs a reconnect. */
  revoked: boolean;
  /** Non-secret descriptor of where the secret lives. */
  tokenRef: string;
}

export const KEYCHAIN_SERVICE = "com.all-the-rest.instagram-planer";
export const TOKEN_METADATA_PREFIX = "token.meta.";

export function tokenMetadataKey(accountId: string): string {
  return `${TOKEN_METADATA_PREFIX}${accountId}`;
}

export interface SecurityExecResult {
  stdout: string;
  stderr: string;
}

/** Injection seam for tests: records/throws instead of spawning `security`. */
export type SecurityExec = (file: string, args: string[]) => Promise<SecurityExecResult>;

class SecurityFailure extends Error {
  readonly stderr: string;

  constructor(stderr: string) {
    super("security command failed");
    this.name = "SecurityFailure";
    this.stderr = stderr;
  }
}

function securityFailure(error: unknown): SecurityFailure {
  const reported = (error as { stderr?: unknown } | null)?.stderr;
  return new SecurityFailure(
    typeof reported === "string" && reported !== ""
      ? reported
      : error instanceof Error
        ? error.message
        : String(error),
  );
}

function defaultSecurityExec(file: string, args: string[]): Promise<SecurityExecResult> {
  return new Promise<SecurityExecResult>((resolve, reject) => {
    // Argument array only: never a shell string. The secret is in `-w`'s value
    // (documented limitation above); no command substitution is involved.
    execFile(file, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(securityFailure(error));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const INTERACTION_PATTERN = /interaction(?: is)? not allowed/iu;
const MISSING_PATTERN = /could not be found in the keychain/iu;
const LOCKED_PATTERN = /could not be found in the keychain|interaction(?: is)? not allowed/iu;
const KEYCHAIN_LOCKED_PATTERN = /\b(?:is\s+)?locked\b/iu;

function lockedError(): AppError {
  return new AppError(ERROR_CODES.unavailable, "keychain locked: unlock or reconnect");
}

function isInteractionLocked(stderr: string): boolean {
  return INTERACTION_PATTERN.test(stderr);
}

/**
 * macOS Keychain store. All messages are constant strings: neither the secret,
 * the arguments nor the child's stderr is ever included in an AppError.
 */
export class MacKeychainTokenStore implements TokenStore {
  private readonly exec: SecurityExec;

  constructor(options: { exec?: SecurityExec } = {}) {
    this.exec = options.exec ?? defaultSecurityExec;
  }

  private async run(args: string[]): Promise<string> {
    const result = await this.exec("security", args);
    return result.stdout;
  }

  private stderrOf(error: unknown): string {
    return securityFailure(error).stderr;
  }

  async get(accountId: string): Promise<StoredToken | null> {
    let stdout: string;
    try {
      stdout = await this.run(["find-generic-password", "-a", accountId, "-s", KEYCHAIN_SERVICE, "-w"]);
    } catch (error) {
      const stderr = this.stderrOf(error);
      // A locked keychain blocks the search with an interaction error. The
      // plain "item could not be found" reply means this account has no token
      // yet (the `missing` UI state) and must stay distinguishable from a lock.
      if (isInteractionLocked(stderr)) throw lockedError();
      if (MISSING_PATTERN.test(stderr)) return null;
      throw new AppError(ERROR_CODES.unavailable, "keychain read failed: unlock or reconnect");
    }
    try {
      return JSON.parse(stdout.trim()) as StoredToken;
    } catch {
      throw new AppError(ERROR_CODES.internal, "stored token is malformed");
    }
  }

  async set(accountId: string, token: StoredToken): Promise<void> {
    const password = JSON.stringify(token);
    try {
      // `-U` replaces one existing item; there is deliberately no `-A`.
      await this.run(["add-generic-password", "-U", "-a", accountId, "-s", KEYCHAIN_SERVICE, "-w", password]);
    } catch (error) {
      const stderr = this.stderrOf(error);
      if (LOCKED_PATTERN.test(stderr)) throw lockedError();
      throw new AppError(ERROR_CODES.unavailable, "keychain write failed: unlock or reconnect");
    }
  }

  async delete(accountId: string): Promise<void> {
    try {
      await this.run(["delete-generic-password", "-a", accountId, "-s", KEYCHAIN_SERVICE]);
    } catch (error) {
      const stderr = this.stderrOf(error);
      if (MISSING_PATTERN.test(stderr) && !isInteractionLocked(stderr)) return; // idempotent
      if (LOCKED_PATTERN.test(stderr)) throw lockedError();
      throw new AppError(ERROR_CODES.unavailable, "keychain delete failed: unlock or reconnect");
    }
  }

  /**
   * Ask the OS about the default (login) keychain instead of probing an item:
   * a successful probe of a nonexistent item and a locked keychain can both
   * answer "could not be found", so only an explicit lock query is conclusive.
   */
  async status(): Promise<TokenStoreStatus> {
    try {
      const path = (await this.run(["default-keychain", "-d", "user"])).trim().replace(/^"|"$/gu, "");
      const info = path === "" ? "" : await this.run(["show-keychain-info", path]);
      if (LOCKED_PATTERN.test(info) || KEYCHAIN_LOCKED_PATTERN.test(info)) return "locked";
      return "available";
    } catch (error) {
      const stderr = this.stderrOf(error);
      if (LOCKED_PATTERN.test(stderr) || KEYCHAIN_LOCKED_PATTERN.test(stderr)) return "locked";
      // A missing default-keychain command or a query error is not proof of a
      // lock; individual get/set calls still surface their concrete error.
      return "available";
    }
  }
}

/** Test-only store; never selected by production configuration. */
export class MemoryTokenStore implements TokenStore {
  readonly tokens = new Map<string, StoredToken>();

  async get(accountId: string): Promise<StoredToken | null> {
    const token = this.tokens.get(accountId);
    return token === undefined ? null : { ...token, scopes: [...token.scopes] };
  }

  async set(accountId: string, token: StoredToken): Promise<void> {
    this.tokens.set(accountId, { ...token, scopes: [...token.scopes] });
  }

  async delete(accountId: string): Promise<void> {
    this.tokens.delete(accountId);
  }

  async status(): Promise<TokenStoreStatus> {
    return "available";
  }
}

export const UNSUPPORTED_TOKEN_STORE_MESSAGE =
  "secure token storage requires macOS Keychain or IGPLAN_TOKEN_KEY_FILE (encrypted file store); use --token-store memory only in tests";

/** Non-macOS host: fail closed instead of writing a token somewhere unsafe. */
export class UnsupportedTokenStore implements TokenStore {
  private fail(): never {
    throw new AppError(ERROR_CODES.unavailable, UNSUPPORTED_TOKEN_STORE_MESSAGE);
  }

  async get(_accountId: string): Promise<StoredToken | null> {
    return this.fail();
  }

  async set(_accountId: string, _token: StoredToken): Promise<void> {
    return this.fail();
  }

  async delete(_accountId: string): Promise<void> {
    return this.fail();
  }

  async status(): Promise<TokenStoreStatus> {
    return "unsupported";
  }
}

export type TokenStoreKind = "auto" | "memory" | "unsupported";

export interface TokenStoreOptions {
  /** Test seam for the Keychain commands. */
  exec?: SecurityExec;
  /**
   * Platform-neutral encrypted file store (#69) for non-macOS hosts. The
   * directory is the private data directory; the key file is operator-managed
   * and must live outside it.
   */
  encryptedFile?: { directory: string; keyFile: string };
  /** Test seam; production uses process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * Production selection: darwin -> Keychain; elsewhere the encrypted file store
 * when configured, otherwise fail closed. Memory stays test-only.
 */
export function createTokenStore(
  kind: TokenStoreKind = "auto",
  options: TokenStoreOptions = {},
): TokenStore {
  if (kind === "memory") return new MemoryTokenStore();
  if (kind === "unsupported") return new UnsupportedTokenStore();
  if ((options.platform ?? process.platform) === "darwin") return new MacKeychainTokenStore(options);
  if (options.encryptedFile !== undefined) return new EncryptedFileTokenStore(options.encryptedFile);
  return new UnsupportedTokenStore();
}
