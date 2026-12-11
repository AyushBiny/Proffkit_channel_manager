import {
  ForbiddenError,
  type StaffRole,
  UnauthorizedError,
} from "@proffkit/core";
import type { FastifyRequest, preHandlerHookHandler } from "fastify";

/**
 * Route `preHandler` enforcing exact `StaffRole` membership on `request.tenant`.
 * Strictly checks `allowedRoles.includes(request.tenant.role)` — never numeric ranks or raw strings.
 */
export function requireRole(
  allowedRoles: readonly StaffRole[],
): preHandlerHookHandler {
  const allowedSet = [...allowedRoles];

  return async function requireRolePreHandler(
    request: FastifyRequest,
  ): Promise<void> {
    const tenant = request.tenant;
    if (tenant === undefined) {
      throw new UnauthorizedError("Authentication required");
    }

    if (!allowedSet.includes(tenant.role)) {
      throw new ForbiddenError("Insufficient role permissions", {
        role: [
          `Role "${tenant.role}" is not authorized. Allowed roles: ${allowedSet.join(", ")}`,
        ],
      });
    }
  };
}
