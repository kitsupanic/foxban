import type { Comment } from "@foxban/shared";

/**
 * A card's comments come in pages, newest first (`GET /boards/:id/cards/:cardId/comments?before=`).
 * Each page is oldest first and may also carry the parents of its replies from older pages.
 */
export type CardCommentsPage = { comments: Comment[]; nextBefore: string | null };

/** Where the loaded pages end: the oldest comment of the last page read, which is the `before` for the next one. */
export type CommentCursor = { createdAt: number; id: string };

/** The `before` query value for the page after `cursor`: `<createdAt>:<id>`. */
export function commentCursorParam(cursor: CommentCursor): string {
  return `${cursor.createdAt}:${cursor.id}`;
}

/** The server's comment order, `(createdAt, id)` with ids compared by code unit as SQLite does: the one copy of the rule on the client. */
export function compareComments(a: CommentCursor, b: CommentCursor): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The page's cursor for the page after it, or null when it is the oldest. */
export function pageCursor(page: CardCommentsPage): CommentCursor | null {
  if (page.nextBefore === null) return null;
  const oldest = page.comments.find((comment) => comment.id === page.nextBefore);
  return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : null;
}

/** Joins two reads of one card's comments: `added` wins for an id both have. */
export function mergeComments(known: readonly Comment[], added: readonly Comment[]): Comment[] {
  const ids = new Set(added.map((comment) => comment.id));
  return [...known.filter((comment) => !ids.has(comment.id)), ...added];
}

/**
 * Reads from the newest page down until the pages reach `loadedTo`, the cursor the card's thread was
 * loaded to (`undefined`: nothing was, so one page; `null`: all of it was, so every page). A reread
 * therefore covers every comment shown before it, so a write to any of them can be verified.
 */
export async function readCommentPages(
  fetchPage: (before: CommentCursor | null) => Promise<CardCommentsPage>,
  loadedTo: CommentCursor | null | undefined,
): Promise<{ comments: Comment[]; cursor: CommentCursor | null }> {
  let comments: Comment[] = [];
  let before: CommentCursor | null = null;
  for (;;) {
    const page = await fetchPage(before);
    comments = mergeComments(comments, page.comments);
    const cursor = pageCursor(page);
    if (cursor === null || loadedTo === undefined || (loadedTo !== null && compareComments(cursor, loadedTo) <= 0)) {
      return { comments, cursor };
    }
    before = cursor;
  }
}

/** The card comments query's data: whether older pages are left to load. */
export type CardCommentsLoaded = { hasMore: boolean };
