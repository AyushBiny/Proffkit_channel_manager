/**
 * Mobile-safe Tailwind + NativeWind design tokens for @proffkit/ui/tokens.
 * Contains strictly pure constants and types — ZERO DOM or HTML primitives.
 */

export const colors = {
  brand: {
    50: "#eff6ff",
    100: "#dbeafe",
    500: "#2563eb",
    600: "#1d4ed8",
    700: "#1e40af",
    900: "#1e3a8a",
  },
  surface: {
    canvas: "#f8fafc",
    card: "#ffffff",
    elevated: "#f1f5f9",
    border: "#e2e8f0",
  },
  text: {
    primary: "#0f172a",
    secondary: "#475569",
    muted: "#64748b",
    inverse: "#ffffff",
  },
  status: {
    successBg: "#dcfce7",
    successText: "#166534",
    warningBg: "#fef3c7",
    warningText: "#92400e",
    dangerBg: "#fee2e2",
    dangerText: "#991b1b",
    infoBg: "#e0f2fe",
    infoText: "#075985",
  },
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  "2xl": 48,
} as const;

export const radii = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 9999,
} as const;

export const typography = {
  fontFamily: {
    sans: "Inter, system-ui, sans-serif",
    mono: "JetBrains Mono, ui-monospace, monospace",
  },
  size: {
    xs: 12,
    sm: 14,
    base: 16,
    lg: 18,
    xl: 22,
    "2xl": 28,
  },
  weight: {
    regular: "400",
    medium: "500",
    semibold: "600",
    bold: "700",
  },
} as const;

export const nativeWindClasses = {
  screenContainer: "flex-1 bg-slate-50 px-4 py-6",
  cardSurface: "rounded-xl border border-slate-200 bg-white p-4",
  headingText: "text-xl font-semibold text-slate-900",
  bodyText: "text-sm text-slate-600",
  badgeSuccess:
    "rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-medium text-green-800",
  badgeWarning:
    "rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800",
  badgeNeutral:
    "rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700",
} as const;

export const tokens = {
  colors,
  spacing,
  radii,
  typography,
  nativeWindClasses,
} as const;

export type DesignTokens = typeof tokens;
export type StatusTone = "success" | "warning" | "danger" | "info";
