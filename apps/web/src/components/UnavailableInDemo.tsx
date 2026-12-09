import type { ReactNode } from "react";
import { demoShell } from "../lib/demo-shell";
import { cn } from "../lib/utils";

/**
 * A feature that needs a real instance (ADR 0021): `children` in the normal build (nothing when there
 * are none), the demo's note in their place in the demo. `feature` names it where the surroundings don't.
 */
export function UnavailableInDemo({
  feature,
  className,
  children,
}: {
  feature?: string;
  className?: string;
  children?: ReactNode;
}) {
  if (!demoShell) return children;
  return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      {feature && <span className="font-medium text-foreground">{feature}: </span>}
      {demoShell.unavailable}
    </p>
  );
}
