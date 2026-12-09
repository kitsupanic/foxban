import { MoreHorizontal } from "lucide-react";
import { Button } from "./ui/button";
import { useMenuButton } from "../lib/menu-button";
import { demoShell } from "../lib/demo-shell";

export interface CardActionsMenuProps {
  onTransfer: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

export function CardActionsMenu({ onTransfer, triggerRef: externalTriggerRef }: CardActionsMenuProps) {
  // An outside press only closes this menu: in the card modal a backdrop press does not also close the card.
  const { open, setOpen, rootRef, triggerRef, onKeyDown } = useMenuButton({
    triggerRef: externalTriggerRef,
    preventOutsidePointerDefault: true,
  });

  return (
    <div ref={rootRef} className="relative" onKeyDown={onKeyDown}>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Card actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="text-muted-foreground hover:text-foreground pointer-coarse:size-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </Button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-20 mt-1 min-w-36 overflow-hidden rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-popover"
        >
          {demoShell ? (
            // The demo has one board, so there is nowhere to transfer to (ADR 0021).
            // A button, since React focuses only form controls on autoFocus: the note is heard on opening.
            <button
              type="button"
              role="menuitem"
              aria-disabled="true"
              tabIndex={-1}
              autoFocus
              className="grid w-full gap-px px-2 py-1.5 text-left text-xs text-muted-foreground focus:bg-accent focus:outline-none"
            >
              Transfer card<small className="text-[10px] opacity-80">{demoShell.unavailable}</small>
            </button>
          ) : (
            <Button
              type="button"
              role="menuitem"
              variant="ghost"
              size="sm"
              autoFocus
              onClick={() => {
                setOpen(false);
                onTransfer();
              }}
              className="h-8 w-full justify-start px-2 font-normal text-popover-foreground hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus:outline-none"
            >
              Transfer card
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
