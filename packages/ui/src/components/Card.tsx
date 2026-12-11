import type { HTMLAttributes, ReactNode } from "react";
import { colors, radii, spacing } from "../tokens.js";

export interface CardProps extends HTMLAttributes<HTMLElement> {
  title?: string;
  subtitle?: string;
  children: ReactNode;
}

export function Card({
  title,
  subtitle,
  style,
  children,
  ...rest
}: CardProps): ReactNode {
  return (
    <section
      style={{
        backgroundColor: colors.surface.card,
        border: `1px solid ${colors.surface.border}`,
        borderRadius: radii.lg,
        padding: spacing.lg,
        ...style,
      }}
      {...rest}
    >
      {title ? (
        <header style={{ marginBottom: spacing.md }}>
          <h2
            style={{
              margin: 0,
              color: colors.text.primary,
              fontSize: 18,
              fontWeight: 600,
            }}
          >
            {title}
          </h2>
          {subtitle ? (
            <p
              style={{
                margin: "4px 0 0",
                color: colors.text.secondary,
                fontSize: 14,
              }}
            >
              {subtitle}
            </p>
          ) : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}
