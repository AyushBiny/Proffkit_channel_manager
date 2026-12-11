import {
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  calculateGstPaise,
  formatInr,
  getHotelTodayDate,
} from "@proffkit/core";
import { Badge, Button, Card } from "@proffkit/ui";
import {
  getWebsiteTemplate,
  listWebsiteTemplates,
} from "@proffkit/website-templates";
import type { ReactNode } from "react";

export default function WebsiteHomePage(): ReactNode {
  const templates = listWebsiteTemplates();
  const featuredTemplate = getWebsiteTemplate("tpl_01");
  const hotelDate = getHotelTodayDate("Asia/Kolkata");
  const baseTariffPaise = 450_000n;
  const gstPaise = calculateGstPaise(baseTariffPaise);
  const totalRateDisplay = formatInr(baseTariffPaise + gstPaise);

  return (
    <main style={{ maxWidth: 880, margin: "0 auto", padding: 32 }}>
      <Card
        title="Proffkit Direct Booking Storefront"
        subtitle={`Hotel Date (Asia/Kolkata): ${hotelDate}`}
      >
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Badge tone="success">{`${templates.length} Templates Active`}</Badge>
          <Badge tone="info">
            {featuredTemplate ? featuredTemplate.name : "Default Template"}
          </Badge>
          <Badge tone="info">
            {`${CHANNEX_ALLOWED_PROPERTY_TYPES.length} Property Types`}
          </Badge>
        </div>
        <p style={{ margin: "0 0 16px" }}>
          Sample Direct Rate (incl. GST): <strong>{totalRateDisplay}</strong>
        </p>
        <Button variant="primary">Book Direct</Button>
      </Card>
    </main>
  );
}
