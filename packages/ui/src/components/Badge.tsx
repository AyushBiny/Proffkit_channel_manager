import type { HTMLAttributes, ReactNode } from "react";
import { colors, radii, type StatusTone } from "../tokens.js";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: StatusTone;
  children: ReactNode;
}

const toneStyles: Record<StatusTone, { bg: string; fg: string }> = {
  success: { bg: colors.status.successBg, fg: colors.status.successText },
  warning: { bg: colors.status.warningBg, fg: colors.status.warningText },
  danger: { bg: colors.status.dangerBg, fg: colors.status.dangerText },
  info: { bg: colors.status.infoBg, fg: colors.status.infoText },
};

export function Badge({
  tone = "info",
  style,
  children,
  ...rest
}: BadgeProps): ReactNode {
  const palette = toneStyles[tone];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 10px",
        borderRadius: radii.pill,
        fontSize: 12,
        fontWeight: 600,
        backgroundColor: palette.bg,
        color: palette.fg,
        ...style,
      }}
      {...rest}
    >
      {children}
    </span>
  );
}
