import { expect, test } from "@playwright/test";
import type { Comment, ServerMessage } from "@foxban/shared";
import { cardComments } from "../src/lib/apply-mutation";
import { mergeOlderPage, pageCursor } from "../src/lib/comment-pages";
import { createBoardReconciler } from "./reconciler-helpers";

const comment = (id: string, extra: Partial<Comment> = {}): Comment => ({
  id,
  cardId: "a",
  authorId: "u1",
  parentCommentId: null,
  deleted: false,
  body: id,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

function snapshot(count: number): Extract<ServerMessage, { type: "snapshot" }> {
  return {
    type: "snapshot",
    workflowRolesExplicit: false,
    columns: [],
    cards: [],
    archivedCards: [],
    checklistItems: [],
    attachments: [],
    commentCounts: { a: count },
    relations: [],
    labels: [],
    cardLabels: [],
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

test("loading the older page drops a placeholder the server deleted for good once its last reply went", () => {
  const session = createBoardReconciler("board");
  // The server holds R and O on the older page, and R's reply X and N on the newest, which carries R in for X.
  const edge = { createdAt: 10, id: "X" };
  session.applySnapshot(snapshot(4));
  session.installCardComments(
    "a",
    [
      comment("R", { createdAt: 2 }),
      comment("X", { parentCommentId: "R", createdAt: 10 }),
      comment("N", { createdAt: 11 }),
    ],
    edge,
  );

  // A peer deletes R (a placeholder: it has a reply), then X. O is not loaded, so the placeholder stays:
  // as far as this client knows, the server may hold another reply to R.
  session.receiveServerMessage({ type: "comment.delete", mutationId: "d1", id: "R", cardId: "a" } as ServerMessage);
  session.receiveServerMessage({ type: "comment.delete", mutationId: "d2", id: "X", cardId: "a" } as ServerMessage);
  expect(cardComments(session.getCacheState()!, "a").map((c) => [c.id, c.deleted])).toEqual([
    ["R", true],
    ["N", false],
  ]);

  // It held none, so it removed R for good. "Show older comments" reads the page below X without it.
  const page = { comments: [comment("O", { createdAt: 3 })], nextBefore: null };
  const known = session.getBaseState()!.comments.filter((c) => c.cardId === "a");
  session.installCardComments("a", mergeOlderPage(known, page, edge), pageCursor(page));
  expect(cardComments(session.getCacheState()!, "a").map((c) => c.id)).toEqual(["O", "N"]);
});

test("loading an older page keeps this client's own comment that the server has not echoed yet", () => {
  const session = createBoardReconciler("board");
  const edge = { createdAt: 10, id: "X" };
  session.applySnapshot(snapshot(2));
  session.installCardComments("a", [comment("X", { createdAt: 10 })], edge);
  // Sent with a clock behind the board's (it allows ten minutes), so it sorts into the older page's range.
  const mine = {
    type: "comment.create",
    mutationId: "m1",
    id: "mine",
    cardId: "a",
    authorId: "u1",
    parentCommentId: null,
    body: "mine",
    createdAt: 5,
  } as const;
  session.sendOptimistic(mine);

  // The page was read before the server took it: it is pending, not in the base the page is joined to.
  const page = { comments: [comment("O", { createdAt: 3 })], nextBefore: null };
  const known = session.getBaseState()!.comments.filter((c) => c.cardId === "a");
  session.installCardComments("a", mergeOlderPage(known, page, edge), pageCursor(page));
  expect(cardComments(session.getCacheState()!, "a").map((c) => c.id)).toEqual(["O", "mine", "X"]);

  // Its echo lands once.
  session.receiveServerMessage(mine);
  expect(session.hasPending("m1")).toBe(false);
  expect(cardComments(session.getCacheState()!, "a").map((c) => c.id)).toEqual(["O", "mine", "X"]);
});
