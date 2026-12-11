export const WEBSITE_TEMPLATE_IDS = [
  "tpl_01",
  "tpl_02",
  "tpl_03",
  "tpl_04",
  "tpl_05",
  "tpl_06",
  "tpl_07",
  "tpl_08",
  "tpl_09",
  "tpl_10",
  "tpl_11",
  "tpl_12",
  "tpl_13",
  "tpl_14",
  "tpl_15",
  "tpl_16",
  "tpl_17",
  "tpl_18",
  "tpl_19",
  "tpl_20",
  "tpl_21",
  "tpl_22",
  "tpl_23",
  "tpl_24",
  "tpl_25",
  "tpl_26",
  "tpl_27",
  "tpl_28",
  "tpl_29",
  "tpl_30",
  "tpl_31",
  "tpl_32",
  "tpl_33",
  "tpl_34",
  "tpl_35",
  "tpl_36",
  "tpl_37",
  "tpl_38",
  "tpl_39",
  "tpl_40",
  "tpl_41",
  "tpl_42",
  "tpl_43",
  "tpl_44",
  "tpl_45",
  "tpl_46",
  "tpl_47",
  "tpl_48",
  "tpl_49",
  "tpl_50",
] as const;

export type WebsiteTemplateId = (typeof WEBSITE_TEMPLATE_IDS)[number];

export type WebsiteTemplateCategory =
  | "boutique"
  | "resort"
  | "business"
  | "hostel"
  | "heritage";

export interface WebsiteTemplateDefinition {
  readonly id: WebsiteTemplateId;
  readonly name: string;
  readonly category: WebsiteTemplateCategory;
  readonly supportsDirectBooking: boolean;
  readonly version: string;
}

const CATEGORIES: readonly WebsiteTemplateCategory[] = [
  "boutique",
  "resort",
  "business",
  "hostel",
  "heritage",
];

function buildRegistry(): Readonly<
  Record<WebsiteTemplateId, WebsiteTemplateDefinition>
> {
  const entries = WEBSITE_TEMPLATE_IDS.map((id, index) => {
    const category = CATEGORIES[index % CATEGORIES.length] ?? "boutique";
    const numberLabel = String(index + 1).padStart(2, "0");
    const definition: WebsiteTemplateDefinition = {
      id,
      name: `Proffkit Template ${numberLabel}`,
      category,
      supportsDirectBooking: true,
      version: "0.2.0",
    };
    return [id, definition] as const;
  });

  return Object.fromEntries(entries) as Readonly<
    Record<WebsiteTemplateId, WebsiteTemplateDefinition>
  >;
}

export const WEBSITE_TEMPLATES: Readonly<
  Record<WebsiteTemplateId, WebsiteTemplateDefinition>
> = buildRegistry();

const TEMPLATE_ID_SET: ReadonlySet<string> = new Set<string>(
  WEBSITE_TEMPLATE_IDS,
);

export function isValidTemplateId(id: string): id is WebsiteTemplateId {
  return TEMPLATE_ID_SET.has(id);
}

export function getWebsiteTemplate(
  id: string,
): WebsiteTemplateDefinition | undefined {
  if (!isValidTemplateId(id)) {
    return undefined;
  }
  return WEBSITE_TEMPLATES[id];
}

export function listWebsiteTemplates(): readonly WebsiteTemplateDefinition[] {
  return WEBSITE_TEMPLATE_IDS.map((id) => WEBSITE_TEMPLATES[id]);
}
