import {
  formatInr,
  getHotelOperationalDate,
  isLifetimeNoExpiryLicense,
  type LicenseStatus,
  type TenantContext,
} from "@proffkit/core";
import { Badge, Button, Card } from "@proffkit/ui";
import type { ReactNode } from "react";

export interface DesktopShellProps {
  tenant: TenantContext;
  licenseStatus: LicenseStatus;
  timezone: string;
}

export function DesktopReceptionShell({
  tenant,
  licenseStatus,
  timezone,
}: DesktopShellProps): ReactNode {
  const operationalDate = getHotelOperationalDate(timezone);
  const deskLifetime = isLifetimeNoExpiryLicense(licenseStatus);
  const walkInSample = formatInr(325_000n);

  return (
    <Card
      title="Proffkit Reception Desk"
      subtitle={`Hotel ${tenant.hotelId} • Operational Date: ${operationalDate}`}
    >
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <Badge tone={deskLifetime ? "success" : "info"}>{licenseStatus}</Badge>
        <Badge tone="info">{`Role: ${tenant.role}`}</Badge>
      </div>
      <p
        style={{ margin: "0 0 12px" }}
      >{`Default Walk-in Rate: ${walkInSample}`}</p>
      <Button variant="primary">New Walk-In Check-In</Button>
    </Card>
  );
}
