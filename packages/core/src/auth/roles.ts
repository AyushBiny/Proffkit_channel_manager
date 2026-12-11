export const STAFF_ROLES = ["OWNER", "MANAGER", "RECEPTIONIST"] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * Strictly 4-field authenticated tenant context propagated across API/services.
 */
export interface TenantContext {
  hotelId: string;
  userId: string;
  role: StaffRole;
  sessionVersion: number;
}
