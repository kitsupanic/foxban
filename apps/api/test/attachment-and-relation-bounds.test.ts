import type { ClientMessage } from "@foxban/shared";
import { SELF, applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CARD_TRANSFER_FINALIZE_PATH, CARD_TRANSFER_IMPORT_PATH } from "../src/board-api";
import { runMutation } from "../src/board-mutations";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import { BOARD_ROW_LIMITS, MutationRefusal, checkMutation } from "../src/mutation-gate";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, PASSWORD, get, post, stub } from "./http-kit";

/**
 * Relations and attachments are row-bounded, a deleted attachment is not served while
 * its object waits for the collector, an attachment records the type and size the upload measured, the board's
 * refusals reach the browser as themselves, and a transfer finalize schedules its cleanup before it writes.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const upload = (boardId: string, body: Uint8Array, contentType: string, cookie: string) =>
  SELF.fetch(`${ORIGIN}/boards/${boardId}/attachments`, {
    method: "POST",
    headers: { "content-type": contentType, cookie },
    body,
  });

/** A fresh user and a board they own: the session cookie, the user's id and the board's id. */
async function ownerWithBoard(slug: string): Promise<{ cookie: string; userId: string; boardId: string }> {
  const signup = await post("/auth/signup", { email: `a12-${slug}@foxban.test`, name: slug, password: PASSWORD });
  expect(signup.status).toBe(200);
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  const key = `A${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const board = await post("/boards", { name: slug, key, workspaceId: await firstWorkspaceId(cookie) }, cookie);
  expect(board.status).toBe(200);
  const me = await (await get("/me", cookie)).json<{ id: string }>();
  return { cookie, userId: me.id, boardId: (await board.json<{ id: string }>()).id };
}

const insertCard = (sql: SqlStorage, id: string, taskNumber: number) =>
  sql.exec(
    "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at) VALUES (?, 'col', 'Card', '', 'a0', ?, 1, 1)",
    id,
    taskNumber,
  );

/** Fills a table with `count` rows the statement inserts, one per counter value `i`. */
function fill(sql: SqlStorage, count: number, insert: string): void {
  sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ${insert}`, count);
}

function refusal(sql: SqlStorage, message: ClientMessage, boardId: string | null = null): string | null {
  try {
    checkMutation(sql, message, { actorId: "a12-user", boardId, canManageColumns: true });
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(MutationRefusal);
    return (err as MutationRefusal).message;
  }
}

describe("relation and attachment row bounds", () => {
  it("refuses links, subtasks and attachments past their bounds; a retry of an existing id passes", async () => {
    const board = "a12-relation-bound";
    const refused = await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "a", 1);
      insertCard(sql, "b", 2);
      const link: ClientMessage = {
        type: "relation.create",
        mutationId: "m",
        id: "rel-new",
        sourceCardId: "a",
        targetCardId: "b",
        kind: "relates",
      };
      const subtask: ClientMessage = {
        type: "subtask.create",
        mutationId: "m",
        id: "child-new",
        relationId: "rel-child",
        parentCardId: "a",
        title: "Child",
        position: "a1",
      };
      const attachment: ClientMessage = {
        type: "attachment.create",
        mutationId: "m",
        id: crypto.randomUUID(),
        cardId: "a",
        fileName: "f.txt",
        contentType: "text/plain",
        size: 1,
      };
      const before = [refusal(sql, link), refusal(sql, subtask), refusal(sql, attachment, board)];
      fill(
        sql,
        BOARD_ROW_LIMITS.card_relations,
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) SELECT 'rel-' || i, 'a', 'b', 'relates' FROM n",
      );
      fill(
        sql,
        BOARD_ROW_LIMITS.attachments,
        "INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key) SELECT 'att-' || i, 'a', 'f', 'text/plain', 1, 'b/att-' || i FROM n",
      );
      return {
        before,
        after: [refusal(sql, link), refusal(sql, subtask), refusal(sql, attachment, board)],
        retry: refusal(sql, { ...link, id: "rel-1" } as ClientMessage),
      };
    });
    expect(refused).toEqual({
      before: [null, null, null],
      after: [
        expect.stringMatching(/6,000 in all/),
        expect.stringMatching(/6,000 in all/),
        expect.stringMatching(/2,000/),
      ],
      retry: null,
    });
  });

  it("refuses a transfer import whose attachments would take the board past its bound", async () => {
    const { userId, boardId: board } = await ownerWithBoard("import-attachment-bound");
    await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR IGNORE INTO columns(id, title, position) VALUES ('col', 'Todo', 'a0')");
      insertCard(sql, "k", 1);
      fill(
        sql,
        BOARD_ROW_LIMITS.attachments,
        "INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key) SELECT 'att-' || i, 'k', 'f', 'text/plain', 1, 'b/att-' || i FROM n",
      );
    });
    const cardId = "a12-import-card";
    const attachmentId = crypto.randomUUID();
    const response = await stub(board).fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: userId,
      },
      body: JSON.stringify({
        transferId: crypto.randomUUID(),
        sourceBoardId: "a12-elsewhere",
        destinationColumnId: "col",
        assigneeId: null,
        bundle: {
          card: {
            id: cardId,
            columnId: "src-col",
            title: "Moved",
            description: "",
            position: "a0",
            taskNumber: 1,
            assigneeId: null,
            priority: "medium",
            taskType: "task",
            dueDate: null,
            subtaskDone: false,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
          checklistItems: [],
          comments: [],
          activities: [],
          labels: [],
          attachments: [
            {
              id: attachmentId,
              cardId,
              fileName: "f.txt",
              contentType: "text/plain",
              size: 1,
              objectKey: `a12-elsewhere/${attachmentId}`,
            },
          ],
          developmentPullRequests: [],
          developmentBranches: [],
          developmentUnlinks: [],
        },
      }),
    });
    expect([response.status, await response.text()]).toEqual([409, expect.stringMatching(/size limit/)]);
  });
});

describe("attachments", () => {
  it("does not serve a deleted attachment while its object waits for the collector, and never caches it for good", async () => {
    const { cookie, boardId } = await ownerWithBoard("deleted-download");
    const bytes = Uint8Array.of(1, 2, 3);
    const { id } = await (await upload(boardId, bytes, "text/plain", cookie)).json<{ id: string }>();
    await runInDurableObject(stub(boardId), (_instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "card", 1);
      sql.exec(
        "INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key) VALUES (?, 'card', 'f.txt', 'text/plain', 3, ?)",
        id,
        `${boardId}/${id}`,
      );
    });
    const served = await get(`/boards/${boardId}/attachments/${id}`, cookie);
    expect(served.status).toBe(200);
    expect(served.headers.get("cache-control")).toBe("private, no-cache");
    const etag = served.headers.get("etag");
    expect(etag).toBeTruthy();
    await served.arrayBuffer();
    // `no-cache` revalidates every time: an unchanged object answers 304 without its bytes.
    const revalidated = await SELF.fetch(`${ORIGIN}/boards/${boardId}/attachments/${id}`, {
      headers: { cookie, "if-none-match": etag! },
    });
    expect([revalidated.status, revalidated.headers.get("etag"), await revalidated.text()]).toEqual([304, etag, ""]);

    // The delete trigger queues the object; the alarm has not run, so R2 still holds the bytes.
    await runInDurableObject(stub(boardId), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM attachments WHERE id = ?", id);
    });
    expect(await env.ATTACHMENTS.head(`${boardId}/${id}`)).not.toBeNull();
    const afterDelete = await get(`/boards/${boardId}/attachments/${id}`, cookie);
    expect(afterDelete.status).toBe(404);
  });

  it("refuses an attachment.create whose type or size differs from what the upload measured", async () => {
    const { cookie, userId, boardId } = await ownerWithBoard("measured");
    const uploaded = await (
      await upload(boardId, Uint8Array.of(1, 2, 3, 4), "text/plain", cookie)
    ).json<{ id: string; contentType: string; size: number }>();
    expect(uploaded).toMatchObject({ contentType: "text/plain", size: 4 });
    const outcome = await runInDurableObject(stub(boardId), (_instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "card", 1);
      const context = { actorId: userId, boardId, canManageColumns: true };
      const create = (id: string, contentType: string, size: number): string | null => {
        const message: ClientMessage = {
          type: "attachment.create",
          mutationId: crypto.randomUUID(),
          id,
          cardId: "card",
          fileName: "f.txt",
          contentType,
          size,
        };
        try {
          state.storage.transactionSync(() => runMutation(sql, message, context, Date.now()));
          return null;
        } catch (err) {
          return (err as Error).message;
        }
      };
      return {
        bigger: create(uploaded.id, "text/plain", 4_000_000),
        image: create(uploaded.id, "image/png", 4),
        measured: create(uploaded.id, "text/plain", 4),
        rows: sql.exec<{ id: string; size: number }>("SELECT id, size FROM attachments ORDER BY size").toArray(),
      };
    });
    expect(outcome).toEqual({
      bigger: expect.stringMatching(/does not match/),
      image: expect.stringMatching(/does not match/),
      measured: null,
      rows: [{ id: uploaded.id, size: 4 }],
    });
  });

  it("refuses an upload to a board at its attachment bound before the bytes reach R2", async () => {
    const { cookie, boardId } = await ownerWithBoard("upload-full");
    await runInDurableObject(stub(boardId), (_instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "card", 1);
      fill(
        sql,
        BOARD_ROW_LIMITS.attachments,
        "INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key) SELECT 'att-' || i, 'card', 'f', 'text/plain', 1, 'b/att-' || i FROM n",
      );
    });
    const before = (await env.ATTACHMENTS.list({ prefix: `${boardId}/` })).objects.length;
    const response = await upload(boardId, Uint8Array.of(1), "text/plain", cookie);
    expect([response.status, await response.json()]).toEqual([409, { error: expect.stringMatching(/2,000/) }]);
    expect((await env.ATTACHMENTS.list({ prefix: `${boardId}/` })).objects.length).toBe(before);
  });

  it("answers an upload to a board deleted since admission with the board's 410, not 500", async () => {
    const { cookie, boardId } = await ownerWithBoard("upload-deleted");
    await runInDurableObject(stub(boardId), (instance) => {
      (instance as unknown as { deleting: boolean }).deleting = true;
    });
    const response = await upload(boardId, Uint8Array.of(1), "text/plain", cookie);
    expect(response.status).toBe(410);
  });
});

describe("board refusals reach the browser", () => {
  it("answers transfer options for a deleted destination with 410, not a 503 retry", async () => {
    const source = await ownerWithBoard("options-source");
    const key = `D${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const created = await post(
      "/boards",
      { name: "Destination", key, workspaceId: await firstWorkspaceId(source.cookie) },
      source.cookie,
    );
    const destinationId = (await created.json<{ id: string }>()).id;
    await runInDurableObject(stub(destinationId), (instance) => {
      (instance as unknown as { deleting: boolean }).deleting = true;
    });
    const response = await get(`/boards/${source.boardId}/transfer-options/${destinationId}`, source.cookie);
    expect(response.status).toBe(410);
    expect(response.headers.get("retry-after")).toBeNull();
  });

  it("answers a comment page cursor that is not `<createdAt>:<id>` with 400", async () => {
    const { cookie, boardId } = await ownerWithBoard("comment-cursor");
    expect((await get(`/boards/${boardId}/cards/card/comments?before=bare-id`, cookie)).status).toBe(400);
    expect((await get(`/boards/${boardId}/cards/card/comments?before=:x`, cookie)).status).toBe(400);
    // Past a safe integer the board refuses the cursor; the route must answer that 400 itself, not a 500.
    expect((await get(`/boards/${boardId}/cards/card/comments?before=99999999999999999999:x`, cookie)).status).toBe(
      400,
    );
    const page = await get(`/boards/${boardId}/cards/card/comments?before=1700000000000:x`, cookie);
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual({ comments: [], nextBefore: null });
    // An id may hold a newline; the cursor must still pass.
    expect((await get(`/boards/${boardId}/cards/card/comments?before=1700000000000:a%0Ab`, cookie)).status).toBe(200);
  });
});

describe("transfer finalize", () => {
  it("schedules the cleanup alarm before the write that deletes the card", async () => {
    const board = "a12-finalize-alarm";
    const transferId = crypto.randomUUID();
    const order = await runInDurableObject(stub(board), async (instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "moving", 1);
      sql.exec(
        "INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at) VALUES ('moving', ?, 'a12-dest', 'prepared', ?)",
        transferId,
        Date.now() + 60_000,
      );
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      let cardAtFirstAlarm: boolean | null = null;
      const spy = vi.spyOn(state.storage, "setAlarm").mockImplementation((at, options) => {
        cardAtFirstAlarm ??= sql.exec("SELECT 1 FROM cards WHERE id = 'moving'").toArray().length > 0;
        return setAlarm(at, options);
      });
      try {
        const response = await instance.fetch(
          new Request(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              [INTERNAL_BOARD_ID_HEADER]: board,
              [INTERNAL_USER_ID_HEADER]: "a12-user",
            },
            body: JSON.stringify({ transferId, cardId: "moving" }),
          }),
        );
        return {
          status: response.status,
          cardAtFirstAlarm,
          gone: sql.exec("SELECT 1 FROM cards WHERE id = 'moving'").toArray().length === 0,
        };
      } finally {
        spy.mockRestore();
      }
    });
    expect(order).toEqual({ status: 200, cardAtFirstAlarm: true, gone: true });
  });
});
