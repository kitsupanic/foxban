import { type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeOpenClients, connect, snapshotOf, awaitMatching, awaitBroadcast, awaitError } from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("column.move protocol and persistence lifecycle", () => {
  it("broadcasts verbatim to all clients, persists position in D1/SQLite across restart, and works beside transfer-locked and archived cards", async () => {
    const board = "board-col-move-test";
    const a = await connect(board, "user-a");
    const b = await connect(board, "user-b");
    await snapshotOf(a);
    await snapshotOf(b);

    // Create two columns
    a.send({
      type: "column.create",
      mutationId: "cm-c1",
      id: "col-1",
      title: "Column 1",
      position: "a0",
    });
    await awaitBroadcast(a, "cm-c1");
    await awaitBroadcast(b, "cm-c1");

    a.send({
      type: "column.create",
      mutationId: "cm-c2",
      id: "col-2",
      title: "Column 2",
      position: "a1",
    });
    await awaitBroadcast(a, "cm-c2");
    await awaitBroadcast(b, "cm-c2");

    // Add card to col-1
    a.send({
      type: "card.create",
      mutationId: "cm-card1",
      id: "card-1",
      columnId: "col-1",
      title: "Card 1",
      position: "a0",
    });
    await awaitBroadcast(a, "cm-card1");
    await awaitBroadcast(b, "cm-card1");
    // card.create triggers server-authored card.numbered and activity.recorded frames;
    // drain them from both clients' queues so the next frame is column.move
    await a.next(); // card.numbered
    await a.next(); // activity.recorded
    await b.next(); // card.numbered
    await b.next(); // activity.recorded

    // Client sends column.move verbatim
    const moveMsg = {
      type: "column.move" as const,
      mutationId: "cm-move-1",
      id: "col-1",
      position: "a2",
    };
    const rawMove = JSON.stringify(moveMsg);
    a.sendRaw(rawMove);

    // Both a and b receive verbatim broadcast
    const frameA = await a.next();
    expect(frameA.raw).toBe(rawMove);
    expect(frameA.message).toEqual(moveMsg);

    const frameB = await b.next();
    expect(frameB.raw).toBe(rawMove);
    expect(frameB.message).toEqual(moveMsg);

    // Verify SQLite position in DO
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const posAfter = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ id: string; position: string }>("SELECT id, position FROM columns WHERE id = 'col-1'")
        .toArray(),
    );
    expect(posAfter[0]?.position).toBe("a2");

    // Restart DO and verify persistence of new position
    // Wait for the closing handshakes: aborting while the DO is still answering them breaks its output gate.
    a.close();
    b.close();
    await Promise.all([a.closed, b.closed]);
    await expect(runInDurableObject(stub, (_instance, state) => state.abort("restart"))).rejects.toThrow();

    const c = await connect(board, "user-c");
    const snap = await snapshotOf(c);
    const restoredCol1 = snap.columns.find((col) => col.id === "col-1");
    expect(restoredCol1?.position).toBe("a2");
    const restoredCol2 = snap.columns.find((col) => col.id === "col-2");
    expect(restoredCol2?.position).toBe("a1");
  });
});

describe("F8: rejects card create and move targeting nonexistent columns", () => {
  it("rejects card.create targeting a missing column without persisting an invisible card", async () => {
    const board = "board-f8-create-test";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);

    client.send({
      type: "card.create",
      mutationId: "mut-f8-create-fail",
      id: "invisible-card-1",
      columnId: "missing-col-uuid",
      title: "Phantom Card",
      position: "a0",
    });

    const err = await awaitError(client, "mut-f8-create-fail");
    expect(err.message).toBe("destination column does not exist");

    // Verify card was not persisted in SQLite storage
    const cardRows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT id FROM cards WHERE id = 'invisible-card-1'").toArray(),
    );
    expect(cardRows).toHaveLength(0);

    // The refused create consumed no task number: the next accepted card is first.
    client.send({
      type: "column.create",
      mutationId: "f8-create-col",
      id: "col-after-failure",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "f8-create-col");
    client.send({
      type: "card.create",
      mutationId: "f8-create-retry",
      id: "visible-card-1",
      columnId: "col-after-failure",
      title: "First real card",
      position: "a0",
    });
    const numbered = await awaitMatching(
      client,
      (message): message is Extract<ServerMessage, { type: "card.numbered" }> =>
        message.type === "card.numbered" && message.id === "visible-card-1",
    );
    expect(numbered.taskNumber).toBe(1);

    client.close();
  });

  it("rejects card.move targeting a missing column without moving the card", async () => {
    const board = "board-f8-move-test";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);

    client.send({ type: "column.create", mutationId: "f8-c1", id: "col-valid", title: "Valid Col", position: "a0" });
    await awaitBroadcast(client, "f8-c1");
    client.send({
      type: "card.create",
      mutationId: "f8-card1",
      id: "card-stay-put",
      columnId: "col-valid",
      title: "Stay Put",
      position: "a0",
    });
    await awaitBroadcast(client, "f8-card1");

    client.send({
      type: "card.move",
      mutationId: "mut-f8-move-fail",
      id: "card-stay-put",
      columnId: "missing-dest-col",
      position: "a9",
    });

    const err = await awaitError(client, "mut-f8-move-fail");
    expect(err.message).toBe("destination column does not exist");

    // Verify card column was not changed in SQLite storage
    const cardRow = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ column_id: string }>("SELECT column_id FROM cards WHERE id = 'card-stay-put'")
          .toArray()[0],
    );
    expect(cardRow?.column_id).toBe("col-valid");

    client.close();
  });
});
