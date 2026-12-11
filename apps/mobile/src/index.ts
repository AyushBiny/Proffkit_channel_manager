import {
  formatInr,
  getHotelOperationalDate,
  getHotelTodayDate,
  type TenantContext,
} from "@proffkit/core";
import {
  colors,
  nativeWindClasses,
  radii,
  spacing,
  typography,
} from "@proffkit/ui/tokens";

export interface MobileManagerDashboardModel {
  readonly hotelId: string;
  readonly role: TenantContext["role"];
  readonly todayDate: string;
  readonly operationalDate: string;
  readonly sampleArrDisplay: string;
  readonly theme: {
    readonly canvasBg: string;
    readonly brandPrimary: string;
    readonly cardRadius: number;
    readonly sectionGap: number;
    readonly headingFontSize: number;
    readonly containerClass: string;
  };
}

export function buildMobileManagerDashboard(
  tenant: TenantContext,
  timezone: string,
): MobileManagerDashboardModel {
  return {
    hotelId: tenant.hotelId,
    role: tenant.role,
    todayDate: getHotelTodayDate(timezone),
    operationalDate: getHotelOperationalDate(timezone),
    sampleArrDisplay: formatInr(540_000n),
    theme: {
      canvasBg: colors.surface.canvas,
      brandPrimary: colors.brand[600],
      cardRadius: radii.lg,
      sectionGap: spacing.md,
      headingFontSize: typography.size.xl,
      containerClass: nativeWindClasses.screenContainer,
    },
  };
}
