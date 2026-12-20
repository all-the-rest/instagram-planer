import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Human roles for the shared-instance mode (#53).
 *
 * The role is *resolved per request* from the groups the trusted proxy asserts
 * on that request - never stored in the session and never taken from a request
 * body. The mapping is operator configuration read at server start.
 */
export const ROLES = ["viewer", "editor", "operator"] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { viewer: 0, editor: 1, operator: 2 };

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/** True when `role` is at least `minimum`; a null role has no authority. */
export function roleAtLeast(role: Role | null, minimum: Role): boolean {
  return role !== null && RANK[role] >= RANK[minimum];
}

/**
 * Parse `IGPLAN_ROLE_MAP` (`group=role,group2=role`). Unknown role names,
 * empty groups and duplicate groups are startup errors, not silent defaults.
 */
export function parseRoleMap(value: string | undefined): Map<string, Role> {
  const mapping = new Map<string, Role>();
  for (const entry of (value ?? "").split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const separator = trimmed.lastIndexOf("=");
    if (separator <= 0 || separator === trimmed.length - 1) {
      throw new AppError(ERROR_CODES.usage, `role map entry must be group=role: ${trimmed}`);
    }
    const group = trimmed.slice(0, separator).trim();
    const role = trimmed.slice(separator + 1).trim();
    if (group === "") throw new AppError(ERROR_CODES.usage, "role map group must not be empty");
    if (!isRole(role)) {
      throw new AppError(ERROR_CODES.usage, `unknown role in role map: ${role} (expected ${ROLES.join(", ")})`);
    }
    if (mapping.has(group)) {
      throw new AppError(ERROR_CODES.usage, `group appears twice in role map: ${group}`);
    }
    mapping.set(group, role);
  }
  return mapping;
}

/**
 * Highest mapped role of the asserted groups; everyone unmapped is a viewer.
 * Unknown groups never grant a role, and the order of the header is irrelevant.
 */
export function roleForGroups(groups: readonly string[], mapping: ReadonlyMap<string, Role>): Role {
  let role: Role = "viewer";
  for (const group of groups) {
    const mapped = mapping.get(group.trim());
    if (mapped !== undefined && RANK[mapped] > RANK[role]) role = mapped;
  }
  return role;
}
