/**
 * Signer selection for approval signing.
 *
 * Kept out of `signer.ts` on purpose: the interface module must not depend on
 * an implementation. This factory is the one place that knows which backends
 * exist; the OS-backed signers join here.
 */
import { existsSync } from "node:fs";
import type { AppConfig } from "../core/config.ts";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import {
  approvalKeychainMarkerPath, KeychainApprovalSigner, type KeychainExec,
} from "./keychain-signer.ts";
import { FileKeyStore } from "./keystore.ts";
import type { ApprovalSigner } from "./signer.ts";

export interface SignerOptions {
  /** Test seam for the Keychain commands. */
  exec?: KeychainExec;
  /**
   * Explicit operator opt-in for the first migration into the Keychain
   * (`IGPLAN_APPROVAL_KEYCHAIN=1`, read by the CLI, never by this library).
   * Afterwards the marker plus the item's presence keep the boundary active.
   */
  enableKeychain?: boolean;
  /** Test seam; production uses process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * The best signer this host can provide. On macOS, once a marker exists the
 * Keychain is authoritative: a missing item fails closed instead of silently
 * generating a new file key. An item without a marker is ignored unless the
 * operator opted in, so a pre-seeded item is never adopted silently.
 * Every other platform uses the owner-checked Ed25519 file key (#69); the
 * Keychain opt-in is ignored there instead of pretending to be available.
 */
export function loadApprovalSigner(config: AppConfig, options: SignerOptions = {}): ApprovalSigner {
  if ((options.platform ?? process.platform) === "darwin") {
    const { exec, enableKeychain = false } = options;
    // Once marked, loadOrCreate is authoritative: it throws when the item
    // vanished rather than letting the factory fall back to a file key.
    if (enableKeychain || existsSync(approvalKeychainMarkerPath(config.dataDir))) {
      return KeychainApprovalSigner.loadOrCreate(config, exec);
    }
    if (KeychainApprovalSigner.itemExists(config.dataDir, exec)) {
      // An item without its marker is ambiguous (pre-seeded or marker lost):
      // fail closed instead of adopting it or downgrading to a file key.
      throw new AppError(
        ERROR_CODES.unavailable,
        "approval Keychain state is ambiguous (item without marker, or Keychain unavailable); set IGPLAN_APPROVAL_KEYCHAIN=1 to adopt it",
      );
    }
  }
  return FileKeyStore.loadOrCreate(config);
}
