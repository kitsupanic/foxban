import { expect, test } from "@playwright/test";
import type { Comment, ServerMessage } from "@foxban/shared";
import { createBoardReconciler } from "./reconciler-helpers";

const comment = (id: string, extra: Partial<Comment> = {}): Comment => ({
  id, cardId: "a", authorId: "u1", parentCommentId: null, deleted: false, body: id, createdAt: 1, updatedAt: 1, ...extra,
});

function snapshot(count: number): Extract<ServerMessage, { type: "snapshot" }> {
  return {
    type: "snapshot", workflowRolesExplicit: false, columns: [], cards: [], archivedCards: [],
    checklistItems: [], attachments: [], commentCounts: { a: count }, relations: [], labels: [], cardLabels: [],
  };
}

const deleteReply = { type: "comment.delete", mutationId: "d1", id: "r2", cardId: "a" } as ServerMessage;
const tombstone = comment("root", { deleted: true, body: "" });
const newestReply = comment("r2", { parentCommentId: "root", createdAt: 3 });

test("deleting the last loaded reply keeps the tombstone while an older reply may sit on an unloaded page", () => {
  const session = createBoardReconciler("board");
  // The server has root (deleted), r1 and r2; the newest page holds r2 and carries its parent, not r1.
  session.applySnapshot(snapshot(2));
  session.installCardComments("a", [tombstone, newestReply]);
  session.receiveServerMessage(deleteReply);
  expect(session.getBaseState()!.comments.map((c) => c.id)).toEqual(["root"]);
});

test("deleting the last reply of a fully loaded thread still removes its tombstone", () => {
  const session = createBoardReconciler("board");
  session.applySnapshot(snapshot(1));
  session.installCardComments("a", [tombstone, newestReply]);
  session.receiveServerMessage(deleteReply);
  expect(session.getBaseState()!.comments).toEqual([]);
});
