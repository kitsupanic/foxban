/**
 * The starting board of a parity table (mutation-parity.ts, history-parity.ts). The API suites seed it into a BoardDO's
 * SQLite (`seed` in apps/api/test/parity-board.ts), the web suites save it as a demo board (`demoBoardFrom` in
 * apps/web/test/demo-helpers.ts). A field left out takes the value a new row gets.
 */

import type { Card, CardLabel, CardRelation, ChecklistItem, Column, Label } from "../src/index";

export type ParityBoard = {
  columns: readonly (Pick<Column, "id" | "title" | "position"> & { starting: boolean; completed: boolean })[];
  /** Whether an admin chose the workflow roles; true when left out. */
  workflowRolesExplicit?: boolean;
  /** `archived` cards were archived from their `columnId`. Left out: no description, medium priority, no assignee or due date. */
  cards: readonly (Pick<Card, "id" | "columnId" | "title" | "position" | "taskNumber" | "taskType"> &
    Partial<Pick<Card, "description" | "priority" | "assigneeId" | "dueDate">> & { archived: boolean })[];
  relations: readonly CardRelation[];
  checklistItems: readonly ChecklistItem[];
  /** Left out: a root, not deleted, its body "Hello" (empty once deleted), written at 1. */
  comments: readonly {
    id: string;
    cardId: string;
    authorId: string;
    parentCommentId?: string | null;
    deleted?: boolean;
    body?: string;
    createdAt?: number;
  }[];
  labels: readonly Label[];
  cardLabels: readonly CardLabel[];
  nextTaskNumber: number;
};

/** A card's fields with the ones its board left out filled in. */
export function parityCard(card: ParityBoard["cards"][number]) {
  return { description: "", priority: "medium" as const, assigneeId: null, dueDate: null, ...card };
}

/** A comment's fields with the ones its board left out filled in. */
export function parityComment(comment: ParityBoard["comments"][number]) {
  const deleted = comment.deleted ?? false;
  return {
    ...comment,
    parentCommentId: comment.parentCommentId ?? null,
    deleted,
    body: comment.body ?? (deleted ? "" : "Hello"),
    createdAt: comment.createdAt ?? 1,
  };
}
