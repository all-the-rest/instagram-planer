/**
 * Explicit operator consent before consequential operational changes.
 *
 * Consent is persisted in the private settings table and checked at the CLI
 * boundary (see `src/cli.ts`). An agent or an external script can never grant
 * it implicitly: without a stored grant, `--yes` or an interactive answer it
 * fails closed with an AppError(policy).
 */

import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Repository } from "../store/repository.ts";

export const CONSENT_ACTIONS = [
  "link_meta_account",
  "start_tunnel",
  "first_external_transfer",
  "mount_source",
  "change_os_permissions",
  "create_recurring_cost",
] as const;

export type ConsentAction = (typeof CONSENT_ACTIONS)[number];

export interface ConsentOptions {
  /** Non-interactive operator confirmation (CLI `--yes`). */
  confirmed?: boolean;
  /** A human is present and may be asked. */
  interactive?: boolean;
  /** Prompt seam; resolved by the CLI from stdin. */
  ask?: (question: string) => Promise<boolean>;
}

export interface ConsentState {
  action: ConsentAction;
  granted: boolean;
}

function assertAction(action: string): ConsentAction {
  if (!(CONSENT_ACTIONS as readonly string[]).includes(action)) {
    throw new AppError(ERROR_CODES.validation, `unknown consent action: ${action}`);
  }
  return action as ConsentAction;
}

const keyOf = (action: ConsentAction): string => `consent.${action}`;

/** Non-interactive check for a stored grant (used by API routes and CLIs). */
export function hasConsent(repo: Repository, action: string): boolean {
  return repo.getSetting<boolean>(keyOf(assertAction(action)), false) === true;
}

/** Require a stored grant, `--yes`, or an interactive yes; otherwise throw. */
export async function requireConsent(
  repo: Repository,
  action: string,
  options: ConsentOptions = {},
): Promise<void> {
  const checked = assertAction(action);
  const key = keyOf(checked);
  if (hasConsent(repo, checked)) return;
  if (options.confirmed === true) {
    repo.setSetting(key, true);
    return;
  }
  if (options.interactive === true && options.ask !== undefined) {
    const question = `Operator consent required for ${checked}. Grant? [y/N] `;
    if (await options.ask(question)) {
      repo.setSetting(key, true);
      return;
    }
  }
  throw new AppError(ERROR_CODES.policy,
    `operator consent required for ${checked} (run interactively or pass --yes)`, { action: checked });
}

/** Explicit grant/revoke commands (host CLI only). */
export function grantConsent(repo: Repository, action: string): void {
  repo.setSetting(keyOf(assertAction(action)), true);
}

export function revokeConsent(repo: Repository, action: string): void {
  repo.setSetting(keyOf(assertAction(action)), false);
}

export function listConsent(repo: Repository): ConsentState[] {
  return CONSENT_ACTIONS.map((action) => ({
    action,
    granted: repo.getSetting<boolean>(keyOf(action), false) === true,
  }));
}
