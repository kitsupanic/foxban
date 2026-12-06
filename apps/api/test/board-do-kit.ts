import {
  ServerMessageSchema,
  type Activity,
  type Comment,
  type ClientMessage,
  type ServerMessage,
} from "@foxban/shared";
import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { attachmentObjectKey } from "../src/attachment-lifecycle";
import {
  INTERNAL_BOARD_ID_HEADER,
  INTERNAL_CAN_MANAGE_COLUMNS_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../src/internal-headers";
import { MCP_COMMAND_PATH, STAGE_ATTACHMENT_PATH, routePath } from "../src/board-api";

/** A live comment is stamped by the client and must sit near the board's clock (ADR 0074), so fixtures count from now. */
export const T0 = Date.now();
/**
 * BoardDO behaviour driven through real hibernatable WebSockets: every test
 * talks to the DO the way a browser does (upgrade, snapshot, mutations,
 * broadcasts) so the protocol in packages/shared is what gets asserted.
 *
 * Each test uses its own `idFromName` so board state can never leak sideways.
 */

export interface Frame {
  /** Exactly the bytes the DO sent — needed to prove broadcasts are verbatim. */
  raw: string;
  message: ServerMessage;
}

export interface Client {
  board: string;
  /** Resolves on the next frame from the DO; a missing frame surfaces as the test's own timeout. */
  next(): Promise<Frame>;
  send(message: unknown): void;
  sendRaw(raw: string): void;
  close(): void;
  closed: Promise<CloseEvent>;
}

const open: Client[] = [];

/** Closes every socket the test opened; each suite runs it after each test. */
export function closeOpenClients(): void {
  while (open.length > 0) {
    try {
      open.pop()?.close();
    } catch {
      // The restart test aborts the DO, which tears its sockets down first:
      // closing one of those again throws and must not fail the teardown.
    }
  }
}

/**
 * The DO re-resolves access in D1 before it accepts a socket, so a test identity
 * needs real user, board and grant rows. Idempotent: repeated connects are cheap.
 */
export async function seedIdentity(board: string, userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
    ).bind(userId, `${userId}@board-do.test`, userId, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,access_mode,created_at)
       VALUES(?,?,?,'square-kanban','amber','restricted',?)`,
    ).bind(board, board, userId, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'manager')`,
    ).bind(board, userId),
    // A board manager manages only while in the board's workspace (ADR 0066).
    env.DB.prepare(
      `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
       SELECT workspace_id,?,'member',?,? FROM boards WHERE id=?`,
    ).bind(userId, now, now, board),
  ]);
}

/** Headers for a direct transfer prepare/import: both admit the actor against D1. */
export async function transferHeaders(board: string, userId = "test-user"): Promise<Record<string, string>> {
  await seedIdentity(board, userId);
  return {
    "Content-Type": "application/json",
    [INTERNAL_BOARD_ID_HEADER]: board,
    [INTERNAL_USER_ID_HEADER]: userId,
  };
}

export async function connect(
  board: string,
  userId = "test-user",
  canManageColumns = true,
): Promise<Client> {
  await seedIdentity(board, userId);
  const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
  const response = await stub.fetch("https://board.test/ws", {
    headers: {
      Upgrade: "websocket",
      [INTERNAL_BOARD_ID_HEADER]: board,
      [INTERNAL_USER_ID_HEADER]: userId,
      [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: String(canManageColumns),
    },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("the DO did not return a WebSocket");

  const queue: Frame[] = [];
  const waiters: Array<(frame: Frame) => void> = [];

  socket.addEventListener("message", (event: MessageEvent) => {
    const raw = event.data as string;
    const frame: Frame = { raw, message: ServerMessageSchema.parse(JSON.parse(raw)) };
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  const closed = new Promise<CloseEvent>((resolve) => {
    socket.addEventListener("close", resolve, { once: true });
  });
  socket.accept();

  const client: Client = {
    board,
    closed,
    next() {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<Frame>((resolve) => waiters.push(resolve));
    },
    send(message) {
      socket.send(JSON.stringify(message));
    },
    sendRaw(raw) {
      socket.send(raw);
    },
    close() {
      // Explicit 1000: a codeless close makes the DO's `webSocketClose` handler
      // throw on `ws.close(1005)` (see the note in the yield report).
      socket.close(1000, "test finished");
    },
  };

  open.push(client);
  return client;
}

/**
 * Staging now requires the uploader's identity: the DO resolves that user's current
 * access to the board itself, so the fixture seeds one like any other caller.
 */
export async function stageAttachment(board: string, attachmentId: string): Promise<string> {
  await seedIdentity(board, "test-user");
  const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
  const response = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [INTERNAL_BOARD_ID_HEADER]: board,
      [INTERNAL_USER_ID_HEADER]: "test-user",
    },
    body: JSON.stringify({ id: attachmentId }),
  });
  expect(response.status).toBe(204);
  const objectKey = attachmentObjectKey(board, attachmentId);
  await env.ATTACHMENTS.put(objectKey, Uint8Array.of(1, 2, 3));
  return objectKey;
}

export async function expectObjectDeleted(objectKey: string): Promise<void> {
  await expect
    .poll(async () => (await env.ATTACHMENTS.head(objectKey)) === null)
    .toBe(true);
}

/**
 * The instance surface these tests stub: the admission's authorization read, plus the
 * hook a test uses to put the real read back. Cast once, at a named const.
 */
export type StubBoardDO = {
  currentBoardAccess: (boardId: string, userId: string) => Promise<unknown>;
  restoreAccess: () => void;
};

/**
 * Simulates the interleaving the admission window exists for: a prepare lands while a
 * protected path's D1 authorization read is still out, so the verdict that read returns
 * describes a policy that has already moved. One-shot by construction — the stub puts
 * itself back — and the fence it leaves behind is cleared with `releaseSimulatedFence`.
 */
export async function raceBoundaryDuringAccessRead(board: string): Promise<void> {
  const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
  await runInDurableObject(stub, (instance, state) => {
    const target = instance as unknown as StubBoardDO;
    const real = target.currentBoardAccess.bind(instance);
    target.currentBoardAccess = async (boardId: string, userId: string) => {
      target.currentBoardAccess = real;
      const verdict = await real(boardId, userId);
      state.storage.sql.exec(
        `UPDATE board_access_state SET generation=generation+1,frozen=1,pending_operation_id='raced-prepare' WHERE id=1`,
      );
      return verdict;
    };
  });
}

/** Clears the fence a simulated prepare left, so the board is live for later requests. */
export async function releaseSimulatedFence(board: string): Promise<void> {
  await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
    state.storage.sql.exec(
      `UPDATE board_access_state SET frozen=0,pending_operation_id=NULL WHERE id=1`,
    );
  });
}

/** A column the v34 description-total triggers read cannot be dropped while they stand; replaying v34 puts them back. */
export function dropDescriptionTotalTriggers(sql: SqlStorage): void {
  for (const trigger of ["insert", "delete", "update"]) sql.exec(`DROP TRIGGER IF EXISTS cards_description_total_${trigger}`);
}

/** Rows a board object's own storage holds, for asserting a refused write left nothing. */
export function countDurableRows(
  board: string,
  sql: string,
  ...params: (string | number)[]
): Promise<number> {
  return runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) =>
    state.storage.sql.exec<{ n: number }>(sql, ...params).toArray()[0]!.n,
  );
}
export type BoardDOWithBucket = {
  attachmentBucket: R2Bucket;
  alarm(): Promise<void>;
  fetch(request: Request): Promise<Response>;
};

export function asBoardDOWithBucket(instance: unknown): BoardDOWithBucket {
  if (
    typeof instance !== "object" ||
    instance === null ||
    !("attachmentBucket" in instance)
  ) {
    throw new Error("expected BoardDO with attachmentBucket");
  }
  return instance as unknown as BoardDOWithBucket;
}


/** The snapshot, plus every activity row the board holds: the snapshot itself carries none (ADR 0073), so this reads them from storage. */
export async function snapshotOf(client: Client) {
  const frame = await client.next();
  if (frame.message.type !== "snapshot") {
    throw new Error(`expected a snapshot first, got ${frame.message.type}`);
  }
  expect(frame.message).not.toHaveProperty("activities");
  const activities = await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(client.board)), (_instance, state) =>
    state.storage.sql
      .exec<Omit<Activity, "detail"> & { detailJson: string }>(
        `SELECT id, card_id AS cardId, actor_id AS actorId, sequence, created_at AS createdAt, detail_json AS detailJson
           FROM activities ORDER BY card_id, sequence`,
      )
      .toArray()
      .map(({ detailJson, ...row }): Activity => ({ ...row, detail: JSON.parse(detailJson) })),
  );
  return { ...frame.message, activities };
}

/** One card's comments, oldest first with tombstones: the snapshot carries only counts (ADR 0078), so this reads them through the DO's own route. */
export async function commentsOf(board: string, cardId: string) {
  const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
  const response = await stub.fetch(`https://board.internal${routePath("cardComments", { cardId })}`, {
    headers: { [INTERNAL_BOARD_ID_HEADER]: board },
  });
  expect(response.status).toBe(200);
  return (await response.json<{ comments: Comment[] }>()).comments;
}

export async function awaitMatching<T extends ServerMessage>(
  client: Client,
  predicate: (message: ServerMessage) => message is T,
): Promise<T> {
  for (;;) {
    const { message } = await client.next();
    if (predicate(message)) return message;
  }
}

/** Every frame up to and including the one `predicate` matches, so a test can assert what came before it. */
export async function framesThrough(client: Client, predicate: (message: ServerMessage) => boolean): Promise<ServerMessage[]> {
  const frames: ServerMessage[] = [];
  for (;;) {
    const { message } = await client.next();
    frames.push(message);
    if (predicate(message)) return frames;
  }
}

/** Waits for a specific verbatim client-mutation broadcast, skipping other server frames. */
export async function awaitBroadcast(client: Client, mutationId: string): Promise<ClientMessage> {
  return awaitMatching(
    client,
    (message): message is ClientMessage =>
      message.type !== "snapshot" &&
      message.type !== "error" &&
      message.type !== "activity.recorded" &&
      message.type !== "cards.archived" &&
      message.type !== "archive.purged" &&
      message.type !== "card.numbered" &&
      message.type !== "card.restored" &&
      message.type !== "card.imported" &&
      message.type !== "positions.rebalanced" &&
      message.type !== "github.invalidated" &&
      message.mutationId === mutationId,
  );
}

export async function awaitActivity(client: Client, mutationId: string): Promise<Activity[]> {
  const message = await awaitMatching(
    client,
    (candidate): candidate is Extract<ServerMessage, { type: "activity.recorded" }> =>
      candidate.type === "activity.recorded" && candidate.mutationId === mutationId,
  );
  return message.activities;
}

export async function awaitError(
  client: Client,
  mutationId: string | null,
): Promise<Extract<ServerMessage, { type: "error" }>> {
  return awaitMatching(
    client,
    (message): message is Extract<ServerMessage, { type: "error" }> =>
      message.type === "error" && message.mutationId === mutationId,
  );
}

/** Seeds `col-1` with `card-1`, the fixture every card-details test starts from. */
export async function seedCard(client: Client, mutationPrefix: string): Promise<void> {
  client.send({
    type: "column.create",
    mutationId: `${mutationPrefix}-col`,
    id: "col-1",
    title: "Todo",
    position: "a0",
  });
  client.send({
    type: "card.create",
    mutationId: `${mutationPrefix}-card`,
    id: "card-1",
    columnId: "col-1",
    title: "Ship M7",
    position: "a0",
  });
  await awaitBroadcast(client, `${mutationPrefix}-card`);
}

export async function sendWithActivity(client: Client, message: ClientMessage): Promise<Activity[]> {
  client.send(message);
  expect(await awaitBroadcast(client, message.mutationId)).toEqual(message);
  return awaitActivity(client, message.mutationId);
}

/** Runs one MCP command against the DO the way the Worker does. */
export async function mcpCommand(board: string, command: Record<string, unknown>) {
  await seedIdentity(board, "test-user");
  const response = await env.BOARD_DO.get(env.BOARD_DO.idFromName(board)).fetch(
    `https://board.internal${MCP_COMMAND_PATH}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
        [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: "true",
      },
      body: JSON.stringify({
        credentialId: "cred-1",
        inputHash: "0".repeat(64),
        board: { id: board, key: "ORD", name: board, appOrigin: "https://foxban.test" },
        command: { operationKey: crypto.randomUUID(), ...command },
      }),
    },
  );
  expect(response.status).toBe(200);
  return response.json<{ ok: boolean; error?: { code: string } }>();
}

export function rootPositions(board: string): Promise<{ id: string; position: string }[]> {
  return runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) =>
    state.storage.sql
      .exec<{ id: string; position: string }>("SELECT id, position FROM cards ORDER BY position, id")
      .toArray(),
  );
}
