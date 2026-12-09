import { CARD_ARCHIVE_RETENTION_MS, type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BOARD_ROW_LIMITS, ROW_LIMIT_REFUSALS } from "../src/mutation-gate";
import {
  closeOpenClients,
  connect,
  stageAttachment,
  expectObjectDeleted,
  countDurableRows,
  snapshotOf,
  awaitMatching,
  awaitBroadcast,
  seedCard,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("lifecycle alarm and gate passes", () => {
  const alarmOf = (board: string) =>
    runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) =>
      state.storage.getAlarm(),
    );
  const isArchived = (message: ServerMessage): message is Extract<ServerMessage, { type: "cards.archived" }> =>
    message.type === "cards.archived";
  const isPurged = (message: ServerMessage): message is Extract<ServerMessage, { type: "archive.purged" }> =>
    message.type === "archive.purged";

  it.each(["card.delete", "column.delete"] as const)(
    "%s wakes the board at the retention deadline, not now, and that alarm purges the card",
    async (type) => {
      const board = `a19-archive-alarm-${type.replace(".", "-")}`;
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
      const a = await connect(board);
      await snapshotOf(a);
      await seedCard(a, "aa");
      expect(await alarmOf(board)).toBeNull();

      a.send({ type, mutationId: "aa-archive", id: type === "card.delete" ? "card-1" : "col-1" });
      await awaitBroadcast(a, "aa-archive");
      const { cards } = await awaitMatching(a, isArchived);
      const deadline = cards[0]!.archivedAt + CARD_ARCHIVE_RETENTION_MS;
      // Scheduled before the write, so at most a moment before the deadline; an alarm that early only re-arms.
      const alarm = await alarmOf(board);
      expect(deadline - alarm!).toBeGreaterThanOrEqual(0);
      expect(deadline - alarm!).toBeLessThan(60_000);

      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE cards SET archived_at = ? WHERE id = 'card-1'",
          Date.now() - CARD_ARCHIVE_RETENTION_MS - 1000,
        );
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await awaitMatching(a, isPurged)).cardIds).toEqual(["card-1"]);
      expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM cards")).toBe(0);
      expect(await alarmOf(board)).toBeNull();
    },
  );

  it("an archive never pushes an earlier alarm later", async () => {
    const board = "a19-archive-alarm-earlier";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ae");
    const soon = Date.now() + 5 * 60_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(soon));

    a.send({ type: "card.delete", mutationId: "ae-archive", id: "card-1" });
    await awaitBroadcast(a, "ae-archive");
    expect(await alarmOf(board)).toBe(soon);
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
  });

  it("attachment.delete still drains its object right away", async () => {
    const board = "a19-attachment-drain";
    const attachmentId = crypto.randomUUID();
    const key = await stageAttachment(board, attachmentId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ad");
    a.send({
      type: "attachment.create",
      mutationId: "ad-create",
      id: attachmentId,
      cardId: "card-1",
      fileName: "drain.png",
      contentType: "image/png",
      size: 3,
    });
    await awaitBroadcast(a, "ad-create");
    a.send({ type: "attachment.delete", mutationId: "ad-delete", id: attachmentId });
    await awaitBroadcast(a, "ad-delete");
    await expectObjectDeleted(key);
  });

  it("refuses a create past a row bound with the same error frame, from the transaction's gate pass", async () => {
    const board = "a19-row-bound-socket";
    const a = await connect(board);
    await snapshotOf(a);
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      state.storage.sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO columns(id, title, position) SELECT 'col-' || i, 'C', 'a0' FROM n",
        BOARD_ROW_LIMITS.columns,
      );
    });

    a.send({ type: "column.create", mutationId: "rb-over", id: "col-over", title: "Over", position: "a1" });
    // Nothing broadcast first, and the socket stays open for the next mutation.
    expect((await a.next()).message).toEqual({
      type: "error",
      mutationId: "rb-over",
      message: ROW_LIMIT_REFUSALS.columns,
    });
    const rename = { type: "column.rename", mutationId: "rb-next", id: "col-1", title: "Still here" };
    a.send(rename);
    expect((await a.next()).message).toEqual(rename);
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM columns")).toBe(BOARD_ROW_LIMITS.columns);
  });
});
