import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";

/**
 * The menu-button behaviour the board, card and column action menus share: an
 * outside press or Escape closes the menu and returns focus to its trigger;
 * ArrowDown opens it; ArrowUp/ArrowDown/Home/End rove over its menu items.
 * Put `rootRef` and `onKeyDown` on the element wrapping both trigger and menu.
 */
export function useMenuButton({
  triggerRef: externalTriggerRef,
  preventOutsidePointerDefault = false,
}: {
  /** A caller-owned trigger ref, for a parent that returns focus to it later. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Swallow the outside press that closes the menu, so it does nothing else. */
  preventOutsidePointerDefault?: boolean;
} = {}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const internalTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        if (preventOutsidePointerDefault) event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, triggerRef, preventOutsidePointerDefault]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (!open) return;
      event.stopPropagation();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (!open) {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      setOpen(true);
      return;
    }
    event.preventDefault();
    const items = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    // With no item focused, Down goes to the first item and Up to the last.
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : index === -1
            ? step === 1
              ? 0
              : items.length - 1
            : (index + step + items.length) % items.length;
    items[next]?.focus();
  };

  return { open, setOpen, close, rootRef, triggerRef, onKeyDown };
}
