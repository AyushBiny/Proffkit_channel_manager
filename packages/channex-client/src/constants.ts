export const CHANNEX_MASKED_PII = "***" as const;
export const CHANNEX_PAGE_LIMIT = 100 as const;
export const CHANNEX_MAX_PAGES = 50 as const;
export const CHANNEX_ARI_TIMEOUT_MS = 10_000 as const;
export const CHANNEX_STANDARD_TIMEOUT_MS = 15_000 as const;
export const CHANNEX_ARI_MAX_REQ_PER_MIN = 8 as const;
export const CHANNEX_ARI_WINDOW_SECONDS = 60 as const;

/**
 * Preserves an existing unmasked PII string when Channex returns the `"***"` masked placeholder
 * on historical/closed booking payloads.
 */
export function preserveUnmaskedPii(
  existing: string | null | undefined,
  incoming: string,
): string;
export function preserveUnmaskedPii(
  existing: string | null,
  incoming: string | null,
): string | null;
export function preserveUnmaskedPii(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined;
export function preserveUnmaskedPii(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string | null | undefined;
export function preserveUnmaskedPii(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string | null | undefined {
  if (
    incoming === CHANNEX_MASKED_PII &&
    typeof existing === "string" &&
    existing.length > 0
  ) {
    return existing;
  }
  return incoming;
}
