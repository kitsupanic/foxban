import { ClientMessageSchema, type Comment } from "@foxban/shared";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { routePath } from "../src/board-api";
import { CARD_COMMENTS_PAGE_SIZE, runMutation } from "../src/board-mutations";
import { INTERNAL_BOARD_ID_HEADER } from "../src/internal-headers";

type Page = { comments: Comment[]; nextBefore: string | null };

const readComments = (board: string, before: string | null) =>
  env.BOARD_DO.get(env.BOARD_DO.idFromName(board)).fetch(
    `https://board.internal${routePath("cardComments", { cardId: "card-1" })}${before === null ? "" : `?before=${encodeURIComponent(before)}`}`,
    { headers: { [INTERNAL_BOARD_ID_HEADER]: board } },
  );
// The client's cursor for the page after `page`: the oldest own comment's position.
const cursorAfter = (page: Page): string | null => {
  const oldest = page.comments.find((c) => c.id === page.nextBefore);
  return oldest === undefined ? null : `${oldest.createdAt}:${oldest.id}`;
};

describe("card comments read", () => {
  it("pages one card's comments newest first, each page oldest first, and brings a reply's parent along", async () => {
    const board = "board-card-comment-pages";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const read = async (before: string | null): Promise<Page> => {
      const response = await readComments(board, before);
      expect(response.status).toBe(200);
      return response.json<Page>();
    };
    expect(await read(null)).toEqual({ comments: [], nextBefore: null });
    const total = 2 * CARD_COMMENTS_PAGE_SIZE + 5;
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (id: string, createdAt: number, parent: string | null, deleted = 0, cardId = "card-1") =>
        state.storage.sql.exec(
          `INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at)
           VALUES (?, ?, 'test-user', ?, ?, 'x', ?, ?)`,
          id,
          cardId,
          parent,
          deleted,
          createdAt,
          createdAt,
        );
      insert("root-oldest", 1, null);
      // Two comments share a millisecond across the first page boundary: the id breaks the tie.
      // c-0105, the first page's oldest own comment, shares c-0104's millisecond.
      const tied = total - CARD_COMMENTS_PAGE_SIZE;
      for (let i = 1; i < total - 1; i++)
        insert(`c-${String(i).padStart(4, "0")}`, 1 + i - (i === tied ? 1 : 0), null, i % 7 === 0 ? 1 : 0);
      insert("reply-newest", 10_000, "root-oldest");
      insert("elsewhere", 5, null, 0, "card-2");
    });
    const pages: Page[] = [];
    let before: string | null = null;
    do {
      const page = await read(before);
      pages.push(page);
      before = cursorAfter(page);
    } while (before !== null);
    // The newest page carries the reply's parent from the oldest page, so the thread shows whole.
    expect(pages[0]!.comments[0]!.id).toBe("root-oldest");
    expect(pages[0]!.comments.at(-1)!.id).toBe("reply-newest");
    expect(pages.map((page) => page.comments.length)).toEqual([
      CARD_COMMENTS_PAGE_SIZE + 1,
      CARD_COMMENTS_PAGE_SIZE,
      5,
    ]);
    for (const page of pages) {
      const order = page.comments.map((c) => [c.createdAt, c.id] as const);
      expect(order).toEqual([...order].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)));
      if (page.nextBefore !== null) expect(page.nextBefore).toBe(page.comments.find((c) => c.id !== "root-oldest")!.id);
    }
    // Every comment once across the pages (the carried parent aside), tombstones included, none from another card.
    const ids = pages.flatMap((page, i) =>
      page.comments.filter((c) => i === pages.length - 1 || c.id !== "root-oldest").map((c) => c.id),
    );
    expect(new Set(ids).size).toBe(total);
    expect(ids).not.toContain("elsewhere");
    expect(pages.flatMap((page) => page.comments).some((c) => c.deleted)).toBe(true);
    // A malformed cursor is refused rather than read as everything or nothing.
    for (const bad of ["no-such-comment", ":c-0001", "1.5:c-0001", "abc:c-0001", "12:"]) {
      expect((await readComments(board, bad)).status).toBe(400);
    }
  });

  it("keeps the next page reachable after the cursor's comment is hard-deleted", async () => {
    const board = "board-card-comment-cursor-deleted";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO columns(id, title, position, starting, completed) VALUES ('todo','To do','a',1,0)");
      sql.exec(
        "INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES ('card-1','todo','c','a',1,0,0)",
      );
      for (let i = 1; i <= 150; i++) {
        sql.exec(
          `INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at)
           VALUES (?, 'card-1', 'u1', NULL, 0, 'x', ?, ?)`,
          `c-${String(i).padStart(4, "0")}`,
          i,
          i,
        );
      }
    });
    const first = await (await readComments(board, null)).json<Page>();
    expect(first.comments).toHaveLength(CARD_COMMENTS_PAGE_SIZE);
    expect(first.nextBefore).toBe("c-0051");
    const cursor = cursorAfter(first)!;
    // c-0051 has no replies, so its delete removes the row outright.
    await runInDurableObject(stub, (_instance, state) => {
      const message = ClientMessageSchema.parse({
        type: "comment.delete",
        mutationId: "d1",
        id: "c-0051",
        cardId: "card-1",
      });
      state.storage.transactionSync(() =>
        runMutation(state.storage.sql, message, { actorId: "u1", boardId: "test-board", canManageColumns: true }, 1000),
      );
      expect(state.storage.sql.exec("SELECT 1 FROM comments WHERE id = 'c-0051'").toArray()).toEqual([]);
    });
    const next = await readComments(board, cursor);
    expect(next.status).toBe(200);
    const page = await next.json<Page>();
    expect(page.nextBefore).toBeNull();
    expect(page.comments.map((c) => c.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `c-${String(i + 1).padStart(4, "0")}`),
    );
  });
});
