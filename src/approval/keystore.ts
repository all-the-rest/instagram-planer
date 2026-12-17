/**
 * Local Ed25519 signing key for human approvals.
 *
 * The private key lives only in `<dataDir>/keys/approval.key.pem` (mode 0600)
 * and is never returned by an API, printed in a log or included in an error.
 * This is a *host-file* boundary: it keeps approval out of the agent's browser
 * and capability tokens, but it is not a Keychain/Secure Enclave user-presence
 * proof. That stronger macOS proof remains open (#3/#9); see
 * docs/security-model.md.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";

const KEYS_DIR = "keys";
const PRIVATE_FILE = "approval.key.pem";
const PUBLIC_FILE = "approval.pub.pem";

export interface KeyStore {
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  /** Base64 Ed25519 signature over the exact UTF-8 payload bytes. */
  sign(payloadJson: string): string;
  verify(payloadJson: string, signature: string): boolean;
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

export class FileKeyStore implements KeyStore {
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  private readonly privateKey: ReturnType<typeof createPrivateKey>;

  private constructor(privateKey: ReturnType<typeof createPrivateKey>, publicKeyPem: string) {
    this.privateKey = privateKey;
    this.publicKeyPem = publicKeyPem;
    this.fingerprint = fingerprintOfPublicKey(publicKeyPem);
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
      return new FileKeyStore(privateKey, derived);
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
