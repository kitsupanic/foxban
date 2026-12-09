import type { Active, Announcements, Over, ScreenReaderInstructions } from "@dnd-kit/core";
import { buildSubtaskHierarchy } from "@foxban/shared";
import { sortedColumns, type BoardState } from "./apply-mutation";
import { cardDropPeers, resolveCardDrop } from "./card-drop";

// dnd-kit's defaults read raw ids ("Picked up draggable item 3f2a…"). These name
// the card or column and say where a drop would land, using the same drop rules
// the board applies, so a keyboard lift is not blind.

/** Matches the board's KeyboardSensor: Space or Enter lifts and drops, Escape cancels. */
export const dragInstructions: ScreenReaderInstructions = {
  draggable:
    "To pick up a card or column, press Space or Enter. " +
    "While dragging a card, use Up and Down to move it within its column and Left and Right to move it to another column. " +
    "While dragging a column, use the arrow keys to move it along the board. " +
    "Press Space or Enter again to drop, or Escape to cancel.",
};

type Side = "before" | "after" | undefined;

const COLUMN_DROP = "column-drop:";

const quoted = (title: string) => `"${title}"`;

function isColumn(state: BoardState, id: string, type: unknown) {
  return type === "column" || (type === undefined && state.columns.some((column) => column.id === id));
}

function columnName(state: BoardState, id: string) {
  return quoted(state.columns.find((column) => column.id === id)?.title ?? "Untitled");
}

/** `card "Title"` or `column "Title"`, lower-case for mid-sentence use. */
function subject(state: BoardState, id: string, type: unknown) {
  if (isColumn(state, id, type)) return `column ${columnName(state, id)}`;
  return `card ${quoted(state.cards.find((card) => card.id === id)?.title ?? "Untitled")}`;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Where a card dropped on `overId` would land, or null when the drop leaves it in place. */
export function describeCardDrop(state: BoardState, cardId: string, overId: string, side?: Side): string | null {
  const hierarchy = buildSubtaskHierarchy(state.cards, state.relations);
  const drop = resolveCardDrop(state, hierarchy, cardId, overId, side);
  if (!drop) return null;
  const peers = cardDropPeers(state, hierarchy, cardId, drop.columnId).filter((card) => card.id !== cardId);
  const position = peers.filter((card) => card.position < drop.position).length + 1;
  const parentId = hierarchy.parentByChild.get(cardId);
  const parent =
    parentId === undefined
      ? undefined
      : state.cards.find((card) => card.id === parentId && card.columnId === drop.columnId);
  const under = parent ? ` under card ${quoted(parent.title)}` : "";
  return `column ${columnName(state, drop.columnId)}, position ${position} of ${peers.length + 1}${under}`;
}

/** Where a column dropped on `overId` would land, or null when it stays put. */
export function describeColumnDrop(state: BoardState, columnId: string, overId: string): string | null {
  let target = overId.startsWith(COLUMN_DROP) ? overId.slice(COLUMN_DROP.length) : overId;
  target = state.cards.find((card) => card.id === target)?.columnId ?? target;
  const ordered = sortedColumns(state);
  const index = ordered.findIndex((column) => column.id === target);
  if (index === -1 || target === columnId) return null;
  return `position ${index + 1} of ${ordered.length}`;
}

function describe(state: BoardState, active: Active, over: Over | null, side: Side) {
  const id = String(active.id);
  const type = active.data.current?.type;
  const name = capitalized(subject(state, id, type));
  if (!over) return { name, where: null };
  const where = isColumn(state, id, type)
    ? describeColumnDrop(state, id, String(over.id))
    : describeCardDrop(state, id, String(over.id), side);
  return { name, where };
}

/** Announcements read from the live board on each event; `read` returns the current state and pointer drop side. */
export function dragAnnouncements(read: () => { state: BoardState | undefined; side?: Side }): Announcements {
  // A lift is first "over" its own body; announcing that would talk over the pick-up.
  let moved = false;
  return {
    onDragStart({ active }) {
      moved = false;
      const { state } = read();
      if (!state) return undefined;
      return `Picked up ${subject(state, String(active.id), active.data.current?.type)}.`;
    },
    onDragOver({ active, over }) {
      const { state, side } = read();
      if (!state) return undefined;
      if (!moved && over?.id === active.id) return undefined;
      moved = true;
      const { name, where } = describe(state, active, over, side);
      if (!over) return `${name} is no longer over a drop position.`;
      return where ? `${name} is over ${where}.` : `${name} is over its current position.`;
    },
    onDragEnd({ active, over }) {
      const { state, side } = read();
      if (!state) return undefined;
      const { name, where } = describe(state, active, over, side);
      return where ? `${name} was dropped at ${where}.` : `${name} was dropped in its current position.`;
    },
    onDragCancel({ active }) {
      const { state } = read();
      if (!state) return undefined;
      return `Dragging was cancelled. ${capitalized(subject(state, String(active.id), active.data.current?.type))} returned to its original position.`;
    },
  };
}
