import { demoShell } from "../lib/demo-shell";
import { cn } from "../lib/utils";

/**
 * The demo's note in place of a feature that needs a real instance (ADR 0132); nothing in the normal
 * build. `feature` names it where the surroundings don't.
 */
export function UnavailableInDemo({ feature, className }: { feature?: string; className?: string }) {
  if (!demoShell) return null;
  return <p className={cn("text-xs text-muted-foreground", className)}>{feature && <span className="font-medium text-foreground">{feature}: </span>}{demoShell.unavailable}</p>;
}
