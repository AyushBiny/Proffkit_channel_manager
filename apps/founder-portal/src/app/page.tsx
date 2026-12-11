import {
  formatInr,
  getHotelOperationalDate,
  isLifetimeNoExpiryLicense,
  type LicenseStatus,
} from "@proffkit/core";
import { Badge, Button, Card } from "@proffkit/ui";
import type { ReactNode } from "react";

export default function FounderPortalHomePage(): ReactNode {
  const operationalDate = getHotelOperationalDate("Asia/Kolkata");
  const lifetimeLicense: LicenseStatus = "DESK_ONLY_OWNED";
  const amcFeeDisplay = formatInr(1_200_000n);

  return (
    <main style={{ maxWidth: 880, margin: "0 auto", padding: 32 }}>
      <Card
        title="Proffkit Founder Operations Portal"
        subtitle={`Operational Night-Audit Date (Asia/Kolkata): ${operationalDate}`}
      >
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Badge tone="success">
            {isLifetimeNoExpiryLicense(lifetimeLicense)
              ? "DESK_ONLY_OWNED: Lifetime No-Expiry"
              : lifetimeLicense}
          </Badge>
          <Badge tone="info">{`Standard AMC: ${amcFeeDisplay}`}</Badge>
        </div>
        <Button variant="secondary">Inspect Fleet Health</Button>
      </Card>
    </main>
  );
}
