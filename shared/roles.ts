// Role matching, shared by the server and the browser so the two can't drift
// apart (ADR 0003 consequence).

import type { User } from './types.js';

// True if the user holds a role allowed by this shift type or outside shift
// type. One with no allowedRoles (empty/absent) is open to everyone.
export function hasRequiredRole(user: Pick<User, 'roles'>, t: { allowedRoles?: string[] }): boolean {
  if (!t.allowedRoles || t.allowedRoles.length === 0) return true;
  const roles = user.roles || [];
  return t.allowedRoles.some((r) => roles.includes(r));
}
