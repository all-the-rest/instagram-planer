/**
 * Signer selection for approval signing.
 *
 * Kept out of `signer.ts` on purpose: the interface module must not depend on
 * an implementation. This factory is the one place that knows which backends
 * exist; an OS-backed signer joins here in a later increment (#31).
 */
import type { AppConfig } from "../core/config.ts";
import { FileKeyStore } from "./keystore.ts";
import type { ApprovalSigner } from "./signer.ts";

/** The best signer this host can provide; the file key until an OS backend lands. */
export function loadApprovalSigner(config: AppConfig): ApprovalSigner {
  return FileKeyStore.loadOrCreate(config);
}
