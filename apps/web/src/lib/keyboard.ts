import { useEffect } from "react";

// True while the key press belongs to an IME composition (Japanese, Chinese,
// Korean input): the Enter that confirms a candidate or the Escape that drops
// one must not also submit or cancel the field. Safari reports the confirming
// Enter after composition ends, with only keyCode 229 to tell it apart.
export function isComposing(event: {
  keyCode: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing: boolean };
}): boolean {
  return (event.nativeEvent?.isComposing ?? event.isComposing ?? false) || event.keyCode === 229;
}

/** Escape closes the open dialog; `enabled` is false while there is none, or while its request is out. */
export function useEscape(onEscape: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onEscape, enabled]);
}
