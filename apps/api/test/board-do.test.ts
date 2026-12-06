import {
  REALTIME_PROTOCOL_VERSION,
  DESCRIPTION_MAX_BYTES,
  descriptionByteLength,
  ServerMessageSchema,
  TRANSFER_TERMINAL_CODE,
  type Card,
  type ClientMessage,
  type ServerMessage,
} from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  INTERNAL_BOARD_ID_HEADER,
  INTERNAL_CAN_MANAGE_COLUMNS_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../src/internal-headers";
import { STAGE_ATTACHMENT_PATH } from "../src/board-api";
import { boardDestination, boardSource, run as runCardTransfer } from "../src/card-transfer";
import { BOARD_DESCRIPTION_MAX_BYTES } from "../src/mutation-gate";
import { pausedD1 } from "./paused-d1";
import {
  T0,
  type Frame,
  closeOpenClients,
  seedIdentity,
  connect,
  stageAttachment,
  expectObjectDeleted,
  type StubBoardDO,
  raceBoundaryDuringAccessRead,
  releaseSimulatedFence,
  countDurableRows,
  snapshotOf,
  commentsOf,
  awaitMatching,
  framesThrough,
  awaitBroadcast,
  awaitActivity,
  awaitError,
  seedCard,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO", () => {
  it("refuses a non-upgrade request", async () => {
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName("board-plain-http"));
    const response = await stub.fetch("https://board.test/ws");
    expect(response.status).toBe(426);
  });

  it.each([undefined, "true"])("requires legacy attachment capability %s to reconnect before retrying", async (capability) => {
    const board = `board-legacy-capability-${String(capability)}`;
    const client = await connect(board);
    const baseline = await snapshotOf(client);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    await runInDurableObject(stub, (_instance, state) => {
      state.getWebSockets()[0]!.serializeAttachment({
        userId: "test-user", boardId: board, protocolVersion: REALTIME_PROTOCOL_VERSION,
        ...(capability === undefined ? {} : { canManageColumns: capability }),
      });
    });
    const mutation = { type: "column.create", mutationId: "legacy-create", id: "col-1", title: "Retry", position: "a0" };
    client.send(mutation);
    expect(await awaitError(client, mutation.mutationId)).toEqual({
      type: "error", mutationId: mutation.mutationId, message: "Reconnect to change board columns.",
    });
    expect((await client.closed).code).toBe(1012);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(alarm);
    const retry = await connect(board);
    expect(await snapshotOf(retry)).toEqual(baseline);
    retry.send(mutation);
    expect(await awaitBroadcast(retry, mutation.mutationId)).toEqual(mutation);
    expect((await snapshotOf(await connect(board))).columns).toEqual([
      { id: "col-1", title: "Retry", position: "a0", starting: false, completed: false },
    ]);
  });

  it.each([undefined, "TRUE", "false"])("does not grant column rights for internal header %s", async (capability) => {
    const board = `board-header-capability-${String(capability)}`;
    await seedIdentity(board, "test-user");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const response = await stub.fetch("https://board.test/ws", {
      headers: {
        Upgrade: "websocket", [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
        ...(capability === undefined ? {} : { [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: capability }),
      },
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
    const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<ServerMessage>((resolve) => waiters.push(resolve));
    socket.accept();
    try {
      const baseline = await next();
      const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      socket.send(JSON.stringify({ type: "column.create", mutationId: "denied", id: "col-1", title: "Denied", position: "a0" }));
      expect(await next()).toEqual({
        type: "error", mutationId: "denied", message: "Only the board owner or an admin can change columns.",
      });
      expect((await (await connect(board)).next()).message).toEqual(baseline);
      expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(alarm);
    } finally {
      socket.close(1000, "test finished");
    }
  });
  it("refuses mutations from sockets that no longer hold the current generation", async () => {
    const board = "board-inbound-generation";
    const client = await connect(board);
    await snapshotOf(client);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const attachment = await runInDurableObject(stub, (_instance, state) => {
      const socket = state.getWebSockets()[0];
      if (!socket) throw new Error("expected one accepted WebSocket");
      const data = socket.deserializeAttachment() as { generation: number };
      return data;
    });
    expect(attachment.generation).toBe(0);

    // A transition completed and released the board while this socket stayed open,
    // so its generation is spent. A message queued before that must not commit.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE board_access_state SET generation=1 WHERE id=1");
    });
    client.send({
      type: "card.create",
      mutationId: "stale-generation",
      id: "card-stale",
      columnId: "col-1",
      title: "Never written",
      position: "a0",
    });
    expect(await awaitError(client, "stale-generation")).toEqual({
      type: "error",
      mutationId: "stale-generation",
      message: "Board access changed. Reconnect to continue.",
    });
    expect((await client.closed).code).toBe(4010);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cards").toArray()[0]!.n,
      ),
    ).toBe(0);
    expect((await snapshotOf(await connect(board))).cards).toEqual([]);
  });

  it("refuses a mutation from a legacy attachment and while the board is frozen", async () => {
    const board = "board-inbound-legacy";
    const client = await connect(board);
    await snapshotOf(client);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const countCards = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cards").toArray()[0]!.n,
      );

    // A socket accepted before this deploy has no generation to compare, so this DO
    // cannot tell which policy its sender last saw.
    await runInDurableObject(stub, (_instance, state) => {
      state.getWebSockets()[0]!.serializeAttachment({ userId: "test-user", boardId: board });
    });
    client.send({
      type: "card.create",
      mutationId: "legacy-attachment",
      id: "card-legacy",
      columnId: "col-1",
      title: "Never written",
      position: "a0",
    });
    expect(await awaitError(client, "legacy-attachment")).toEqual({
      type: "error",
      mutationId: "legacy-attachment",
      message: "Reconnect to continue.",
    });
    expect((await client.closed).code).toBe(1012);
    expect(await countCards()).toBe(0);

    // A frozen board refuses content even when the socket's generation matches.
    const frozen = await connect(board);
    await snapshotOf(frozen);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE board_access_state SET frozen=1,pending_operation_id='frozen-op' WHERE id=1",
      );
    });
    frozen.send({
      type: "card.create",
      mutationId: "frozen-board",
      id: "card-frozen",
      columnId: "col-1",
      title: "Never written",
      position: "a0",
    });
    expect((await frozen.closed).code).toBe(4010);
    expect(await countCards()).toBe(0);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE board_access_state SET frozen=0,pending_operation_id=NULL WHERE id=1",
      );
    });
    expect((await snapshotOf(await connect(board))).cards).toEqual([]);
  });

  it("resolves the caller's capability itself instead of trusting the connection header", async () => {
    const board = "board-capability-reresolved";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
      ).bind("owner-user", "owner-user@board-do.test", "Owner", now),
      env.DB.prepare(
        `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
      ).bind("plain-member", "plain-member@board-do.test", "Plain member", now),
      env.DB.prepare(
        `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,access_mode,created_at)
         VALUES(?,?,?,'square-kanban','amber','restricted',?)`,
      ).bind(board, board, "owner-user", now),
      env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'member')`)
        .bind(board, "plain-member"),
    ]);

    // The header claims management; the DO's own, later read of D1 says otherwise,
    // and the narrower verdict wins.
    const response = await env.BOARD_DO.get(env.BOARD_DO.idFromName(board)).fetch(
      "https://board.test/ws",
      {
        headers: {
          Upgrade: "websocket",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "plain-member",
          [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: "true",
        },
      },
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const frames: unknown[] = [];
    const waiters: Array<() => void> = [];
    socket.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)));
      waiters.shift()?.();
    });
    const nextFrame = async () => {
      if (frames.length === 0) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return frames.shift();
    };
    await nextFrame();
    socket.send(
      JSON.stringify({ type: "column.create", mutationId: "member-column", id: "col-1", title: "Denied", position: "a0" }),
    );
    expect(await nextFrame()).toEqual({
      type: "error",
      mutationId: "member-column",
      message: "Only the board owner or an admin can change columns.",
    });
    socket.close(1000, "test finished");
  });

  it("rechecks the caller's current access for internal MCP reads and mutations", async () => {
    const board = "board-mcp-recheck";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
      ).bind("mcp-owner", "mcp-owner@board-do.test", "MCP owner", now),
      env.DB.prepare(
        `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
      ).bind("mcp-reader", "mcp-reader@board-do.test", "MCP reader", now),
      env.DB.prepare(
        `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,access_mode,created_at)
         VALUES(?,?,?,'square-kanban','amber','restricted',?)`,
      ).bind(board, board, "mcp-owner", now),
      env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'member')`)
        .bind(board, "mcp-reader"),
    ]);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const body = JSON.stringify({
      board: { id: board, key: "MCPRECHECK", name: "Recheck", appOrigin: "https://app.example" },
    });
    const call = () =>
      stub.fetch("https://board.internal/internal/mcp/board", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "mcp-reader",
        },
        body,
      });
    expect((await call()).status).toBe(200);

    // Authority revoked with no journal entry and no fence: the DO's own read is
    // the only thing that can notice, and it must.
    await env.DB.prepare("DELETE FROM board_members WHERE board_id=? AND user_id=?")
      .bind(board, "mcp-reader")
      .run();
    expect((await call()).status).toBe(403);

    // A transition in D1 that has not reached this DO yet is a retry, not a denial.
    await env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'member')`)
      .bind(board, "mcp-reader")
      .run();
    await env.DB.prepare("UPDATE boards SET pending_access_operation_id='pending-op' WHERE id=?")
      .bind(board)
      .run();
    const transitioning = await call();
    expect(transitioning.status).toBe(503);
    expect(await transitioning.json()).toMatchObject({ code: "access_change_pending" });
  });

  it("refuses an MCP command whose authorization read outlived the fence it was admitted under", async () => {
    const board = "board-mcp-admission-race";
    const client = await connect(board);
    await snapshotOf(client);
    client.send({
      type: "column.create",
      mutationId: "race-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "race-col");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const command = (mutationTitle: string) =>
      stub.fetch("https://board.internal/internal/mcp/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          credentialId: "cred-race",
          inputHash: "a".repeat(64),
          board: { id: board, key: "MCPRACE1", name: "Race", appOrigin: "https://app.example" },
          command: {
            operation: "create_task",
            operationKey: crypto.randomUUID(),
            columnId: "col-1",
            title: mutationTitle,
            taskType: "task",
            priority: "medium",
            assigneeId: null,
          },
        }),
      });
    expect((await command("Admitted before the fence")).status).toBe(200);

    // A prepare lands while the next command's access read is still outstanding: the
    // granted verdict is already stale when it arrives, so nothing may be written
    // under it.
    await raceBoundaryDuringAccessRead(board);
    const refused = await command("Never written");
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "access_change_pending" });
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(1);
    await releaseSimulatedFence(board);
    client.close();
  });

  it("resolves an MCP assignee's eligibility itself instead of trusting the caller", async () => {
    const board = "board-mcp-assignee";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`,
      ).bind("mcp-assignee", "mcp-assignee@board-do.test", "Assignee", now),
      env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'member')`)
        .bind(board, "mcp-assignee"),
    ]);
    const client = await connect(board);
    await snapshotOf(client);
    client.send({
      type: "column.create",
      mutationId: "assignee-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "assignee-col");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const createFor = (assigneeId: string | null) =>
      stub.fetch("https://board.internal/internal/mcp/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          credentialId: "cred-assignee",
          inputHash: "b".repeat(64),
          board: { id: board, key: "MCPASSIGN", name: "Assignees", appOrigin: "https://app.example" },
          command: {
            operation: "create_task",
            operationKey: crypto.randomUUID(),
            columnId: "col-1",
            title: "Assigned task",
            taskType: "task",
            priority: "medium",
            assigneeId,
          },
        }),
      });

    expect(await (await createFor("mcp-assignee")).json()).toMatchObject({ ok: true });

    // The verdict no longer travels with the call: the assignee is resolved when the
    // command runs, so a grant removed in between is seen instead of inherited.
    await env.DB.prepare("DELETE FROM board_members WHERE board_id=? AND user_id=?")
      .bind(board, "mcp-assignee")
      .run();
    const revoked = await createFor("mcp-assignee");
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({
      ok: false,
      error: { code: "assignee_not_member" },
    });
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(1);
    client.close();
  });

  it("refuses attachment staging whose authorization read outlived the fence it was admitted under", async () => {
    const board = "board-staging-admission-race";
    const refusedId = crypto.randomUUID();
    await stageAttachment(board, crypto.randomUUID());
    await raceBoundaryDuringAccessRead(board);

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const refused = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({ id: refusedId }),
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "access_change_pending" });
    // The lease the refused staging would have written is not there: a dead event
    // cannot leave durable cleanup work behind a fence it never passed.
    expect(
      await countDurableRows(
        board,
        "SELECT COUNT(*) AS n FROM attachment_cleanup WHERE attachment_id = ?",
        refusedId,
      ),
    ).toBe(0);
    await releaseSimulatedFence(board);
  });

  it("refuses a socket whose authorization read outlived a board delete", async () => {
    const board = "board-socket-delete-race";
    (await connect(board)).close();
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // The delete lands while the socket's D1 read is out: it has already closed every socket it could see.
    await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as StubBoardDO & { deleting: boolean };
      const real = target.currentBoardAccess.bind(instance);
      target.currentBoardAccess = async (boardId: string, userId: string) => {
        target.currentBoardAccess = real;
        const verdict = await real(boardId, userId);
        target.deleting = true;
        return verdict;
      };
    });
    const refused = await stub.fetch("https://board.test/ws", {
      headers: { Upgrade: "websocket", [INTERNAL_BOARD_ID_HEADER]: board, [INTERNAL_USER_ID_HEADER]: "test-user" },
    });
    expect(refused.status).toBe(410);
    expect(refused.webSocket).toBeNull();
    expect(await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length)).toBe(0);
  });

  it("refuses an admission whose authorization read outlives the five-second bound", async () => {
    const board = "board-admission-deadline";
    const client = await connect(board);
    await snapshotOf(client);
    client.send({
      type: "column.create",
      mutationId: "deadline-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "deadline-col");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // A dependency that never answers: the window must give up on its own rather than
    // hold this object's input gate, and the answer that eventually arrives is dropped.
    // The library is ES2022, so the executor form is the available spelling here.
    const neverSettles = new Promise<unknown>(() => {});
    await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as StubBoardDO;
      const real = target.currentBoardAccess.bind(instance);
      target.currentBoardAccess = () => neverSettles;
      target.restoreAccess = () => {
        target.currentBoardAccess = real;
      };
    });
    const command = () =>
      stub.fetch("https://board.internal/internal/mcp/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          credentialId: "cred-deadline",
          inputHash: "c".repeat(64),
          board: { id: board, key: "MCPDEAD", name: "Deadline", appOrigin: "https://app.example" },
          command: {
            operation: "create_task",
            operationKey: crypto.randomUUID(),
            columnId: "col-1",
            title: "Never written",
            taskType: "task",
            priority: "medium",
            assigneeId: null,
          },
        }),
      });

    const started = Date.now();
    const refused = await command();
    const elapsed = Date.now() - started;
    // A dependency that did not answer is an ordinary retryable failure: it is not the
    // transition signal and not a denial, because neither was established.
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("2");
    expect(await refused.json()).toMatchObject({ code: "internal_error" });
    expect(elapsed).toBeGreaterThanOrEqual(4_000);
    expect(elapsed).toBeLessThan(15_000);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(0);

    // The gate was released by the deadline, not left closed: the same board serves the
    // next request as soon as its dependency answers again.
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as StubBoardDO).restoreAccess();
    });
    expect((await command()).status).toBe(200);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(1);
    await releaseSimulatedFence(board);
    client.close();
  }, 30_000);

  it("answers an assignee check whose D1 read outlives the five-second bound with a retry, keeps the socket open and applies the next frame", async () => {
    const board = "board-assignee-deadline";
    const client = await connect(board);
    await snapshotOf(client);
    client.send({ type: "column.create", mutationId: "assignee-col", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(client, "assignee-col");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // D1 never answers the eligibility read: the window must give up on its own rather than hold the input gate.
    const neverAnswers = new Promise<void>(() => {});
    const paused = pausedD1(() => neverAnswers);
    type WithEnv = { env: typeof env };
    const realEnv = await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as WithEnv;
      const real = target.env;
      target.env = { ...real, DB: paused.db };
      return real;
    });
    const createCard = (mutationId: string, id: string, assigneeId?: string) =>
      client.send({ type: "card.create", mutationId, id, columnId: "col-1", title: id, position: "a0", ...(assigneeId ? { assigneeId } : {}) });

    const started = Date.now();
    createCard("assignee-hang", "card-hung", "test-user");
    const refused = await awaitError(client, "assignee-hang");
    const elapsed = Date.now() - started;
    expect(refused.message).toBe("Assignee could not be confirmed. Try again.");
    expect(elapsed).toBeGreaterThanOrEqual(4_000);
    expect(elapsed).toBeLessThan(15_000);
    // The read was attempted once, nothing was written, and the sender's socket is still open.
    expect(paused.queries()).toBe(1);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(0);
    expect(await Promise.race([client.closed.then(() => "closed" as const), scheduler.wait(200).then(() => "open" as const)])).toBe("open");

    // The gate was released by the deadline: with D1 answering again the same socket's next frame applies.
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as WithEnv).env = realEnv;
    });
    createCard("assignee-next", "card-next", "test-user");
    await awaitBroadcast(client, "assignee-next");
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards WHERE id = 'card-next' AND assignee_id = 'test-user'")).toBe(1);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(1);
  }, 30_000);

  it("answers a failed authorization read as an ordinary retry instead of resetting", async () => {
    const board = "board-admission-rejection";
    const client = await connect(board);
    await snapshotOf(client);
    client.send({
      type: "column.create",
      mutationId: "rejection-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "rejection-col");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // The dependency throws where the admission reads it: that failure must be caught
    // inside the window and answered, not allowed to reject the callback and take the
    // whole object down with it.
    await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as StubBoardDO;
      const real = target.currentBoardAccess.bind(instance);
      target.currentBoardAccess = () => Promise.reject(new Error("D1_ERROR: simulated failure"));
      target.restoreAccess = () => {
        target.currentBoardAccess = real;
      };
    });
    const command = () =>
      stub.fetch("https://board.internal/internal/mcp/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          credentialId: "cred-rejection",
          inputHash: "d".repeat(64),
          board: { id: board, key: "MCPREJECT", name: "Rejection", appOrigin: "https://app.example" },
          command: {
            operation: "create_task",
            operationKey: crypto.randomUUID(),
            columnId: "col-1",
            title: "Never written",
            taskType: "task",
            priority: "medium",
            assigneeId: null,
          },
        }),
      });

    const refused = await command();
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("2");
    expect(await refused.json()).toMatchObject({ code: "internal_error" });
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(0);

    // The object survived the dependency failure: its next request is served normally.
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as StubBoardDO).restoreAccess();
    });
    expect((await command()).status).toBe(200);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(1);
    client.close();
  });

  it("refuses an upgrade without socket identity", async () => {
    const board = "board-missing-identity";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const response = await stub.fetch("https://board.test/ws", {
      headers: { Upgrade: "websocket", [INTERNAL_BOARD_ID_HEADER]: board },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("invalid user id");
  });

  it.each([undefined, "invalid/board"])("rejects an upgrade with invalid board identity %s", async (boardId) => {
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName("board-invalid-header"));
    const headers: Record<string, string> = {
      Upgrade: "websocket",
      [INTERNAL_USER_ID_HEADER]: "test-user",
    };
    if (boardId !== undefined) headers[INTERNAL_BOARD_ID_HEADER] = boardId;
    const response = await stub.fetch("https://board.test/ws", { headers });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("invalid board id");
  });

  it("rejects a message when the serialized socket identity is malformed", async () => {
    const board = "board-malformed-identity";
    const a = await connect(board);
    await snapshotOf(a);
    await runInDurableObject(
      env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
      (_instance, state) => {
        const socket = state.getWebSockets()[0];
        if (!socket) throw new Error("expected one accepted WebSocket");
        socket.serializeAttachment({ userId: 7 });
      },
    );

    a.send({
      type: "column.create",
      mutationId: "malformed-identity",
      id: "column-1",
      title: "Never written",
      position: "a0",
    });
    expect(await awaitError(a, "malformed-identity")).toEqual({
      type: "error",
      mutationId: "malformed-identity",
      message: "socket identity is missing",
    });
    expect((await snapshotOf(await connect(board))).columns).toEqual([]);
    expect((await a.closed).code).toBe(4001);
  });

  it("greets a fresh socket with an empty snapshot", async () => {
    const snapshot = await snapshotOf(await connect("board-empty"));
    expect(snapshot.columns).toEqual([]);
    expect(snapshot.cards).toEqual([]);
    expect(snapshot.archivedCards).toEqual([]);
  });

  it("round-trips column and card mutations into a later socket's snapshot", async () => {
    const a = await connect("board-crud");
    await snapshotOf(a);

    a.send({ type: "column.create", mutationId: "m1", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(a, "m1");
    a.send({
      type: "card.create",
      mutationId: "m2",
      id: "card-1",
      columnId: "col-1",
      title: "Write tests",
      position: "a0",
    });
    await awaitBroadcast(a, "m2");
    a.send({ type: "column.rename", mutationId: "m3", id: "col-1", title: "In progress" });
    await awaitBroadcast(a, "m3");
    a.send({
      type: "card.update",
      mutationId: "m4",
      id: "card-1",
      title: "Write DO tests",
      description: "cover the protocol",
    });
    await awaitBroadcast(a, "m4");

    // A brand-new connection must see the accumulated state, in camelCase.
    const snapshot = await snapshotOf(await connect("board-crud"));
    expect(snapshot.columns).toEqual([{ id: "col-1", title: "In progress", position: "a0", starting: false, completed: false }]);
    expect(snapshot.cards).toHaveLength(1);
    const card = snapshot.cards[0] as Card;
    expect(card).toMatchObject({
      id: "card-1",
      columnId: "col-1",
      title: "Write DO tests",
      description: "cover the protocol",
      position: "a0",
    });
    expect(typeof card.createdAt).toBe("number");
    expect(card.updatedAt).toBeGreaterThanOrEqual(card.createdAt);
  });

  it("applies a partial card.update without clobbering the other field", async () => {
    const a = await connect("board-partial");
    await snapshotOf(a);

    a.send({ type: "column.create", mutationId: "p1", id: "c", title: "C", position: "a0" });
    a.send({
      type: "card.create",
      mutationId: "p2",
      id: "k",
      columnId: "c",
      title: "Title",
      position: "a0",
    });
    a.send({ type: "card.update", mutationId: "p3", id: "k", description: "only the body" });
    await awaitBroadcast(a, "p3");

    const snapshot = await snapshotOf(await connect("board-partial"));
    expect(snapshot.cards[0]).toMatchObject({ title: "Title", description: "only the body" });
  });

  it("refuses a description edit that grows the board past its bound, and lets a shrinking edit through", async () => {
    const board = "board-description-total-bound";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "db1", id: "c", title: "C", position: "a0" });
    a.send({ type: "card.create", mutationId: "db2", id: "k", columnId: "c", title: "Title", position: "a0" });
    a.send({ type: "card.update", mutationId: "db3", id: "k", description: "abcd" });
    await awaitBroadcast(a, "db3");

    // Filler cards holding the whole bound between them, each counted with its two JSON quotes, leave the board 22 bytes
    // over it with the card's own description (a SQLite value tops out at 2 MB).
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      const now = Date.now();
      const fillerBytes = 1024 * 1024;
      for (let i = 0; i < BOARD_DESCRIPTION_MAX_BYTES / fillerBytes; i++) {
        state.storage.sql.exec(
          `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
           VALUES (?, 'c', 'Filler', hex(zeroblob(?)), ?, ?, ?, ?)`,
          `filler-${i}`,
          fillerBytes / 2,
          `b${i}`,
          100 + i,
          now,
          now,
        );
      }
    });

    a.send({ type: "card.update", mutationId: "db4", id: "k", description: "abcdef" });
    expect((await awaitError(a, "db4")).message).toMatch(/size limit/);

    a.send({ type: "card.update", mutationId: "db5", id: "k", description: "ab" });
    await awaitBroadcast(a, "db5");
    const description = await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) =>
      state.storage.sql.exec<{ description: string }>("SELECT description FROM cards WHERE id = 'k'").one().description,
    );
    expect(description).toBe("ab");
  });

  it("refuses a restore that would bring archived description bytes back past the board's bound", async () => {
    const board = "board-description-restore-bound";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "rb1", id: "c", title: "C", position: "a0" });
    a.send({ type: "card.create", mutationId: "rb2", id: "k", columnId: "c", title: "Title", position: "a0" });
    a.send({ type: "card.update", mutationId: "rb3", id: "k", description: "abcd" });
    a.send({ type: "card.delete", mutationId: "rb4", id: "k" });
    await awaitBroadcast(a, "rb4");

    // Filler cards hold the whole bound between them (and their JSON quotes), so the archived card's description would take the board past it.
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      const now = Date.now();
      const fillerBytes = 1024 * 1024;
      for (let i = 0; i < BOARD_DESCRIPTION_MAX_BYTES / fillerBytes; i++) {
        state.storage.sql.exec(
          `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
           VALUES (?, 'c', 'Filler', hex(zeroblob(?)), ?, ?, ?, ?)`,
          `filler-${i}`,
          fillerBytes / 2,
          `b${i}`,
          100 + i,
          now,
          now,
        );
      }
    });

    a.send({ type: "card.restore", mutationId: "rb5", id: "k", columnId: "c", position: "a1" });
    expect((await awaitError(a, "rb5")).message).toMatch(/size limit/);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards WHERE id = 'k' AND archived_at IS NOT NULL")).toBe(1);
  });

  it("refuses a transfer that would grow the destination's descriptions past the bound, and the card stays on its source, unlocked", async () => {
    const source = "board-description-bound-source", destination = "board-description-bound-destination";
    const a = await connect(source); await snapshotOf(a); await seedCard(a, "bound");
    a.send({ type: "card.update", mutationId: "bound-description", id: "card-1", description: "abcd" });
    await awaitBroadcast(a, "bound-description");
    const b = await connect(destination); await snapshotOf(b);
    b.send({ type: "column.create", mutationId: "bound-column", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(b, "bound-column");
    const destinationStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
    // Filler cards hold the whole bound between them (and their JSON quotes), so the moved card's description would take the destination past it.
    await runInDurableObject(destinationStub, (_instance, state) => {
      const now = Date.now();
      const fillerBytes = 1024 * 1024;
      for (let i = 0; i < BOARD_DESCRIPTION_MAX_BYTES / fillerBytes; i++) {
        state.storage.sql.exec(
          `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
           VALUES (?, 'col-1', 'Filler', hex(zeroblob(?)), ?, ?, ?, ?)`,
          `filler-${i}`, fillerBytes / 2, `b${i}`, 100 + i, now, now,
        );
      }
    });

    const ids = { transferId: "bound-transfer", sourceBoardId: source, cardId: "card-1", destinationBoardId: destination };
    const outcome = await runCardTransfer(ids, boardSource(env, ids, "test-user"), boardDestination(env, ids, "test-user"), "col-1", new Set(["test-user"]));

    // Terminal: the saga fenced the operation as aborted and released the source lock, so the client must rotate the id.
    expect(outcome).toEqual({ kind: "refused", status: 409, error: expect.stringMatching(/size limit/), code: TRANSFER_TERMINAL_CODE });
    const facts = await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(source)), (_instance, state) => ({
      cards: state.storage.sql.exec("SELECT id FROM cards").toArray(),
      locks: state.storage.sql.exec("SELECT card_id FROM card_transfer_locks").toArray(),
      operations: state.storage.sql.exec("SELECT state FROM card_transfer_operations").toArray(),
    }));
    expect(facts).toEqual({ cards: [{ id: "card-1" }], locks: [], operations: [{ state: "aborted" }] });
    expect(await countDurableRows(destination, "SELECT COUNT(*) AS n FROM cards WHERE id = 'card-1'")).toBe(0);
  });

  it("answers a retried aborted transfer with its terminal 410 while a newer transfer holds the card's lock", async () => {
    const source = "board-release-newer-source", destination = "board-release-newer-destination";
    const a = await connect(source); await snapshotOf(a); await seedCard(a, "newer");
    const b = await connect(destination); await snapshotOf(b);
    b.send({ type: "column.create", mutationId: "newer-column", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(b, "newer-column");
    const ids = { transferId: "older-transfer", sourceBoardId: source, cardId: "card-1", destinationBoardId: destination };
    // T1 is fenced aborted at the destination; T2 now holds the source card's lock.
    expect((await boardDestination(env, ids).abort()).status).toBe(200);
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(source)), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at) VALUES ('card-1', 'newer-transfer', ?, 'prepared', ?)",
        destination, Date.now() + 60_000,
      );
    });

    const outcome = await runCardTransfer(ids, boardSource(env, ids, "test-user"), boardDestination(env, ids, "test-user"), "col-1", new Set(["test-user"]));

    expect(outcome).toEqual({ kind: "refused", status: 410, error: "transfer operation was aborted", code: TRANSFER_TERMINAL_CODE });
    expect(await countDurableRows(source, "SELECT COUNT(*) AS n FROM card_transfer_locks WHERE transfer_id = 'newer-transfer'")).toBe(1);
  });

  it("archives cards when a column is deleted, broadcasts cards.archived, and restores into a surviving column", async () => {
    const a = await connect("board-cascade");
    const b = await connect("board-cascade");
    await snapshotOf(a);
    await snapshotOf(b);

    a.send({ type: "column.create", mutationId: "d1", id: "col-a", title: "A", position: "a0" });
    await awaitBroadcast(a, "d1");
    await awaitBroadcast(b, "d1");

    a.send({ type: "column.create", mutationId: "d2", id: "col-b", title: "B", position: "a1" });
    await awaitBroadcast(a, "d2");
    await awaitBroadcast(b, "d2");

    a.send({ type: "label.create", mutationId: "d-lbl", id: "lbl-1", name: "Bug", color: "red" });
    await awaitBroadcast(a, "d-lbl");
    await awaitBroadcast(b, "d-lbl");

    a.send({
      type: "card.create",
      mutationId: "d3",
      id: "card-a1",
      columnId: "col-a",
      title: "doomed",
      position: "a0",
    });
    await awaitBroadcast(a, "d3");
    await awaitBroadcast(b, "d3");

    a.send({
      type: "card.create",
      mutationId: "d4",
      id: "card-a2",
      columnId: "col-a",
      title: "also doomed",
      position: "a1",
    });
    await awaitBroadcast(a, "d4");
    await awaitBroadcast(b, "d4");

    a.send({
      type: "card.create",
      mutationId: "d5",
      id: "card-b1",
      columnId: "col-b",
      title: "survivor",
      position: "a0",
    });
    await awaitBroadcast(a, "d5");
    await awaitBroadcast(b, "d5");

    // Seed dependent rows on card-a1 before column deletion.
    a.send({
      type: "checklist.create",
      mutationId: "d-chk",
      id: "item-a1",
      cardId: "card-a1",
      text: "task 1",
      position: "a0",
    });
    await awaitBroadcast(a, "d-chk");
    await awaitBroadcast(b, "d-chk");

    const cascadeAttId = crypto.randomUUID();
    await stageAttachment("board-cascade", cascadeAttId);
    a.send({
      type: "attachment.create",
      mutationId: "d-att",
      id: cascadeAttId,
      cardId: "card-a1",
      fileName: "doc.png",
      contentType: "image/png",
      size: 4,
    });
    await awaitBroadcast(a, "d-att");
    await awaitBroadcast(b, "d-att");

    a.send({
      type: "comment.create",
      mutationId: "d-cmt",
      id: "cmt-a1",
      cardId: "card-a1",
      authorId: "test-user",
      parentCommentId: null,
      body: "important note",
      createdAt: T0,
    });
    await awaitBroadcast(a, "d-cmt");
    await awaitBroadcast(b, "d-cmt");

    a.send({
      type: "label.assign",
      mutationId: "d-la",
      id: "join-a1",
      cardId: "card-a1",
      labelId: "lbl-1",
    });
    await awaitBroadcast(a, "d-la");
    await awaitBroadcast(b, "d-la");

    a.send({
      type: "relation.create",
      mutationId: "d-rel",
      id: "rel-a1-b1",
      sourceCardId: "card-a1",
      targetCardId: "card-b1",
      kind: "blocks",
    });
    await awaitBroadcast(a, "d-rel");
    await awaitBroadcast(b, "d-rel");
    await awaitActivity(a, "d-rel");
    await awaitActivity(b, "d-rel");

    // Capture card-a1 full fields from active snapshot before column deletion.
    const preSnapshot = await snapshotOf(await connect("board-cascade"));
    const originalCardA1 = preSnapshot.cards.find((c) => c.id === "card-a1")!;
    // Send column.delete with deliberate key order / formatting to verify verbatim broadcast.
    const deleteFrameRaw = JSON.stringify({
      type: "column.delete",
      mutationId: "d6",
      id: "col-a",
    });
    a.sendRaw(deleteFrameRaw);

    // Peer b receives verbatim broadcast first, followed by authoritative cards.archived frame.
    const bBroadcastFrame = await b.next();
    expect(bBroadcastFrame.raw).toBe(deleteFrameRaw);
    expect(bBroadcastFrame.message).toEqual({
      type: "column.delete",
      mutationId: "d6",
      id: "col-a",
    });

    const bArchivedFrame = await b.next();
    expect(bArchivedFrame.message.type).toBe("cards.archived");
    const archivedMessage = bArchivedFrame.message as Extract<ServerMessage, { type: "cards.archived" }>;
    expect(archivedMessage.mutationId).toBe("d6");
    expect(archivedMessage.cards).toHaveLength(2);

    const archivedA1 = archivedMessage.cards.find((c) => c.id === "card-a1")!;
    expect(archivedA1).toMatchObject({
      id: "card-a1",
      columnId: "col-a",
      title: "doomed",
      position: "a0",
      archivedColumnTitle: "A",
    });
    expect(typeof archivedA1.archivedAt).toBe("number");
    expect(archivedA1.archivedAt).toBeGreaterThan(0);

    const archivedA2 = archivedMessage.cards.find((c) => c.id === "card-a2")!;
    expect(archivedA2).toMatchObject({
      id: "card-a2",
      columnId: "col-a",
      title: "also doomed",
      position: "a1",
      archivedColumnTitle: "A",
      archivedAt: archivedA1.archivedAt,
    });

    // Client a also receives the verbatim broadcast and cards.archived.
    const aBroadcastFrame = await a.next();
    expect(aBroadcastFrame.raw).toBe(deleteFrameRaw);
    const aArchivedFrame = await a.next();
    expect(aArchivedFrame.message.type).toBe("cards.archived");

    // Snapshot after column deletion: col-a and its cards leave active arrays,
    // archivedCards carries the cards, and every dependent row remains.
    let snapshot = await snapshotOf(await connect("board-cascade"));
    expect(snapshot.columns.map((column) => column.id)).toEqual(["col-b"]);
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-b1"]);
    expect(snapshot.archivedCards.map((card) => card.id).sort()).toEqual(["card-a1", "card-a2"]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-a1"]);
    expect(snapshot.attachments.map((att) => att.id)).toEqual([cascadeAttId]);
    expect((await commentsOf("board-cascade", "card-a1")).map((comment) => comment.id)).toEqual(["cmt-a1"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-a1"]);
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["rel-a1-b1"]);

    // Invalid destination restore produces sender-only error.
    a.send({
      type: "card.restore",
      mutationId: "err-dest",
      id: "card-a1",
      columnId: "col-nonexistent",
      position: "a5",
    });
    const errorBadDest = await awaitError(a, "err-dest");
    expect(errorBadDest).toEqual({
      type: "error",
      mutationId: "err-dest",
      message: "archived card or destination column no longer exists",
    });

    // Missing / purged card restore produces sender-only error.
    a.send({
      type: "card.restore",
      mutationId: "err-missing",
      id: "card-missing",
      columnId: "col-b",
      position: "a5",
    });
    const errorMissing = await awaitError(a, "err-missing");
    expect(errorMissing).toEqual({
      type: "error",
      mutationId: "err-missing",
      message: "archived card or destination column no longer exists",
    });

    // Restore card-a1 into surviving col-b.
    a.send({
      type: "card.restore",
      mutationId: "d7",
      id: "card-a1",
      columnId: "col-b",
      position: "a5",
    });

    // Peer b's next frame is the valid card.restore broadcast, proving neither failed restore reached b.
    const bRestoreFrame = await b.next();
    expect(bRestoreFrame.message).toEqual({
      type: "card.restore",
      mutationId: "d7",
      id: "card-a1",
      columnId: "col-b",
      position: "a5",
    });
    await awaitBroadcast(a, "d7");

    // Assert full card fields and every dependent aggregate row are unchanged in a fresh snapshot.
    snapshot = await snapshotOf(await connect("board-cascade"));
    expect(snapshot.columns.map((column) => column.id)).toEqual(["col-b"]);
    expect(snapshot.cards.map((card) => card.id).sort()).toEqual(["card-a1", "card-b1"]);
    const restoredCard = snapshot.cards.find((c) => c.id === "card-a1")!;
    expect(restoredCard).toEqual({
      ...originalCardA1,
      columnId: "col-b",
      position: "a5",
      updatedAt: expect.any(Number),
    });
    expect(restoredCard.updatedAt).toBeGreaterThanOrEqual(originalCardA1.updatedAt);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-a2"]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-a1"]);
    expect(snapshot.attachments.map((att) => att.id)).toEqual([cascadeAttId]);
    expect((await commentsOf("board-cascade", "card-a1")).map((comment) => comment.id)).toEqual(["cmt-a1"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-a1"]);
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["rel-a1-b1"]);

    // Durable Object restart preserves the restored card, remaining archive, and dependent rows.
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName("board-cascade"));
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const restartSnapshot = await snapshotOf(await connect("board-cascade"));
    expect(restartSnapshot.columns.map((column) => column.id)).toEqual(["col-b"]);
    expect(restartSnapshot.cards.map((card) => card.id).sort()).toEqual(["card-a1", "card-b1"]);
    expect(restartSnapshot.cards.find((c) => c.id === "card-a1")!).toEqual(restoredCard);
    expect(restartSnapshot.archivedCards.map((card) => card.id)).toEqual(["card-a2"]);
    expect(restartSnapshot.checklistItems.map((item) => item.id)).toEqual(["item-a1"]);
    expect(restartSnapshot.attachments.map((att) => att.id)).toEqual([cascadeAttId]);
    expect((await commentsOf("board-cascade", "card-a1")).map((comment) => comment.id)).toEqual(["cmt-a1"]);
    expect(restartSnapshot.cardLabels.map((join) => join.id)).toEqual(["join-a1"]);
    expect(restartSnapshot.relations.map((relation) => relation.id)).toEqual(["rel-a1-b1"]);
  });

  it("sends archived cards without their description, and the restore frame brings it back to every socket (ADR 0089)", async () => {
    const board = "board-archived-description";
    const a = await connect(board);
    const b = await connect(board);
    await snapshotOf(a);
    await snapshotOf(b);

    a.send({ type: "column.create", mutationId: "ad-col", id: "col-1", title: "Todo", position: "a0" });
    a.send({ type: "card.create", mutationId: "ad-card", id: "card-1", columnId: "col-1", title: "Described", position: "a0" });
    a.send({ type: "card.update", mutationId: "ad-text", id: "card-1", description: "the real **text**" });
    await awaitBroadcast(a, "ad-text");
    await awaitBroadcast(b, "ad-text");

    a.send({ type: "card.delete", mutationId: "ad-del", id: "card-1" });
    // The live archive frame is not a snapshot: it still carries the text, so a peer restoring it has it.
    const archived = await awaitMatching(b, (message): message is Extract<ServerMessage, { type: "cards.archived" }> => message.type === "cards.archived");
    expect(archived.cards[0]).toMatchObject({ id: "card-1", description: "the real **text**" });
    await awaitMatching(a, (message) => message.type === "cards.archived");

    // A fresh socket's snapshot lists the archived card without its text; the row keeps it.
    const reconnect = await snapshotOf(await connect(board));
    expect(reconnect.archivedCards).toHaveLength(1);
    expect(reconnect.archivedCards[0]).toMatchObject({ id: "card-1", title: "Described", description: "" });
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards WHERE id = 'card-1' AND description = 'the real **text**'")).toBe(1);

    // The restore echoes verbatim, then every socket, sender included, gets the text in its own frame.
    a.send({ type: "card.restore", mutationId: "ad-restore", id: "card-1", columnId: "col-1", position: "a1" });
    for (const client of [a, b]) {
      await awaitBroadcast(client, "ad-restore");
      expect((await client.next()).message).toEqual({ type: "card.restored", id: "card-1", description: "the real **text**" });
    }

    // A restore the board refuses sends no such frame: the stale id errors and nothing else follows.
    a.send({ type: "card.restore", mutationId: "ad-again", id: "card-1", columnId: "col-1", position: "a2" });
    await awaitError(a, "ad-again");
    const after = await snapshotOf(await connect(board));
    expect(after.archivedCards).toEqual([]);
    expect(after.cards[0]).toMatchObject({ id: "card-1", description: "the real **text**" });
  });

  it("sends the restore frame for an empty description too, so a peer's stale text cannot stay", async () => {
    const board = "board-archived-empty-description";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "ae-col", id: "col-1", title: "Todo", position: "a0" });
    a.send({ type: "card.create", mutationId: "ae-card", id: "card-1", columnId: "col-1", title: "Bare", position: "a0" });
    a.send({ type: "card.delete", mutationId: "ae-del", id: "card-1" });
    await awaitMatching(a, (message) => message.type === "cards.archived");
    a.send({ type: "card.restore", mutationId: "ae-restore", id: "card-1", columnId: "col-1", position: "a1" });
    const restored = await awaitMatching(a, (message): message is Extract<ServerMessage, { type: "card.restored" }> => message.type === "card.restored");
    expect(restored).toEqual({ type: "card.restored", id: "card-1", description: "" });
  });

  it("archives one populated card, preserves it through restore, and handles missing and orphan ids", async () => {
    const board = "board-card-archive";
    const a = await connect(board, "user-a");
    const b = await connect(board, "user-b");
    await snapshotOf(a);
    await snapshotOf(b);

    const sendToBoth = async (message: ClientMessage) => {
      a.send(message);
      await awaitBroadcast(a, message.mutationId);
      await awaitBroadcast(b, message.mutationId);
    };

    await sendToBoth({
      type: "column.create",
      mutationId: "ica-col",
      id: "col-todo",
      title: "Todo",
      position: "a0",
    });
    await sendToBoth({
      type: "card.create",
      mutationId: "ica-card",
      id: "card-populated",
      columnId: "col-todo",
      title: "Populated",
      position: "a0",
    });
    await sendToBoth({
      type: "card.create",
      mutationId: "ica-other",
      id: "card-other",
      columnId: "col-todo",
      title: "Unaffected",
      position: "a1",
    });
    await sendToBoth({
      type: "card.update",
      mutationId: "ica-update",
      id: "card-populated",
      description: "Saved description",
    });
    await sendToBoth({
      type: "card.assign",
      mutationId: "ica-assign",
      id: "card-populated",
      assigneeId: "user-b",
    });
    await sendToBoth({
      type: "card.prioritize",
      mutationId: "ica-priority",
      id: "card-populated",
      priority: "high",
    });
    await sendToBoth({
      type: "card.schedule",
      mutationId: "ica-due",
      id: "card-populated",
      dueDate: "2099-12-31",
    });
    await sendToBoth({
      type: "checklist.create",
      mutationId: "ica-checklist",
      id: "item-populated",
      cardId: "card-populated",
      text: "Saved item",
      position: "a0",
    });
    const popAttId = crypto.randomUUID();
    await stageAttachment(board, popAttId);
    await sendToBoth({
      type: "attachment.create",
      mutationId: "ica-attachment",
      id: popAttId,
      cardId: "card-populated",
      fileName: "saved.txt",
      contentType: "text/plain",
      size: 12,
    });
    await sendToBoth({
      type: "label.create",
      mutationId: "ica-label",
      id: "label-populated",
      name: "Saved",
      color: "blue",
    });
    await sendToBoth({
      type: "label.assign",
      mutationId: "ica-label-join",
      id: "join-populated",
      cardId: "card-populated",
      labelId: "label-populated",
    });
    await sendToBoth({
      type: "relation.create",
      mutationId: "ica-relation",
      id: "relation-populated",
      sourceCardId: "card-populated",
      targetCardId: "card-other",
      kind: "blocks",
    });
    await sendToBoth({
      type: "comment.create",
      mutationId: "ica-comment",
      id: "comment-populated",
      cardId: "card-populated",
      authorId: "user-a",
      parentCommentId: null,
      body: "Saved comment",
      createdAt: T0,
    });

    const before = await snapshotOf(await connect(board));
    const originalCard = before.cards.find((card) => card.id === "card-populated")!;
    const originalActivityIds = before.activities
      .filter((activity) => activity.cardId === "card-populated")
      .map((activity) => activity.id);
    expect(originalActivityIds.length).toBeGreaterThan(0);

    const deleteFrameRaw = JSON.stringify({
      type: "card.delete",
      mutationId: "ica-delete",
      id: "card-populated",
    });
    a.sendRaw(deleteFrameRaw);

    for (const peer of [a, b]) {
      const echo = await peer.next();
      expect(echo.raw).toBe(deleteFrameRaw);
      const archive = await peer.next();
      expect(archive.message).toMatchObject({
        type: "cards.archived",
        mutationId: "ica-delete",
        cards: [
          {
            ...originalCard,
            archivedColumnTitle: "Todo",
            archivedAt: expect.any(Number),
          },
        ],
      });
    }

    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.columns).toEqual([{ id: "col-todo", title: "Todo", position: "a0", starting: false, completed: false }]);
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-other"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-populated"]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-populated"]);
    expect(snapshot.attachments.map((attachment) => attachment.id)).toEqual([popAttId]);
    expect((await commentsOf(board, "card-populated")).map((comment) => comment.id)).toEqual(["comment-populated"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-populated"]);
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["relation-populated"]);
    expect(
      snapshot.activities
        .filter((activity) => activity.cardId === "card-populated")
        .map((activity) => activity.id),
    ).toEqual(originalActivityIds);

    const archivedAt = snapshot.archivedCards[0]!.archivedAt;
    a.send({
      type: "card.delete",
      mutationId: "ica-delete-again",
      id: "card-populated",
    });
    expect(await awaitError(a, "ica-delete-again")).toEqual({
      type: "error",
      mutationId: "ica-delete-again",
      message: "archived cards are read-only",
    });
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards[0]!.archivedAt).toBe(archivedAt);

    const missingClient = await connect(board);
    await snapshotOf(missingClient);
    missingClient.send({
      type: "card.delete",
      mutationId: "ica-missing",
      id: "card-missing",
    });
    expect((await missingClient.next()).message).toEqual({
      type: "card.delete",
      mutationId: "ica-missing",
      id: "card-missing",
    });
    missingClient.send({
      type: "column.rename",
      mutationId: "ica-after-missing",
      id: "col-todo",
      title: "Todo",
    });
    expect((await missingClient.next()).message).toEqual({
      type: "column.rename",
      mutationId: "ica-after-missing",
      id: "col-todo",
      title: "Todo",
    });

    missingClient.send({
      type: "card.restore",
      mutationId: "ica-restore",
      id: "card-populated",
      columnId: "col-todo",
      position: "a2",
    });
    await awaitBroadcast(missingClient, "ica-restore");

    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((card) => card.id === "card-populated")).toEqual({
      ...originalCard,
      position: "a2",
      updatedAt: expect.any(Number),
    });
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-populated"]);
    expect(snapshot.attachments.map((attachment) => attachment.id)).toEqual([popAttId]);
    expect((await commentsOf(board, "card-populated")).map((comment) => comment.id)).toEqual(["comment-populated"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-populated"]);
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["relation-populated"]);

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();
    const restartSnapshot = await snapshotOf(await connect(board));
    expect(restartSnapshot.cards.find((card) => card.id === "card-populated")).toEqual(
      snapshot.cards.find((card) => card.id === "card-populated"),
    );
    expect(restartSnapshot.checklistItems.map((item) => item.id)).toEqual(["item-populated"]);
    expect(restartSnapshot.attachments.map((attachment) => attachment.id)).toEqual([popAttId]);
    expect((await commentsOf(board, "card-populated")).map((comment) => comment.id)).toEqual([
      "comment-populated",
    ]);
    expect(restartSnapshot.cardLabels.map((join) => join.id)).toEqual(["join-populated"]);
    expect(restartSnapshot.relations.map((relation) => relation.id)).toEqual([
      "relation-populated",
    ]);

    await runInDurableObject(
      env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
      (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
         VALUES ('card-orphan', 'col-deleted', 'Orphan', 'Saved orphan', 'a9', 99, ?, ?)`,
        now,
        now,
      );
      },
    );
    const orphanClient = await connect(board);
    await snapshotOf(orphanClient);
    orphanClient.send({
      type: "card.delete",
      mutationId: "ica-orphan-delete",
      id: "card-orphan",
    });
    await awaitBroadcast(orphanClient, "ica-orphan-delete");
    const orphanArchive = await orphanClient.next();
    expect(orphanArchive.message).toMatchObject({
      type: "cards.archived",
      mutationId: "ica-orphan-delete",
      cards: [{ id: "card-orphan", archivedColumnTitle: "(deleted column)" }],
    });

    orphanClient.send({
      type: "card.restore",
      mutationId: "ica-orphan-restore",
      id: "card-orphan",
      columnId: "col-todo",
      position: "a3",
    });
    await awaitBroadcast(orphanClient, "ica-orphan-restore");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((card) => card.id === "card-orphan")).toMatchObject({
      id: "card-orphan",
      columnId: "col-todo",
      description: "Saved orphan",
      position: "a3",
    });
  });

  it("permanently purges one archived card and every dependent row without touching active cards", async () => {
    const board = "board-manual-purge";
    const attachmentId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attachmentId);
    const a = await connect(board, "purge-user-a");
    const b = await connect(board, "purge-user-b");
    await snapshotOf(a);
    await snapshotOf(b);

    const sendToBoth = async (message: ClientMessage) => {
      a.send(message);
      await awaitBroadcast(a, message.mutationId);
      await awaitBroadcast(b, message.mutationId);
    };

    await sendToBoth({
      type: "column.create",
      mutationId: "mp-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await sendToBoth({
      type: "card.create",
      mutationId: "mp-card-1",
      id: "card-1",
      columnId: "col-1",
      title: "Purge me",
      position: "a0",
    });
    await sendToBoth({
      type: "card.create",
      mutationId: "mp-card-2",
      id: "card-2",
      columnId: "col-1",
      title: "Keep me",
      position: "a1",
    });
    await sendToBoth({
      type: "checklist.create",
      mutationId: "mp-checklist",
      id: "item-1",
      cardId: "card-1",
      text: "Owned item",
      position: "a0",
    });
    await sendToBoth({
      type: "attachment.create",
      mutationId: "mp-attachment",
      id: attachmentId,
      cardId: "card-1",
      fileName: "owned.txt",
      contentType: "text/plain",
      size: 3,
    });
    await sendToBoth({
      type: "comment.create",
      mutationId: "mp-comment",
      id: "comment-1",
      cardId: "card-1",
      authorId: "purge-user-a",
      parentCommentId: null,
      body: "Owned comment",
      createdAt: T0,
    });
    await sendToBoth({
      type: "label.create",
      mutationId: "mp-label",
      id: "label-1",
      name: "Keep definition",
      color: "red",
    });
    await sendToBoth({
      type: "label.assign",
      mutationId: "mp-label-join",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    await sendToBoth({
      type: "relation.create",
      mutationId: "mp-relation",
      id: "relation-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });
    // A no-history frame drains any earlier activity frames from both queues.
    await sendToBoth({
      type: "column.rename",
      mutationId: "mp-ready",
      id: "col-1",
      title: "Todo",
    });

    a.send({ type: "card.delete", mutationId: "mp-archive", id: "card-1" });
    await awaitBroadcast(a, "mp-archive");
    await awaitBroadcast(b, "mp-archive");
    expect((await a.next()).message).toMatchObject({
      type: "cards.archived",
      mutationId: "mp-archive",
      cards: [{ id: "card-1" }],
    });
    expect((await b.next()).message).toMatchObject({
      type: "cards.archived",
      mutationId: "mp-archive",
      cards: [{ id: "card-1" }],
    });

    const purgeFrameRaw = JSON.stringify({
      type: "card.purge",
      mutationId: "mp-purge",
      id: "card-1",
    });
    a.sendRaw(purgeFrameRaw);
    for (const peer of [a, b]) {
      const echo = await peer.next();
      expect(echo.raw).toBe(purgeFrameRaw);
      expect(echo.message).toEqual({
        type: "card.purge",
        mutationId: "mp-purge",
        id: "card-1",
      });
      expect((await peer.next()).message).toEqual({
        type: "archive.purged",
        cardIds: ["card-1"],
      });
    }

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.columns).toEqual([{ id: "col-1", title: "Todo", position: "a0", starting: false, completed: false }]);
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.checklistItems).toEqual([]);
    expect(snapshot.attachments).toEqual([]);
    expect(snapshot.commentCounts).toEqual({});
    expect(await commentsOf(board, "card-1")).toEqual([]);
    expect(snapshot.activities.some((activity) => activity.cardId === "card-1")).toBe(false);
    expect(snapshot.relations).toEqual([]);
    expect(snapshot.cardLabels).toEqual([]);
    expect(snapshot.labels).toEqual([{ id: "label-1", name: "Keep definition", color: "red" }]);
    await expectObjectDeleted(objectKey);

    for (const [id, suffix] of [
      ["card-2", "active"],
      ["missing-card", "missing"],
    ] as const) {
      const mutationId = `mp-purge-${suffix}`;
      a.send({ type: "card.purge", mutationId, id });
      expect(await awaitBroadcast(a, mutationId)).toEqual({ type: "card.purge", mutationId, id });
      expect(await awaitBroadcast(b, mutationId)).toEqual({ type: "card.purge", mutationId, id });

      const afterId = `mp-after-${suffix}`;
      a.send({
        type: "column.rename",
        mutationId: afterId,
        id: "col-1",
        title: "Todo",
      });
      for (const peer of [a, b]) {
        expect((await peer.next()).message).toEqual({
          type: "column.rename",
          mutationId: afterId,
          id: "col-1",
          title: "Todo",
        });
      }
    }

    const finalSnapshot = await snapshotOf(await connect(board));
    expect(finalSnapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(finalSnapshot.archivedCards).toEqual([]);
  });

  it("rejects non-restore mutations targeting archived cards with sender-only error and allows label.delete", async () => {
    const board = "board-archived-readonly";
    const a = await connect(board);
    const b = await connect(board);
    await seedIdentity(board, "user-9");
    await snapshotOf(a);
    await snapshotOf(b);

    a.send({ type: "column.create", mutationId: "ro-col1", id: "col-1", title: "Col 1", position: "a0" });
    await awaitBroadcast(a, "ro-col1");
    await awaitBroadcast(b, "ro-col1");

    a.send({ type: "column.create", mutationId: "ro-col2", id: "col-2", title: "Col 2", position: "a1" });
    await awaitBroadcast(a, "ro-col2");
    await awaitBroadcast(b, "ro-col2");

    a.send({ type: "label.create", mutationId: "ro-lbl", id: "label-1", name: "Bug", color: "red" });
    await awaitBroadcast(a, "ro-lbl");
    await awaitBroadcast(b, "ro-lbl");

    a.send({
      type: "card.create",
      mutationId: "ro-c1",
      id: "card-archived",
      columnId: "col-1",
      title: "Archived Card",
      position: "a0",
    });
    await awaitBroadcast(a, "ro-c1");
    await awaitBroadcast(b, "ro-c1");

    a.send({
      type: "card.create",
      mutationId: "ro-c2",
      id: "card-active",
      columnId: "col-2",
      title: "Active Card",
      position: "a0",
    });
    await awaitBroadcast(a, "ro-c2");
    await awaitBroadcast(b, "ro-c2");

    a.send({
      type: "checklist.create",
      mutationId: "ro-chk",
      id: "item-ro",
      cardId: "card-archived",
      text: "Item",
      position: "a0",
    });
    await awaitBroadcast(a, "ro-chk");
    await awaitBroadcast(b, "ro-chk");

    const roAttId = crypto.randomUUID();
    await stageAttachment(board, roAttId);
    a.send({
      type: "attachment.create",
      mutationId: "ro-att",
      id: roAttId,
      cardId: "card-archived",
      fileName: "file.png",
      contentType: "image/png",
      size: 4,
    });
    await awaitBroadcast(a, "ro-att");
    await awaitBroadcast(b, "ro-att");
    const archivedDescription = `Before ![keep](/boards/${board}/attachments/${roAttId}) After`;
    a.send({
      type: "card.update",
      mutationId: "ro-description",
      id: "card-archived",
      description: archivedDescription,
    });
    await awaitBroadcast(a, "ro-description");
    await awaitBroadcast(b, "ro-description");

    a.send({
      type: "comment.create",
      mutationId: "ro-cmt",
      id: "note-ro",
      cardId: "card-archived",
      authorId: "test-user",
      parentCommentId: null,
      body: "Comment",
      createdAt: T0,
    });
    await awaitBroadcast(a, "ro-cmt");
    await awaitBroadcast(b, "ro-cmt");

    a.send({
      type: "label.assign",
      mutationId: "ro-join",
      id: "join-ro",
      cardId: "card-archived",
      labelId: "label-1",
    });
    await awaitBroadcast(a, "ro-join");
    await awaitBroadcast(b, "ro-join");

    a.send({
      type: "relation.create",
      mutationId: "ro-rel",
      id: "rel-ro",
      sourceCardId: "card-archived",
      targetCardId: "card-active",
      kind: "relates",
    });
    await awaitBroadcast(a, "ro-rel");
    await awaitBroadcast(b, "ro-rel");

    // Archive col-1 and its card.
    a.send({ type: "column.delete", mutationId: "ro-archive", id: "col-1" });
    await awaitBroadcast(a, "ro-archive");
    await awaitBroadcast(b, "ro-archive");

    // Drain cards.archived frames on both sockets.
    const aArchived = await a.next();
    expect(aArchived.message.type).toBe("cards.archived");
    const bArchived = await b.next();
    expect(bArchived.message.type).toBe("cards.archived");

    const readOnlyMutations: ClientMessage[] = [
      // 1. Direct card ids
      { type: "card.update", mutationId: "ro-upd", id: "card-archived", title: "hacked" },
      { type: "card.move", mutationId: "ro-mv", id: "card-archived", columnId: "col-2", position: "a9" },
      { type: "card.delete", mutationId: "ro-del", id: "card-archived" },
      { type: "card.assign", mutationId: "ro-asgn", id: "card-archived", assigneeId: "user-9" },
      { type: "card.prioritize", mutationId: "ro-prio", id: "card-archived", priority: "highest" },
      { type: "card.retype", mutationId: "ro-type", id: "card-archived", taskType: "bug" },
      { type: "card.schedule", mutationId: "ro-sched", id: "card-archived", dueDate: "2099-12-31" },
      // 2. Direct cardId creates
      { type: "checklist.create", mutationId: "ro-chk-c", id: "item-new", cardId: "card-archived", text: "nope", position: "a1" },
      { type: "attachment.create", mutationId: "ro-att-c", id: "att-new", cardId: "card-archived", fileName: "nope.png", contentType: "image/png", size: 4 },
      { type: "comment.create", mutationId: "ro-cmt-c", id: "note-new", cardId: "card-archived", authorId: "test-user", parentCommentId: null, body: "nope", createdAt: T0 },
      { type: "label.assign", mutationId: "ro-la-c", id: "join-new", cardId: "card-archived", labelId: "label-1" },

      // 3. Stored parent update/delete/unassign ids
      { type: "checklist.update", mutationId: "ro-chk-u", id: "item-ro", text: "nope" },
      { type: "checklist.delete", mutationId: "ro-chk-d", id: "item-ro" },
      { type: "attachment.delete", mutationId: "ro-att-d", id: roAttId },
      { type: "comment.update", mutationId: "ro-cmt-u", id: "note-ro", cardId: "card-archived", body: "nope", updatedAt: T0 },
      { type: "label.unassign", mutationId: "ro-la-d", id: "join-ro" },

      // 4. Relation endpoints / create / delete
      { type: "relation.create", mutationId: "ro-rel-src", id: "rel-src", sourceCardId: "card-archived", targetCardId: "card-active", kind: "relates" },
      { type: "relation.create", mutationId: "ro-rel-tgt", id: "rel-tgt", sourceCardId: "card-active", targetCardId: "card-archived", kind: "relates" },
    ];

    for (const mutation of readOnlyMutations) {
      a.send(mutation);
      const error = await awaitError(a, mutation.mutationId);
      expect(error).toEqual({
        type: "error",
        mutationId: mutation.mutationId,
        message: "archived cards are read-only",
      });
    }

    // Peer b seeing the next accepted mutation proves none of the rejected mutations were broadcast.
    a.send({
      type: "card.update",
      mutationId: "ro-valid-peer-check",
      id: "card-active",
      title: "Active Card Updated",
    });
    const seenByB = await b.next();
    expect(seenByB.message).toMatchObject({
      type: "card.update",
      mutationId: "ro-valid-peer-check",
      id: "card-active",
      title: "Active Card Updated",
    });
    await awaitBroadcast(a, "ro-valid-peer-check");

    // Verify none of the rejected writes applied.
    const preDeleteSnapshot = await snapshotOf(await connect(board));
    // The snapshot lists an archived card without its text (ADR 0089): the stored row is what a rejected write would have changed.
    expect(preDeleteSnapshot.archivedCards[0]).toMatchObject({
      id: "card-archived",
      title: "Archived Card",
      description: "",
      priority: "medium",
      taskType: "task",
      dueDate: null,
      assigneeId: null,
    });
    expect(
      await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) =>
        state.storage.sql.exec<{ description: string }>("SELECT description FROM cards WHERE id = 'card-archived'").one().description,
      ),
    ).toBe(archivedDescription);
    expect(preDeleteSnapshot.checklistItems.map((i) => i.id)).toEqual(["item-ro"]);
    expect(preDeleteSnapshot.attachments.map((at) => at.id)).toEqual([roAttId]);
    expect((await commentsOf(board, "card-archived")).map((c) => c.id)).toEqual(["note-ro"]);
    expect(preDeleteSnapshot.commentCounts).toEqual({ "card-archived": 1 });
    expect(preDeleteSnapshot.relations.map((r) => r.id)).toEqual(["rel-ro"]);

    // label.delete remains allowed and removes the definition and join even on archived cards.
    a.send({ type: "label.delete", mutationId: "ro-lbl-del", id: "label-1" });
    await awaitBroadcast(a, "ro-lbl-del");
    await awaitBroadcast(b, "ro-lbl-del");

    const postDeleteSnapshot = await snapshotOf(await connect(board));
    expect(postDeleteSnapshot.labels).toEqual([]);
    expect(postDeleteSnapshot.cardLabels).toEqual([]);
    expect(postDeleteSnapshot.archivedCards.map((c) => c.id)).toEqual(["card-archived"]);
  });

  it("changes only columnId, position, updatedAt and the derived completion on card.move", async () => {
    const a = await connect("board-move");
    await snapshotOf(a);

    a.send({ type: "column.create", mutationId: "v1", id: "col-a", title: "A", position: "a0" });
    a.send({ type: "column.create", mutationId: "v2", id: "col-b", title: "B", position: "a1" });
    a.send({
      type: "card.create",
      mutationId: "v3",
      id: "card-1",
      columnId: "col-a",
      title: "Movable",
      position: "a0",
    });
    a.send({ type: "card.update", mutationId: "v4", id: "card-1", description: "notes" });
    await awaitBroadcast(a, "v4");

    const before = (await snapshotOf(await connect("board-move"))).cards[0] as Card;
    expect(before).toMatchObject({ columnId: "col-a", position: "a0" });

    a.send({ type: "card.move", mutationId: "v5", id: "card-1", columnId: "col-b", position: "a5" });
    await awaitBroadcast(a, "v5");

    const after = (await snapshotOf(await connect("board-move"))).cards[0] as Card;
    // The second column took the completed role, so the derived flag follows the move.
    expect(after).toEqual({
      ...before,
      columnId: "col-b",
      position: "a5",
      subtaskDone: true,
      updatedAt: after.updatedAt,
    });
    expect(after.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
  });

  it("silently ignores a mutation that matches no row", async () => {
    const a = await connect("board-noop");
    await snapshotOf(a);

    a.send({ type: "card.move", mutationId: "n1", id: "ghost", columnId: "nowhere", position: "a0" });
    const broadcast = await awaitBroadcast(a, "n1");
    expect(broadcast.type).toBe("card.move");

    const snapshot = await snapshotOf(await connect("board-noop"));
    expect(snapshot.cards).toEqual([]);
  });

  it("refuses a valid mutation padded far past its JSON, which would be relayed verbatim to every peer", async () => {
    const a = await connect("board-padded");
    const b = await connect("board-padded");
    await snapshotOf(a);
    await snapshotOf(b);

    const padded = " ".repeat(4096) + JSON.stringify({ type: "column.create", mutationId: "pad", id: "col-pad", title: "Padded", position: "a0" });
    a.sendRaw(padded);
    expect(await awaitError(a, null)).toEqual({ type: "error", mutationId: null, message: "frame too large" });

    // FIFO on the DO: B seeing the compact mutation first proves the padded one was never broadcast.
    const compact = JSON.stringify({ type: "column.create", mutationId: "ok", id: "col-1", title: "Live", position: "a0" });
    a.sendRaw(compact);
    const seenByB = await b.next();
    expect(seenByB.raw).toBe(compact);

    const snapshot = await snapshotOf(await connect("board-padded"));
    expect(snapshot.columns.map((column) => column.id)).toEqual(["col-1"]);
  });

  it("answers unparseable JSON with a null-mutationId error and writes nothing", async () => {
    const a = await connect("board-badjson");
    const b = await connect("board-badjson");
    await snapshotOf(a);
    await snapshotOf(b);

    a.sendRaw("not json at all");

    const error = await awaitError(a, null);
    expect(error).toEqual({
      type: "error",
      mutationId: null,
      message: expect.any(String),
    });

    // Ordering on the DO is FIFO, so a later valid mutation arriving at B first
    // proves the rejected frame was never broadcast — no sleeping required.
    a.send({ type: "column.create", mutationId: "ok", id: "col-1", title: "Live", position: "a0" });
    const seenByB = await b.next();
    expect(seenByB.message.type).toBe("column.create");

    const snapshot = await snapshotOf(await connect("board-badjson"));
    expect(snapshot.columns).toEqual([{ id: "col-1", title: "Live", position: "a0", starting: false, completed: false }]);
  });

  it("answers a schema-invalid mutation with its mutationId and writes nothing", async () => {
    const a = await connect("board-badschema");
    const b = await connect("board-badschema");
    await snapshotOf(a);
    await snapshotOf(b);

    // Well-formed JSON carrying a mutationId, but `position` is missing.
    a.send({ type: "column.create", mutationId: "bad-1", id: "col-x", title: "Nope" });

    const error = await awaitError(a, "bad-1");
    expect(error).toEqual({
      type: "error",
      mutationId: "bad-1",
      message: expect.any(String),
    });

    a.send({ type: "column.create", mutationId: "ok", id: "col-1", title: "Live", position: "a0" });
    const seenByB = await b.next();
    expect(seenByB.message.type).toBe("column.create");
    expect(seenByB.message).toMatchObject({ mutationId: "ok" });

    const snapshot = await snapshotOf(await connect("board-badschema"));
    expect(snapshot.columns).toEqual([{ id: "col-1", title: "Live", position: "a0", starting: false, completed: false }]);
  });

  it("rejects an unknown message type", async () => {
    const a = await connect("board-unknowntype");
    await snapshotOf(a);

    a.send({ type: "column.explode", mutationId: "u1", id: "col-1" });
    const error = await awaitError(a, "u1");
    expect(error).toMatchObject({ type: "error", mutationId: "u1" });
  });

  it("rejects an unknown key rather than relaying it in the broadcast", async () => {
    const a = await connect("board-strictkeys");
    const b = await connect("board-strictkeys");
    await snapshotOf(a);
    await snapshotOf(b);

    // Every accepted frame is rebroadcast verbatim, so an unknown key would reach
    // the other clients unvalidated. Strict schemas refuse it instead.
    a.send({
      type: "column.create",
      mutationId: "k1",
      id: "col-1",
      title: "Sneaky",
      position: "a0",
      extra: "junk",
    });
    const error = await awaitError(a, "k1");
    expect(error).toMatchObject({ type: "error", mutationId: "k1" });

    a.send({ type: "column.create", mutationId: "ok", id: "col-1", title: "Live", position: "a0" });
    const seenByB = await b.next();
    expect(seenByB.message).toMatchObject({ type: "column.create", mutationId: "ok" });
  });

  it("rejects a title past the protocol's length bound", async () => {
    const a = await connect("board-toolong");
    await snapshotOf(a);

    a.send({
      type: "column.create",
      mutationId: "t1",
      id: "col-1",
      title: "x".repeat(201),
      position: "a0",
    });
    const error = await awaitError(a, "t1");
    expect(error).toMatchObject({ type: "error", mutationId: "t1" });

    const snapshot = await snapshotOf(await connect("board-toolong"));
    expect(snapshot.columns).toEqual([]);
  });

  it("accepts a description at the maximum byte bound and rejects beyond it", async () => {
    const a = await connect("board-description-bound");
    const b = await connect("board-description-bound");
    await snapshotOf(a);
    await snapshotOf(b);
    a.send({
      type: "column.create",
      mutationId: "c1",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(a, "c1");
    await awaitBroadcast(b, "c1");
    a.send({
      type: "card.create",
      mutationId: "cd1",
      id: "card-1",
      columnId: "col-1",
      title: "Card",
      position: "a0",
    });
    await awaitBroadcast(a, "cd1");
    await awaitBroadcast(b, "cd1");
    const exactMaxDescription = "😀".repeat(25_000);
    expect(descriptionByteLength(exactMaxDescription)).toBe(DESCRIPTION_MAX_BYTES);
    a.send({
      type: "card.update",
      mutationId: "u-exact",
      id: "card-1",
      description: exactMaxDescription,
    });
    const aEcho = await awaitBroadcast(a, "u-exact");
    expect(aEcho).toMatchObject({
      type: "card.update",
      mutationId: "u-exact",
      id: "card-1",
      description: exactMaxDescription,
    });
    const bEcho = await awaitBroadcast(b, "u-exact");
    expect(bEcho).toMatchObject({
      type: "card.update",
      mutationId: "u-exact",
      id: "card-1",
      description: exactMaxDescription,
    });

    const persistedSnapshot = await snapshotOf(await connect("board-description-bound"));
    expect(persistedSnapshot.cards.find((card) => card.id === "card-1")?.description).toBe(
      exactMaxDescription,
    );

    a.send({
      type: "card.update",
      mutationId: "u-overflow",
      id: "card-1",
      description: `${exactMaxDescription}a`,
    });
    const error = await awaitError(a, "u-overflow");
    expect(error).toEqual({
      type: "error",
      mutationId: "u-overflow",
      message: "description: Description must be 100,000 bytes or fewer.",
    });

    // FIFO ordering on the DO: a subsequent valid mutation arriving at b first
    // proves the rejected over-limit error was never sent to peer b.
    a.send({
      type: "card.update",
      mutationId: "u-peer-check",
      id: "card-1",
      title: "Card updated",
    });
    let seenByB: Frame | null = null;
    while (true) {
      const frame = await b.next();
      expect(frame.message).not.toMatchObject({
        type: "error",
        mutationId: "u-overflow",
      });
      if (
        typeof frame.message === "object" &&
        frame.message !== null &&
        "mutationId" in frame.message &&
        frame.message.mutationId === "u-peer-check"
      ) {
        seenByB = frame;
        break;
      }
    }
    expect(seenByB.message).toMatchObject({
      type: "card.update",
      mutationId: "u-peer-check",
      id: "card-1",
      title: "Card updated",
    });
    await awaitBroadcast(a, "u-peer-check");
    const unchangedSnapshot = await snapshotOf(await connect("board-description-bound"));
    expect(unchangedSnapshot.cards.find((card) => card.id === "card-1")?.description).toBe(
      exactMaxDescription,
    );
  });

  it("answers a failed write with an error to the sender only", async () => {
    const a = await connect("board-duplicate");
    const b = await connect("board-duplicate");
    await snapshotOf(a);
    await snapshotOf(b);

    a.send({ type: "column.create", mutationId: "w1", id: "col-1", title: "First", position: "a0" });
    await awaitBroadcast(a, "w1");
    await awaitBroadcast(b, "w1");

    // Same primary key: the INSERT throws, so nothing may be broadcast.
    a.send({
      type: "column.create",
      mutationId: "w2",
      id: "col-1",
      title: "Second",
      position: "a1",
    });
    const error = await awaitError(a, "w2");
    expect(error).toMatchObject({ type: "error", mutationId: "w2" });

    const snapshot = await snapshotOf(await connect("board-duplicate"));
    expect(snapshot.columns).toEqual([{ id: "col-1", title: "First", position: "a0", starting: false, completed: false }]);

    // FIFO again: B seeing the next mutation first proves the failed one never came.
    a.send({ type: "column.rename", mutationId: "w3", id: "col-1", title: "Renamed" });
    const seenByB = await b.next();
    expect(seenByB.message).toMatchObject({ type: "column.rename", mutationId: "w3" });
  });

  it("broadcasts applied mutations verbatim to every socket, sender included", async () => {
    const a = await connect("board-broadcast");
    const b = await connect("board-broadcast");
    const c = await connect("board-broadcast");
    await snapshotOf(a);
    await snapshotOf(b);
    await snapshotOf(c);

    // Deliberately odd key order and whitespace: the DO must forward the frame
    // untouched rather than re-serialising it.
    const raw = '{  "mutationId":"w1", "position":"a0","type":"column.create","title":"T","id":"c1" }';
    a.sendRaw(raw);

    for (const client of [a, b, c]) {
      const frame = await client.next();
      expect(frame.raw).toBe(raw);
    }
  });

  it("closes a socket whose send fails with 1011 and still delivers the frame to the others", async () => {
    const board = "board-broadcast-failed-send";
    const a = await connect(board);
    const brokenOnMutation = await connect(board, "broken-mutation");
    const brokenOnBroadcast = await connect(board, "broken-broadcast");
    for (const client of [a, brokenOnMutation, brokenOnBroadcast]) await snapshotOf(client);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // The DO's own handle of that user's socket throws on send, as a dying connection's does.
    const breakSocketOf = (userId: string) =>
      runInDurableObject(stub, (_instance, state) => {
        for (const ws of state.getWebSockets()) {
          if ((ws.deserializeAttachment() as { userId?: string }).userId === userId) {
            ws.send = () => {
              throw new Error("send failed");
            };
          }
        }
      });

    // A mutation's fan-out.
    await breakSocketOf("broken-mutation");
    a.send({ type: "column.create", mutationId: "failed-send", id: "c1", title: "T", position: "a0" });
    await awaitBroadcast(a, "failed-send");
    expect((await brokenOnMutation.closed).code).toBe(1011);

    // A board-wide frame.
    await breakSocketOf("broken-broadcast");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { broadcast(message: ServerMessage): void }).broadcast({ type: "github.invalidated", scope: "card", cardId: "card-x", revision: null });
    });
    expect((await framesThrough(a, (message) => message.type === "github.invalidated")).at(-1)).toEqual({ type: "github.invalidated", scope: "card", cardId: "card-x", revision: null });
    expect((await brokenOnBroadcast.closed).code).toBe(1011);
  });

  it("keeps boards isolated from each other", async () => {
    const one = await connect("board-iso-one");
    await snapshotOf(one);
    one.send({ type: "column.create", mutationId: "i1", id: "col-1", title: "One", position: "a0" });
    await awaitBroadcast(one, "i1");

    const other = await snapshotOf(await connect("board-iso-two"));
    expect(other.columns).toEqual([]);
  });
});
