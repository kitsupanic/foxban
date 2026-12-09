import { useEffect, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import type { BoardState } from "../lib/apply-mutation";
import type { AuthoredOperation, AuthoredState } from "../lib/authored-operation";
import { Button } from "./ui/button";
import { trapTab } from "../lib/focus";
import { isComposing } from "../lib/keyboard";

/** The chosen columns, and the roles the choice was made against: the board refuses one made against a stale view. */
export type WorkflowChoice = {
  startingColumnId: string;
  completedColumnId: string;
  expectedStartingColumnId: string | null;
  expectedCompletedColumnId: string | null;
};

/** Which column starts new subtasks and which means done. No column title is interpreted as workflow semantics. */
export function WorkflowSettings({
  state,
  save,
  connected,
  onClose,
}: {
  state: BoardState;
  save: AuthoredState<WorkflowChoice> & Pick<AuthoredOperation<WorkflowChoice>, "start" | "discard">;
  connected: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const startId = useId();
  const doneId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLSelectElement>(null);
  const currentStart = state.columns.find((c) => c.starting)?.id ?? "";
  const currentDone = state.columns.find((c) => c.completed)?.id ?? "";
  // Until the first change the fields follow the board; from then on they, and the roles they were chosen against, stay put.
  const live: WorkflowChoice = {
    startingColumnId: currentStart,
    completedColumnId: currentDone,
    expectedStartingColumnId: currentStart || null,
    expectedCompletedColumnId: currentDone || null,
  };
  const [edited, setEdited] = useState<WorkflowChoice | null>(null);
  const choice = edited ?? live;
  const { startingColumnId: start, completedColumnId: done } = choice;
  const pending = save.status === "pending" || save.status === "uncertain";
  const change = (next: Partial<WorkflowChoice>) => {
    if (save.status === "failed") save.discard();
    setEdited({ ...choice, ...next });
  };
  const same = start !== "" && start === done;
  const valid = start !== "" && done !== "" && !same;
  const toComplete = state.cards.filter((c) => c.columnId === done && !c.subtaskDone).length;
  const toReopen = state.cards.filter((c) => c.columnId !== done && c.subtaskDone).length;
  const options = state.columns.map((c) => (
    <option key={c.id} value={c.id}>
      {c.title}
    </option>
  ));

  useEffect(() => {
    startRef.current?.focus();
  }, []);

  // A refused choice is dropped, so the fields show the roles there are now.
  useEffect(() => {
    if (save.failure === "rejected") setEdited(null);
  }, [save.failure]);

  // Same Escape + focus-trap shell as the other board dialogs: nothing closes it while a save is unsettled, because
  // closing discards the save and a refusal would then have nowhere to show.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isComposing(event)) {
        if (pending) return;
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      trapTab(event, panelRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending, onClose]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (valid && connected) save.start(choice);
  };

  return (
    <div
      className="boards-dialog-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="boards-dialog-panel">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close dialog"
          disabled={pending}
          onClick={onClose}
          className="boards-dialog-close"
        >
          <X aria-hidden="true" />
        </Button>
        <h2 id={titleId}>Workflow settings</h2>
        <p>Each subtask keeps its own status. Pick where new subtasks start and which column means done.</p>
        <form onSubmit={submit} className="boards-dialog-form">
          <label htmlFor={startId}>Starting status</label>
          <select
            ref={startRef}
            id={startId}
            value={start}
            disabled={pending}
            onChange={(e) => change({ startingColumnId: e.target.value })}
          >
            <option value="">Choose column</option>
            {options}
          </select>
          <span className="boards-dialog-hint">New subtasks land here.</span>
          <label htmlFor={doneId}>Completed status</label>
          <select
            id={doneId}
            value={done}
            disabled={pending}
            onChange={(e) => change({ completedColumnId: e.target.value })}
          >
            <option value="">Choose column</option>
            {options}
          </select>
          <span className="boards-dialog-hint">Subtasks in this column count as done.</span>
          {same && (
            <p role="alert" className="boards-dialog-error">
              Pick two different columns.
            </p>
          )}
          {valid && done !== currentDone && (
            <p role="status" className="boards-dialog-hint">
              {toComplete + toReopen === 0
                ? "No subtask changes status."
                : `${toComplete} subtask${toComplete === 1 ? "" : "s"} will be marked done and ${toReopen} reopened.`}{" "}
              No cards move.
            </p>
          )}
          {save.error && (
            <p role="alert" className="boards-dialog-error">
              {save.error}
            </p>
          )}
          {save.status === "uncertain" && (
            <p role="status" className="boards-dialog-hint">
              Checking whether the change was saved…
            </p>
          )}
          {!connected && (
            <p role="status" className="boards-dialog-hint">
              Reconnecting… you can save once the board is live.
            </p>
          )}
          <div className="boards-dialog-actions">
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || !connected || pending}>
              Save workflow columns
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
