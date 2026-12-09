import { ServerMessageSchema, type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { CARD_TRANSFER_IMPORT_PATH, MCP_COMMAND_PATH, STAGE_ATTACHMENT_PATH } from "../src/board-api";
import {
  INTERNAL_BOARD_ID_HEADER,
  INTERNAL_CAN_MANAGE_COLUMNS_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../src/internal-headers";
import { BOARD_ROW_LIMITS, ROW_LIMIT_REFUSALS } from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * An import tells live sockets with the card, not a snapshot; uploads staged and not yet
 * created count against the attachment bound; an MCP move to the slot a task already holds writes nothing.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const USER = "a31-user";

/** The DO re-reads access in D1 before it admits a socket or a protected route. */
async function seedIdentity(board: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`).bind(
      USER,
      `${USER}@case31.test`,
      USER,
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,workspace_id,access_mode,created_at) VALUES(?1,?2,?3,'square-kanban','amber','personal_' || ?3,'restricted',?4)`,
    ).bind(board, board, USER, now),
    env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'manager')`).bind(
      board,
      USER,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
       SELECT workspace_id,?,'member',?,? FROM boards WHERE id=?`,
    ).bind(USER, now, now, board),
  ]);
}

const headers = (board: string) => ({
  "Content-Type": "application/json",
  [INTERNAL_BOARD_ID_HEADER]: board,
  [INTERNAL_USER_ID_HEADER]: USER,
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

/** Every frame up to and including the first of `type` for `mutationId` (by default its verbatim echo). */
async function framesThrough(
  client: Client,
  mutationId: string,
  type?: ServerMessage["type"],
): Promise<ServerMessage[]> {
  const frames: ServerMessage[] = [];
  for (;;) {
    const message = await client.next();
    frames.push(message);
    if (
      "mutationId" in message &&
      message.mutationId === mutationId &&
      (type ? message.type === type : message.type !== "activity.recorded")
    ) {
      return frames;
    }
  }
}

describe("a card imported from another board", () => {
  it("reaches the destination's live sockets as a card.imported frame with its rows, not a snapshot", async () => {
    const board = "a31-import-destination";
    const a = await connect(board);
    const b = await connect(board);
    expect((await a.next()).type).toBe("snapshot");
    expect((await b.next()).type).toBe("snapshot");
    a.send({ type: "column.create", mutationId: "m-col", id: "col", title: "Todo", position: "a0" });
    a.send({ type: "label.create", mutationId: "m-label", id: "label-bug", name: "Bug", color: "red" });
    await framesThrough(a, "m-label");
    await framesThrough(b, "m-label");

    const cardId = "a31-imported";
    const transferId = "a31-transfer";
    const attachmentId = crypto.randomUUID();
    const objectKey = attachmentTransferObjectKey(board, transferId, attachmentId);
    await runInDurableObject(stub(board), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after) VALUES (?, ?, 'staged', ?)",
        objectKey,
        attachmentId,
        Date.now() + 60_000,
      );
    });
    const comment = (id: string, deleted = false) => ({
      id,
      cardId,
      authorId: USER,
      parentCommentId: null,
      deleted,
      body: deleted ? "" : "hi",
      createdAt: 1,
      updatedAt: 1,
    });
    const response = await stub(board).fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: headers(board),
      body: JSON.stringify({
        transferId,
        sourceBoardId: "a31-source",
        destinationColumnId: "col",
        assigneeId: null,
        bundle: {
          card: {
            id: cardId,
            columnId: "src-col",
            title: "Moved",
            description: "Body",
            position: "a0",
            taskNumber: 7,
            assigneeId: null,
            priority: "high",
            taskType: "bug",
            dueDate: "2026-12-31",
            subtaskDone: false,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_001,
          },
          checklistItems: [{ id: "a31-item", cardId, text: "Step", done: true, position: "a0" }],
          attachments: [
            {
              id: attachmentId,
              cardId,
              fileName: "f.txt",
              contentType: "text/plain",
              size: 3,
              objectKey: `a31-source/${attachmentId}`,
            },
          ],
          comments: [comment("a31-c1"), comment("a31-c2"), comment("a31-c3", true)],
          activities: [],
          // One matches the destination's label, one the import creates.
          labels: [
            { id: "src-bug", name: "Bug", color: "red", joinId: "src-join-1" },
            { id: "src-ui", name: "UI", color: "blue", joinId: "src-join-2" },
          ],
          developmentPullRequests: [],
          developmentBranches: [],
          developmentUnlinks: [],
        },
      }),
    });
    expect(response.status).toBe(200);

    // A pending mutation of b's lands after the import: nothing in between reads as a reconnect.
    b.send({ type: "card.update", mutationId: "m-after", id: cardId, title: "Renamed" });
    const frames = await framesThrough(b, "m-after");
    expect(frames.map((frame) => frame.type)).toEqual(["card.imported", "card.update"]);
    const imported = frames[0] as Extract<ServerMessage, { type: "card.imported" }>;
    const createdLabel = imported.labels.find((label) => label.name === "UI");
    expect(imported).toEqual({
      type: "card.imported",
      card: {
        id: cardId,
        columnId: "col",
        title: "Moved",
        description: "Body",
        position: expect.any(String),
        taskNumber: expect.any(Number),
        assigneeId: null,
        priority: "high",
        taskType: "bug",
        dueDate: "2026-12-31",
        subtaskDone: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_001,
      },
      checklistItems: [{ id: "a31-item", cardId, text: "Step", done: true, position: "a0" }],
      attachments: [{ id: attachmentId, cardId, fileName: "f.txt", contentType: "text/plain", size: 3 }],
      commentCount: 2,
      labels: expect.arrayContaining([
        { id: "label-bug", name: "Bug", color: "red" },
        { id: expect.any(String), name: "UI", color: "blue" },
      ]),
      cardLabels: expect.arrayContaining([
        { id: expect.any(String), cardId, labelId: "label-bug" },
        { id: expect.any(String), cardId, labelId: createdLabel?.id },
      ]),
    });
    expect([imported.labels.length, imported.cardLabels.length]).toEqual([2, 2]);
    // a, which sent nothing, got the same frame and no snapshot either.
    a.send({ type: "column.rename", mutationId: "m-a", id: "col", title: "Todo" });
    expect((await framesThrough(a, "m-a")).map((frame) => frame.type)).not.toContain("snapshot");
  });
});

describe("the attachment bound at upload", () => {
  it("counts the board's live staged uploads, but not transfer copies, expired leases or this key's own retry", async () => {
    const board = "a31-stage-bound";
    await seedIdentity(board);
    const otherTransferKey = attachmentTransferObjectKey(board, "a31-xfer", crypto.randomUUID());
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
      const lease = (key: string, deleteAfter: number) =>
        sql.exec(
          "INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after) VALUES (?, ?, 'staged', ?)",
          key,
          key,
          deleteAfter,
        );
      lease(otherTransferKey, Date.now() + 60_000);
      const expired = crypto.randomUUID();
      lease(`${board}/${expired}`, Date.now() - 1);
    });
    const stage = async (id: string) => {
      const response = await stub(board).fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
        method: "POST",
        headers: headers(board),
        body: JSON.stringify({ id, contentType: "text/plain", size: 1 }),
      });
      return response.status === 409 ? [409, await response.json()] : [response.status];
    };
    const first = crypto.randomUUID();
    // 1,998 rows: the first upload, its retry and a second fit; a third would make 2,001 once all are created.
    expect(await stage(first)).toEqual([204]);
    expect(await stage(first)).toEqual([204]);
    expect(await stage(crypto.randomUUID())).toEqual([204]);
    expect(await stage(crypto.randomUUID())).toEqual([409, { error: ROW_LIMIT_REFUSALS.attachments }]);
  });
});

describe("an MCP move to the slot a task already holds", () => {
  async function mcpMove(board: string, placement: Record<string, unknown>) {
    const response = await stub(board).fetch(`https://board.internal${MCP_COMMAND_PATH}`, {
      method: "POST",
      headers: headers(board),
      body: JSON.stringify({
        credentialId: "cred-1",
        inputHash: "0".repeat(64),
        board: { id: board, key: "ORD", name: board, appOrigin: "https://foxban.test" },
        command: {
          operationKey: crypto.randomUUID(),
          operation: "move_task",
          task: { id: "card-c" },
          columnId: "col",
          placement,
        },
      }),
    });
    expect(response.status).toBe(200);
    return (await response.json<{ ok: boolean }>()).ok;
  }
  const rows = (board: string) =>
    runInDurableObject(stub(board), (_instance, state) => ({
      positions: state.storage.sql
        .exec<{ id: string; position: string }>("SELECT id, position FROM cards ORDER BY position, id")
        .toArray(),
      activities: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM activities").one().n,
    }));

  it("logs, rewrites and announces nothing when it sits right after or before the anchor, tied keys included", async () => {
    const board = "a31-mcp-in-place";
    const a = await connect(board);
    expect((await a.next()).type).toBe("snapshot");
    a.send({ type: "column.create", mutationId: "m-col", id: "col", title: "Todo", position: "a0" });
    // card-a and card-c tie on their key: the board reads them by id after it, so card-c is right after card-a.
    for (const [id, position] of [
      ["card-a", "a1"],
      ["card-c", "a1"],
      ["card-b", "a2"],
    ] as const) {
      a.send({ type: "card.create", mutationId: `m-${id}`, id, columnId: "col", title: id, position });
    }
    // The create's echo, then its number, then its history.
    await framesThrough(a, "m-card-b", "activity.recorded");
    const before = await rows(board);

    expect(await mcpMove(board, { after: { id: "card-a" } })).toBe(true);
    expect(await mcpMove(board, { before: { id: "card-b" } })).toBe(true);

    expect(await rows(board)).toEqual(before);
    a.send({ type: "column.rename", mutationId: "m-sentinel", id: "col", title: "Todo" });
    expect((await framesThrough(a, "m-sentinel")).map((frame) => frame.type)).toEqual(["column.rename"]);

    // Somewhere else is still a move.
    expect(await mcpMove(board, { after: { id: "card-b" } })).toBe(true);
    const after = await rows(board);
    expect(after.positions.map((row) => row.id)).toEqual(["card-a", "card-b", "card-c"]);
    expect(after.activities).toBe(before.activities + 1);
  });
});
