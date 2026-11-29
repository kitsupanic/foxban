import { expect, test } from "@playwright/test";
import type { Comment } from "@foxban/shared";
import { commentCursorParam, mergeComments, readCommentPages, type CardCommentsPage, type CommentCursor } from "../src/lib/comment-pages";

// A card's comments are paged newest first; a reread must cover every comment already shown,
// so the post-reconnect settlement read still finds an edit to an older one.

const comment = (id: string, createdAt: number): Comment => ({
  id, cardId: "card-1", authorId: "u", parentCommentId: null, deleted: false, body: id, createdAt, updatedAt: createdAt,
});
const thread = Array.from({ length: 7 }, (_, i) => comment(`c${i}`, i));

/** The server: pages of 3, newest first, each oldest first, `nextBefore` the page's oldest id; reads logged as their `before` param. */
function server() {
  const reads: (string | null)[] = [];
  const fetchPage = async (before: CommentCursor | null): Promise<CardCommentsPage> => {
    reads.push(before === null ? null : commentCursorParam(before));
    const end = before === null ? thread.length : thread.findIndex((c) => c.id === before.id);
    const start = Math.max(0, end - 3);
    return { comments: thread.slice(start, end), nextBefore: start > 0 ? thread[start]!.id : null };
  };
  return { reads, fetchPage };
}

test("a first read takes one page and points at the next", async () => {
  const { reads, fetchPage } = server();
  const read = await readCommentPages(fetchPage, undefined);
  expect(read.comments.map((c) => c.id)).toEqual(["c4", "c5", "c6"]);
  expect(read.cursor).toEqual({ createdAt: 4, id: "c4" });
  expect(reads).toEqual([null]);
});

test("a reread goes down to where the thread was loaded, and all the way when all of it was", async () => {
  const deep = server();
  const read = await readCommentPages(deep.fetchPage, { createdAt: 1, id: "c1" });
  expect(read.comments.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
  expect(read.cursor).toEqual({ createdAt: 1, id: "c1" });
  expect(deep.reads).toEqual([null, "4:c4"]);
  const all = server();
  expect((await readCommentPages(all.fetchPage, null)).cursor).toBeNull();
  expect(all.reads).toEqual([null, "4:c4", "1:c1"]);
});

test("joining reads keeps one copy of each comment, the added one winning", () => {
  const edited = { ...thread[1]!, body: "edited" };
  expect(mergeComments([thread[0]!, thread[1]!], [edited, thread[2]!])).toEqual([thread[0], edited, thread[2]]);
});
