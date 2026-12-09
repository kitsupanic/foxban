import { expect, test } from "@playwright/test";
import type { Comment } from "@foxban/shared";
import {
  commentCursorParam,
  mergeComments,
  mergeOlderPage,
  readCommentPages,
  type CardCommentsPage,
  type CommentCursor,
} from "../src/lib/comment-pages";

// A card's comments are paged newest first; a reread must cover every comment already shown,
// so the post-reconnect settlement read still finds an edit to an older one.

const comment = (id: string, createdAt: number): Comment => ({
  id,
  cardId: "card-1",
  authorId: "u",
  parentCommentId: null,
  deleted: false,
  body: id,
  createdAt,
  updatedAt: createdAt,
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

// An older page is the server's whole truth between its own cursor and the cursor it was read with.

const ids = (comments: readonly Comment[]) => comments.map((c) => c.id).sort();
const reply = (id: string, createdAt: number, parentCommentId: string): Comment => ({
  ...comment(id, createdAt),
  parentCommentId,
});
/** The thread was loaded down to c4; the older page was read with that cursor. */
const loadedTo: CommentCursor = { createdAt: 4, id: "c4" };

test("an older page drops a carried-in parent the server deleted for good after its last reply went", () => {
  // c1 was carried in for its reply r5; a peer deleted c1 (a placeholder, it had a reply), then r5,
  // and the server, with no reply left, removed c1. The page for everything below c4 has no c1.
  const placeholder = { ...thread[1]!, deleted: true, body: "" };
  const known = [placeholder, thread[4]!, thread[6]!];
  const page: CardCommentsPage = { comments: [thread[0]!, thread[2]!, thread[3]!], nextBefore: null };
  expect(ids(mergeOlderPage(known, page, loadedTo))).toEqual(["c0", "c2", "c3", "c4", "c6"]);
});

test("an older page keeps known comments outside its range", () => {
  // The page covers c2..c3 (its own cursor up to c4): c0 below it, and c4 and newer above it, stay
  // although the page lacks them.
  const page: CardCommentsPage = { comments: [thread[2]!, thread[3]!], nextBefore: "c2" };
  const known = [thread[0]!, thread[4]!, thread[5]!];
  expect(ids(mergeOlderPage(known, page, loadedTo))).toEqual(["c0", "c2", "c3", "c4", "c5"]);
  // In range and absent, it goes.
  expect(ids(mergeOlderPage([...known, thread[3]!], { ...page, comments: [thread[2]!] }, loadedTo))).toEqual([
    "c0",
    "c2",
    "c4",
    "c5",
  ]);
});

test("an older page keeps one copy of a comment both hold, the known one", () => {
  const edited = { ...thread[2]!, body: "edited since" };
  const page: CardCommentsPage = { comments: [thread[1]!, thread[2]!, thread[3]!], nextBefore: "c1" };
  const merged = mergeOlderPage([edited, thread[4]!], page, loadedTo);
  expect(merged.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3", "c4"]);
  expect(merged.find((c) => c.id === "c2")).toBe(edited);
});

test("an older page keeps a placeholder in its range that a loaded reply still points to", () => {
  const placeholder = { ...thread[1]!, deleted: true, body: "" };
  const page: CardCommentsPage = { comments: [thread[0]!, thread[2]!, thread[3]!], nextBefore: null };
  const merged = mergeOlderPage([placeholder, reply("r5", 5, "c1")], page, loadedTo);
  expect(ids(merged)).toEqual(["c0", "c1", "c2", "c3", "r5"]);
  // A reply in the range that the page lacks is gone too, and holds nothing up.
  expect(ids(mergeOlderPage([placeholder, reply("r3", 3.5, "c1")], page, loadedTo))).toEqual(["c0", "c2", "c3"]);
});
