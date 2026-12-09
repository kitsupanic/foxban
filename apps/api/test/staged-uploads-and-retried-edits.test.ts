import { ServerMessageSchema, type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { STAGE_ATTACHMENT_PATH, type PreparedCardTransferBundle } from "../src/board-api";
import { boardDestination, run, type SourceParticipant } from "../src/card-transfer";
import {
  INTERNAL_BOARD_ID_HEADER,
  INTERNAL_CAN_MANAGE_COLUMNS_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../src/internal-headers";
import { BOARD_ROW_LIMITS, ROW_LIMIT_REFUSALS } from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * One member's staged uploads do not refuse another's; a retried comment edit logs once;
 * a transfer to a full board is refused before any attachment is staged or copied.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const USER = "a32-user";
const OTHER = "a32-other";

/** The DO re-reads access in D1 before it admits a socket or a protected route. */
async function seedIdentity(board: string, users: string[] = [USER]): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    ...users.map((user) =>
      env.DB.prepare(`INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`).bind(
        user,
        `${user}@case32.test`,
        user,
        now,
      ),
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,workspace_id,access_mode,created_at) VALUES(?1,?2,?3,'square-kanban','amber','personal_' || ?3,'restricted',?4)`,
    ).bind(board, board, USER, now),
    ...users.flatMap((user) => [
      env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'manager')`).bind(
        board,
        user,
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
         SELECT workspace_id,?,'member',?,? FROM boards WHERE id=?`,
      ).bind(user, now, now, board),
    ]),
  ]);
}

const headers = (board: string, user = USER) => ({
  "Content-Type": "application/json",
  [INTERNAL_BOARD_ID_HEADER]: board,
  [INTERNAL_USER_ID_HEADER]: user,
  [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: "true",
});

type Client = { next(): Promise<ServerMessage>; send(message: unknown): void; close(): void };
const open: Client[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()!.close();
});

async function connect(board: string): Promise<Client> {
  await seedIdentity(board);
  const response = await stub(board).fetch("https://board.test/ws", {
    headers: { Upgrade: "websocket", ...headers(board) },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const queue: ServerMessage[] = [];
  const waiters: Array<(message: ServerMessage) => void> = [];
  socket.addEventListener("message", (event: MessageEvent) => {
    const message = ServerMessageSchema.parse(JSON.parse(event.data as string));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  socket.accept();
  const client: Client = {
    next: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((resolve) => waiters.push(resolve))),
    send: (message) => socket.send(JSON.stringify(message)),
    close: () => socket.close(1000, "test finished"),
  };
  open.push(client);
  return client;
}

/** Every frame up to and including the first non-activity frame for `mutationId`. */
async function framesThrough(client: Client, mutationId: string): Promise<ServerMessage[]> {
  const frames: ServerMessage[] = [];
  for (;;) {
    const message = await client.next();
    frames.push(message);
    if ("mutationId" in message && message.mutationId === mutationId && message.type !== "activity.recorded")
      return frames;
  }
}

describe("the attachment bound at upload", () => {
  it("counts only the caller's own staged uploads, so one member's unused leases do not refuse another's", async () => {
    const board = "a32-stage-bound";
    await seedIdentity(board, [USER, OTHER]);
    await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at) VALUES ('card', 'col', 'Card', '', 'a0', 1, 1, 1)",
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key) SELECT 'att-' || i, 'card', 'f', 'text/plain', 1, 'b/att-' || i FROM n`,
        BOARD_ROW_LIMITS.attachments - 2,
      );
    });
    const stage = async (user: string) => {
      const response = await stub(board).fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
        method: "POST",
        headers: headers(board, user),
        body: JSON.stringify({ id: crypto.randomUUID(), contentType: "text/plain", size: 1 }),
      });
      return response.status === 409 ? [409, await response.json()] : [response.status];
    };
    const full = [409, { error: ROW_LIMIT_REFUSALS.attachments }];
    // 1,998 rows: two of A's uploads fit, a third would make 2,001 once all are created.
    expect(await stage(USER)).toEqual([204]);
    expect(await stage(USER)).toEqual([204]);
    expect(await stage(USER)).toEqual(full);
    // B's own leases are none: A's two do not refuse it.
    expect(await stage(OTHER)).toEqual([204]);
    expect(await stage(USER)).toEqual(full);
  });
});

describe("a retried comment edit", () => {
  it("logs one comment.edited for two identical updates", async () => {
    const board = "a32-comment-retry";
    const client = await connect(board);
    expect((await client.next()).type).toBe("snapshot");
    client.send({ type: "column.create", mutationId: "m-col", id: "col", title: "Todo", position: "a0" });
    client.send({
      type: "card.create",
      mutationId: "m-card",
      id: "card",
      columnId: "col",
      title: "Card",
      position: "a0",
    });
    client.send({
      type: "comment.create",
      mutationId: "m-comment",
      id: "comment",
      cardId: "card",
      authorId: USER,
      parentCommentId: null,
      body: "first",
      createdAt: Date.now(),
    });
    await framesThrough(client, "m-comment");
    for (const mutationId of ["m-edit", "m-edit-retry"]) {
      client.send({
        type: "comment.update",
        mutationId,
        id: "comment",
        cardId: "card",
        body: "second",
        updatedAt: Date.now(),
      });
      await framesThrough(client, mutationId);
    }
    const edited = await runInDurableObject(
      stub(board),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM activities WHERE json_extract(detail_json, '$.type') = 'comment.edited'",
          )
          .one().count,
    );
    expect(edited).toBe(1);
  });
});

describe("a transfer to a destination at its card bound", () => {
  it("is refused with the import's 409 before any attachment is staged or copied", async () => {
    const destinationBoardId = "a32-full-destination";
    await seedIdentity(destinationBoardId);
    await runInDurableObject(stub(destinationBoardId), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('col', 'Todo', 'a0')");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
         SELECT 'card-' || i, 'col', 'Card', '', 'a' || i, i, 1, 1 FROM n`,
        BOARD_ROW_LIMITS.cards,
      );
    });
    const ids = { transferId: "a32-transfer", sourceBoardId: "a32-source", cardId: "a32-card", destinationBoardId };
    const attachmentId = crypto.randomUUID();
    const sourceKey = `a32-source/${attachmentId}`;
    await env.ATTACHMENTS.put(sourceKey, "abc");
    const bundle = {
      card: {
        id: ids.cardId,
        columnId: "src-col",
        title: "Moved",
        description: "Body",
        position: "a0",
        taskNumber: 1,
        assigneeId: null,
        priority: "medium",
        taskType: "task",
        dueDate: null,
        subtaskDone: false,
        createdAt: 1,
        updatedAt: 1,
      },
      checklistItems: [],
      attachments: [
        {
          id: attachmentId,
          cardId: ids.cardId,
          fileName: "f.txt",
          contentType: "text/plain",
          size: 3,
          objectKey: sourceKey,
        },
      ],
      comments: [],
      activities: [],
      labels: [],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
    } as unknown as PreparedCardTransferBundle;
    const calls: string[] = [];
    const source: SourceParticipant = {
      prepare: async () => (calls.push("prepare"), { status: 200, body: { bundle } }),
      finalize: async () => (calls.push("finalize"), { status: 200, body: {} }),
      release: async () => (calls.push("release"), { status: 200, body: {} }),
      development: async () => ({ pullRequests: [], branches: [] }),
    };

    const outcome = await run(ids, source, boardDestination(env, ids, USER), "col", new Set());
    expect(outcome).toEqual({
      kind: "refused",
      status: 409,
      error: "The destination board is at its size limit. Delete archived tasks there first.",
      code: "transfer_terminal",
    });
    expect(calls).toEqual(["prepare", "release"]);
    const leases = await runInDurableObject(
      stub(destinationBoardId),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM attachment_cleanup WHERE attachment_id = ?",
            attachmentId,
          )
          .one().count,
    );
    expect(leases).toBe(0);
    expect(
      await env.ATTACHMENTS.head(attachmentTransferObjectKey(destinationBoardId, ids.transferId, attachmentId)),
    ).toBeNull();
  });
});
