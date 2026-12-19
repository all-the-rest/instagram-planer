/**
 * Local Ed25519 signing key for human approvals.
 *
 * The private key lives only in `<dataDir>/keys/approval.key.pem` (mode 0600)
 * and is never returned by an API, printed in a log or included in an error.
 * This is a *host-file* boundary: it keeps approval out of the agent's browser
 * and capability tokens, but it is not a Keychain/Secure Enclave user-presence
 * proof. On macOS the Keychain-confirmed signer (`keychain-prompt`) adds an OS
 * authorization; Secure Enclave/Touch ID remains open (#31). See
 * docs/security-model.md and the increment plan in docs/decisions.md.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { fingerprintOfPublicKey, signerLabel, type ApprovalSigner, type SignerCapabilities, type SignerKind } from "./signer.ts";
import { archiveSignerPublicKey, recordCurrentSigner } from "./signer-archive.ts";

const KEYS_DIR = "keys";
const PRIVATE_FILE = "approval.key.pem";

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
      // The public half is derived from the private key and written by the
      // archive module (one owner for every keys/ path), so verification can
      // never disagree with signing.
      const derived = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
      const store = new FileKeyStore(privateKey, derived);
      recordCurrentSigner(dataDir, store);
      archiveSignerPublicKey(dataDir, store);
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
}
