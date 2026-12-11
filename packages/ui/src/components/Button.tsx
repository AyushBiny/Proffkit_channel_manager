import type { ButtonHTMLAttributes, ReactNode } from "react";
import { colors, radii } from "../tokens.js";

export type ButtonVariant = "primary" | "secondary" | "ghost";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  children: ReactNode;
}

const variantStyles: Record<
  ButtonVariant,
  { backgroundColor: string; color: string; borderColor: string }
> = {
  primary: {
    backgroundColor: colors.brand[600],
    color: colors.text.inverse,
    borderColor: colors.brand[600],
  },
  secondary: {
    backgroundColor: colors.surface.card,
    color: colors.text.primary,
    borderColor: colors.surface.border,
  },
  ghost: {
    backgroundColor: "transparent",
    color: colors.brand[600],
    borderColor: "transparent",
  },
};

export function Button({
  variant = "primary",
  type = "button",
  style,
  children,
  ...rest
}: ButtonProps): ReactNode {
  const palette = variantStyles[variant];
  return (
    <button
      type={type}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "8px 16px",
        borderRadius: radii.md,
        borderWidth: 1,
        borderStyle: "solid",
        fontWeight: 600,
        cursor: "pointer",
        backgroundColor: palette.backgroundColor,
        color: palette.color,
        borderColor: palette.borderColor,
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}
