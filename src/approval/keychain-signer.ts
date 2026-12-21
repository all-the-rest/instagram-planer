/**
 * Login-Keychain approval signer (macOS).
 *
 * The Ed25519 private key is a generic-password item in the operator's login
 * Keychain whose ACL trusts no application that can read it (`-T ""` removes
 * the creator's default access). Every read therefore goes through the OS
 * confirmation dialog (Touch ID or the keychain credential): a process running
 * as the operator without the operator's presence cannot obtain the key. This
 * needs no Apple Developer provisioning profile, unlike the Secure-Enclave
 * path (#31).
 *
 * Documented limits: the OS dialog is an OS-mediated authorization, not proof
 * that biometrics were used; "Always allow" in the dialog can persist trust;
 * the PEM is passed in `-w` and is visible in the process list while the child
 * runs (a process that can observe argv can capture it once and sign later);
 * a same-principal attacker who can write the data directory can pre-seed an
 * item before the first migration. The item is namespaced per data directory.
 * A read that cannot complete within the timeout fails closed.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { readApprovalPrivateKey } from "./keystore.ts";
import { archiveSignerPublicKey, recordCurrentSigner } from "./signer-archive.ts";
import {
  fingerprintOfPublicKey, signerLabel,
  type ApprovalSigner, type SignerCapabilities, type SignerKind,
} from "./signer.ts";

const SERVICE_BASE = "com.all-the-rest.instagram-planer.approval-key";
export const APPROVAL_KEYCHAIN_ACCOUNT = "approval";
/** Public hint that the key lives in the Keychain; contains no secret. */
export const APPROVAL_KEYCHAIN_MARKER = "approval.keychain";
const SECURITY = "/usr/bin/security";
const READ_TIMEOUT_MS = 120_000;

/** One item per data directory: separate installs never share a key. */
export function approvalKeychainService(dataDir: string): string {
  return `${SERVICE_BASE}.${createHash("sha256").update(dataDir).digest("hex").slice(0, 16)}`;
}

export function approvalKeychainMarkerPath(dataDir: string): string {
  return join(dataDir, "keys", APPROVAL_KEYCHAIN_MARKER);
}

export interface KeychainExecResult {
  stdout: string;
  stderr: string;
}

/** Injection seam: synchronous because approval is a single human CLI action. */
export type KeychainExec = (file: string, args: string[], timeoutMs: number) => KeychainExecResult;

function defaultExec(file: string, args: string[], timeoutMs: number): KeychainExecResult {
  // Argument array only, never a shell string. A timeout kills the child so a
  // dismissed dialog cannot hang the command.
  const stdout = execFileSync(file, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { stdout, stderr: "" };
}

const NOT_FOUND = /could not be found in the keychain/iu;

function stderrOf(error: unknown): string {
  return String((error as { stderr?: unknown } | null)?.stderr ?? "");
}

function unavailable(): AppError {
  return new AppError(ERROR_CODES.unavailable, "approval keychain confirmation did not complete");
}

function missingItem(): AppError {
  return new AppError(ERROR_CODES.unavailable, "approval key is missing from the Keychain");
}

export class KeychainApprovalSigner implements ApprovalSigner {
  readonly kind: SignerKind = "keychain-prompt";
  readonly capabilities: SignerCapabilities = Object.freeze({ userPresence: true, exportable: true });
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  readonly label: string;
  private readonly privateKey: ReturnType<typeof createPrivateKey>;

  private constructor(privatePem: string) {
    try {
      this.privateKey = createPrivateKey(privatePem);
      this.publicKeyPem = createPublicKey(this.privateKey).export({ type: "spki", format: "pem" }).toString();
    } catch {
      // Never leak a PEM fragment or OS error detail.
      throw unavailable();
    }
    this.fingerprint = fingerprintOfPublicKey(this.publicKeyPem);
    this.label = signerLabel(this.kind, this.fingerprint);
  }

  /**
   * True when the Keychain item exists. The attribute query does not read the
   * secret, so it never prompts. An uncertain failure counts as existing:
   * the read path then fails closed instead of silently downgrading.
   */
  static itemExists(dataDir: string, exec: KeychainExec = defaultExec): boolean {
    try {
      exec(SECURITY, [
        "find-generic-password", "-s", approvalKeychainService(dataDir),
        "-a", APPROVAL_KEYCHAIN_ACCOUNT,
      ], READ_TIMEOUT_MS);
      return true;
    } catch (error) {
      return !NOT_FOUND.test(stderrOf(error));
    }
  }

  /**
   * Read the confirmed key, or import/create it. Every failure leaves the
   * plain key in place; a successful read removes it.
   */
  static loadOrCreate(config: AppConfig, exec: KeychainExec = defaultExec): KeychainApprovalSigner {
    try {
      return KeychainApprovalSigner.load(config, exec);
    } catch (error) {
      // Filesystem and crypto failures must not leak paths or PEM fragments.
      if (error instanceof AppError) throw error;
      throw unavailable();
    }
  }

  private static load(config: AppConfig, exec: KeychainExec): KeychainApprovalSigner {
    const service = approvalKeychainService(config.dataDir);
    const plainPath = join(config.dataDir, "keys", "approval.key.pem");
    const markerPath = approvalKeychainMarkerPath(config.dataDir);
    const marker = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : null;

    const read = (): string | null => {
      try {
        const result = exec(SECURITY, [
          "find-generic-password", "-s", service, "-a", APPROVAL_KEYCHAIN_ACCOUNT, "-w",
        ], READ_TIMEOUT_MS);
        const pem = result.stdout.trim();
        return pem === "" ? null : pem;
      } catch (error) {
        if (NOT_FOUND.test(stderrOf(error))) return null;
        // Timeout, dismissal or any other failure: never fall back silently.
        throw unavailable();
      }
    };

    const pem = read();
    if (pem !== null) {
      // Validate the item before touching the plain key: a corrupt item must
      // not destroy the only remaining copy.
      const signer = new KeychainApprovalSigner(pem);
      if (marker !== null && marker !== signer.label) throw unavailable();
      if (marker === null) {
        // Adoption (or recovery from a crash between add and marker write):
        // the marker must exist before the plain key goes away, otherwise the
        // next run without the opt-in would refuse the unmarked item.
        const keysDir = join(config.dataDir, "keys");
        mkdirSync(keysDir, { recursive: true, mode: 0o700 });
        chmodSync(keysDir, 0o700);
        writeFileSync(markerPath, signer.label, { mode: 0o644 });
      }
      // A crash between add and delete must not keep the plain key readable.
      if (existsSync(plainPath)) rmSync(plainPath, { force: true });
      recordCurrentSigner(config.dataDir, signer);
      archiveSignerPublicKey(config.dataDir, signer);
      return signer;
    }
    if (marker !== null) {
      // Migrated before but the item is gone: never silently downgrade.
      throw missingItem();
    }

    // The one migration read of the plain key uses the file signer's checked
    // reader (owner-only mode, no symlink): a too-open key is refused before
    // it is imported, not silently adopted and deleted.
    const privatePem = readApprovalPrivateKey(plainPath)
      ?? generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    // Validate before anything is stored or deleted.
    const signer = new KeychainApprovalSigner(privatePem);
    try {
      exec(SECURITY, [
        "add-generic-password", "-a", APPROVAL_KEYCHAIN_ACCOUNT,
        "-s", service, "-w", privatePem, "-T", "",
      ], READ_TIMEOUT_MS);
    } catch {
      throw unavailable();
    }
    const keysDir = join(config.dataDir, "keys");
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    chmodSync(keysDir, 0o700);
    // Marker first: if the process dies before the delete, the next run still
    // prefers the keychain and detects a vanished item.
    writeFileSync(markerPath, signer.label, { mode: 0o644 });
    if (existsSync(plainPath)) rmSync(plainPath, { force: true });
    recordCurrentSigner(config.dataDir, signer);
    archiveSignerPublicKey(config.dataDir, signer);
    return signer;
  }

  sign(payloadJson: string): string {
    try {
      return sign(null, Buffer.from(payloadJson, "utf8"), this.privateKey).toString("base64");
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "approval signing failed");
    }
  }
}
