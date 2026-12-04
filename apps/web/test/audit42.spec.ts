import { expect, test } from "@playwright/test";
import { QueryClient } from "@tanstack/react-query";
import type { Comment, ServerMessage } from "@foxban/shared";
import type { CommentCursor } from "../src/lib/comment-pages";
import { initials } from "../src/lib/initials";
import { deleteWorkspaceRequest, requestFailureText } from "../src/lib/workspaces";
import { createBoardReconciler } from "./reconciler-helpers";

const comment = (id: string, createdAt: number, extra: Partial<Comment> = {}): Comment => ({
  id, cardId: "a", authorId: "u1", parentCommentId: null, deleted: false, body: id, createdAt, updatedAt: createdAt, ...extra,
});

function snapshot(count: number): Extract<ServerMessage, { type: "snapshot" }> {
  return {
    type: "snapshot", workflowRolesExplicit: false, columns: [], cards: [], archivedCards: [],
    checklistItems: [], attachments: [], commentCounts: { a: count }, relations: [], labels: [], cardLabels: [],
  };
}

const deleteReply = { type: "comment.delete", mutationId: "d1", id: "r", cardId: "a" } as ServerMessage;

function afterDeletingReply(count: number, loaded: Comment[], loadedTo?: CommentCursor | null): string[] {
  const session = createBoardReconciler("board");
  session.applySnapshot(snapshot(count));
  session.installCardComments("a", loaded, loadedTo);
  session.receiveServerMessage(deleteReply);
  return session.getBaseState()!.comments.map((c) => c.id);
}

test("deleting a thread's last reply removes its tombstone when a loaded reply shows the thread is inside the loaded range", () => {
  // Older comments sit unloaded (the card counts 150), but reply y is older than the tombstone and never carried,
  // so the tombstone is a page member and its replies, all newer than it, are loaded.
  const loaded = [
    comment("x", 1), comment("y", 2, { parentCommentId: "x" }),
    comment("p", 3, { deleted: true, body: "" }), comment("r", 4, { parentCommentId: "p" }),
  ];
  expect(afterDeletingReply(150, loaded)).toEqual(["x", "y"]);
});

test("a tombstone carried in as a parent stays while an older reply of it may be unloaded", () => {
  // p and x are both carried parents, older than every page member; a loaded root proves nothing.
  const loaded = [
    comment("x", 0), comment("p", 1, { deleted: true, body: "" }),
    comment("rx", 5, { parentCommentId: "x" }), comment("r", 6, { parentCommentId: "p" }),
  ];
  expect(afterDeletingReply(150, loaded)).toEqual(["x", "p", "rx"]);
});

test("a tie on createdAt is ordered by id, as the server pages", () => {
  const tombstone = comment("p", 3, { deleted: true, body: "" });
  const reply = comment("r", 4, { parentCommentId: "p" });
  expect(afterDeletingReply(150, [comment("x", 1), comment("o", 3, { parentCommentId: "x" }), tombstone, reply])).toEqual(["x", "o"]);
  expect(afterDeletingReply(150, [comment("x", 1), comment("q", 3, { parentCommentId: "x" }), tombstone, reply]).sort()).toEqual(["p", "q", "x"]);
});

test("deleting the last reply of a fully loaded thread removes its tombstone", () => {
  expect(afterDeletingReply(1, [comment("p", 1, { deleted: true, body: "" }), comment("r", 3, { parentCommentId: "p" })])).toEqual([]);
});

test("with the loaded edge known, a tombstone on the newest page of roots goes with its only reply", () => {
  // The newest page: roots x and y, tombstone p and its reply r, all page members; older comments sit unloaded.
  const loaded = [comment("x", 10), comment("p", 11, { deleted: true, body: "" }), comment("y", 12), comment("r", 13, { parentCommentId: "p" })];
  // Without the edge only a loaded reply could place p, so it stays; with it, p is at or after the edge.
  expect(afterDeletingReply(150, loaded)).toEqual(["x", "p", "y"]);
  expect(afterDeletingReply(150, loaded, { createdAt: 10, id: "x" })).toEqual(["x", "y"]);
  expect(afterDeletingReply(150, loaded, { createdAt: 11, id: "p" })).toEqual(["x", "y"]);
});

test("with the loaded edge known, a tombstone below it stays, and a fully loaded card drops it", () => {
  // p was carried in under a page whose oldest member is r (an older reply of p may be unloaded).
  const loaded = [comment("x", 0), comment("p", 1, { deleted: true, body: "" }), comment("r", 6, { parentCommentId: "p" })];
  expect(afterDeletingReply(150, loaded, { createdAt: 6, id: "r" })).toEqual(["x", "p"]);
  // The edge outranks a loaded reply older than p: nothing at or above the edge is unloaded, but p is below it.
  const withOlderReply = [comment("x", 0), comment("y", 1, { parentCommentId: "x" }), comment("p", 2, { deleted: true, body: "" }), comment("r", 6, { parentCommentId: "p" })];
  expect(afterDeletingReply(150, withOlderReply, { createdAt: 6, id: "r" })).toEqual(["x", "y", "p"]);
  expect(afterDeletingReply(150, loaded, null)).toEqual(["x"]);
});

test("a card's loaded edge goes when its comments are dropped or a snapshot arrives", () => {
  const session = createBoardReconciler("board");
  session.applySnapshot(snapshot(3));
  session.installCardComments("a", [comment("x", 1)], { createdAt: 1, id: "x" });
  session.installCardComments("b", [comment("z", 1, { cardId: "b" })], null);
  expect(session.getBaseState()!.commentsLoadedTo).toEqual({ a: { createdAt: 1, id: "x" }, b: null });
  // An install that knows no edge forgets the old one.
  session.installCardComments("b", [comment("z", 1, { cardId: "b" })]);
  expect(session.getBaseState()!.commentsLoadedTo).toEqual({ a: { createdAt: 1, id: "x" } });
  session.receiveServerMessage({ type: "archive.purged", cardIds: ["a"] } as ServerMessage);
  expect(session.getBaseState()!.commentsLoadedTo).toEqual({});
  session.installCardComments("a", [comment("x", 1)], null);
  session.applySnapshot(snapshot(3));
  expect(session.getBaseState()!.commentsLoadedTo).toBeUndefined();
  // The comments themselves are carried over the snapshot, the edge is not.
  expect(session.getBaseState()!.comments.map((c) => c.id).sort()).toEqual(["x", "z"]);
});

test("initials take one whole grapheme per word", () => {
  expect(initials("Ada Lovelace")).toBe("AL");
  expect(initials("Ada")).toBe("A");
  expect(initials("  ada   lovelace  ")).toBe("AL");
  expect(initials("ßen Ölz")).toBe("SÖ");
  expect(initials("ﬁona Smith")).toBe("FS");
  expect(initials("\u{1F1EF}\u{1F1F5} Taro")).toBe("\u{1F1EF}\u{1F1F5}T");
  const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
  expect(initials(`${family} Kit`)).toBe(`${family}K`);
  expect(initials("​⁠ ‍")).toBe("");
});

test("a create or delete that never reached the server names the connection, not the browser's text", () => {
  expect(requestFailureText(new TypeError("Failed to fetch"))).toBe("Could not reach foxban. Check your connection and try again.");
  expect(requestFailureText(new Error("workspace not empty"))).toBe("workspace not empty");
});

test.describe("deleting a workspace", () => {
  const realFetch = globalThis.fetch;
  test.afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (deleteAnswer: Response, list: { id: string }[]) => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === "DELETE" ? deleteAnswer : answer(200, { workspaces: list }))) as typeof fetch;
  };

  test("a retry refused because the workspace is already gone counts as done", async () => {
    stub(answer(403, { error: "forbidden" }), [{ id: "other" }]);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).resolves.toBeUndefined();
  });

  test("a refusal for a workspace still listed stays an error", async () => {
    stub(answer(403, { error: "forbidden" }), [{ id: "w1" }]);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).rejects.toThrow("forbidden");
  });

  test("a workspace that still has boards stays an error without reading the list", async () => {
    stub(answer(409, { error: "workspace not empty" }), []);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).rejects.toThrow("workspace not empty");
  });
});
