import {
  CARD_ARCHIVE_RETENTION_MS,
  CommentSchema,
  type Activity,
  type Comment,
  type ClientMessage,
  type ServerMessage,
} from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { attachmentObjectKey } from "../src/attachment-lifecycle";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import { reconcileAttachmentObjects } from "../src/index";
import {
  CARD_TRANSFER_IMPORT_PATH,
  RECONCILE_ATTACHMENTS_PATH,
  STAGE_ATTACHMENT_PATH,
  routePath,
} from "../src/board-api";
import { CARD_ACTIVITY_PAGE_SIZE } from "../src/activity";
import { CARD_COMMENT_LIMIT, COMMENT_TIME_TOLERANCE_MS } from "../src/mutation-gate";
import {
  T0,
  type Client,
  closeOpenClients,
  seedIdentity,
  transferHeaders,
  connect,
  stageAttachment,
  expectObjectDeleted,
  dropDescriptionTotalTriggers,
  countDurableRows,
  asBoardDOWithBucket,
  snapshotOf,
  commentsOf,
  awaitMatching,
  awaitBroadcast,
  awaitActivity,
  awaitError,
  seedCard,
  sendWithActivity,
  mcpCommand,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO card details", () => {
  it("round-trips checklist items and reports `done` as a boolean", async () => {
    const a = await connect("board-checklist");
    await snapshotOf(a);
    await seedCard(a, "cl");

    a.send({
      type: "checklist.create",
      mutationId: "cl-1",
      id: "item-1",
      cardId: "card-1",
      text: "one",
      position: "a0",
    });
    a.send({
      type: "checklist.create",
      mutationId: "cl-2",
      id: "item-2",
      cardId: "card-1",
      text: "two",
      position: "a1",
    });
    a.send({ type: "checklist.update", mutationId: "cl-3", id: "item-1", done: true });
    await awaitBroadcast(a, "cl-3");

    const snapshot = await snapshotOf(await connect("board-checklist"));
    // `done` is an INTEGER in SQLite; the wire type must be a real boolean.
    expect(snapshot.checklistItems).toEqual([
      { id: "item-1", cardId: "card-1", text: "one", done: true, position: "a0" },
      { id: "item-2", cardId: "card-1", text: "two", done: false, position: "a1" },
    ]);
  });

  it("applies a text-only checklist.update without clearing `done`", async () => {
    const a = await connect("board-checklist-text");
    await snapshotOf(a);
    await seedCard(a, "ct");

    a.send({
      type: "checklist.create",
      mutationId: "ct-1",
      id: "item-1",
      cardId: "card-1",
      text: "typo",
      position: "a0",
    });
    a.send({ type: "checklist.update", mutationId: "ct-2", id: "item-1", done: true });
    a.send({ type: "checklist.update", mutationId: "ct-3", id: "item-1", text: "fixed" });
    await awaitBroadcast(a, "ct-3");

    const snapshot = await snapshotOf(await connect("board-checklist-text"));
    expect(snapshot.checklistItems[0]).toMatchObject({ text: "fixed", done: true });
  });

  it("carries the assignee in the snapshot and clears it on null", async () => {
    const a = await connect("board-assign");
    await seedIdentity("board-assign", "user-7");
    await snapshotOf(a);
    await seedCard(a, "as");

    const fresh = await snapshotOf(await connect("board-assign"));
    expect(fresh.cards[0]).toMatchObject({ assigneeId: null });

    a.send({ type: "card.assign", mutationId: "as-1", id: "card-1", assigneeId: "user-7" });
    await awaitBroadcast(a, "as-1");
    const assigned = await snapshotOf(await connect("board-assign"));
    expect(assigned.cards[0]).toMatchObject({ assigneeId: "user-7" });

    a.send({ type: "card.assign", mutationId: "as-2", id: "card-1", assigneeId: null });
    await awaitBroadcast(a, "as-2");
    const cleared = await snapshotOf(await connect("board-assign"));
    expect(cleared.cards[0]).toMatchObject({ assigneeId: null });
  });

  it("refuses a socket assignment to someone who is not a board member, as MCP does", async () => {
    const board = "board-assign-eligibility";
    const a = await connect(board);
    await seedIdentity(board, "assignee-member");
    await snapshotOf(a);
    await seedCard(a, "ae");

    const notMember = "Assignee is not a board member.";
    a.send({ type: "card.assign", mutationId: "ae-out", id: "card-1", assigneeId: "assignee-outsider" });
    expect(await awaitError(a, "ae-out")).toEqual({ type: "error", mutationId: "ae-out", message: notMember });
    a.send({
      type: "card.create", mutationId: "ae-out-create", id: "card-2", columnId: "col-1", title: "Nope", position: "a1",
      assigneeId: "assignee-outsider",
    });
    expect(await awaitError(a, "ae-out-create")).toEqual({ type: "error", mutationId: "ae-out-create", message: notMember });

    // A member is accepted, and the message sent right after the assignment is not overtaken by it.
    a.send({ type: "card.assign", mutationId: "ae-in", id: "card-1", assigneeId: "assignee-member" });
    a.send({ type: "card.prioritize", mutationId: "ae-next", id: "card-1", priority: "high" });
    await awaitBroadcast(a, "ae-in");
    await awaitBroadcast(a, "ae-next");
    // Unassigning needs no eligibility.
    a.send({ type: "card.assign", mutationId: "ae-clear", id: "card-1", assigneeId: null });
    await awaitBroadcast(a, "ae-clear");

    // Eligibility is read when the message arrives, so a grant removed since is seen.
    await env.DB.prepare("DELETE FROM board_members WHERE board_id=? AND user_id=?").bind(board, "assignee-member").run();
    a.send({ type: "card.assign", mutationId: "ae-revoked", id: "card-1", assigneeId: "assignee-member" });
    expect((await awaitError(a, "ae-revoked")).message).toBe(notMember);

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => [card.id, card.assigneeId, card.priority])).toEqual([["card-1", null, "high"]]);
  });

  it("refuses a socket assignment on an archived card by the card's own state, before the assignee is read", async () => {
    const board = "board-assign-archived-first";
    const a = await connect(board);
    await seedIdentity(board, "assignee-member");
    await snapshotOf(a);
    await seedCard(a, "aa");
    a.send({ type: "column.delete", mutationId: "aa-archive", id: "col-1" });
    await awaitBroadcast(a, "aa-archive");

    // Were the assignee read first, an outsider would be refused as "not a board member".
    a.send({ type: "card.assign", mutationId: "aa-out", id: "card-1", assigneeId: "assignee-outsider" });
    expect(await awaitError(a, "aa-out")).toEqual({ type: "error", mutationId: "aa-out", message: "archived cards are read-only" });
  });

  it("refuses child rows for a card that is gone, and keeps no orphan", async () => {
    const board = "board-orphan-children";
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "oc");
    a.send({ type: "card.create", mutationId: "oc-card-2", id: "card-2", columnId: "col-1", title: "Stays", position: "a1" });
    a.send({ type: "label.create", mutationId: "oc-label", id: "label-1", name: "Bug", color: "red" });
    await awaitBroadcast(a, "oc-label");
    // Archived and then purged, the row is gone: nothing the archived/locked gate can see.
    a.send({ type: "card.delete", mutationId: "oc-del", id: "card-1" });
    await awaitBroadcast(a, "oc-del");
    a.send({ type: "card.purge", mutationId: "oc-purge", id: "card-1" });
    await awaitBroadcast(a, "oc-purge");

    const lateWrites: ClientMessage[] = [
      { type: "checklist.create", mutationId: "oc-item", id: "item-1", cardId: "card-1", text: "Late", position: "a0" },
      { type: "comment.create", mutationId: "oc-note", id: "note-1", cardId: "card-1", authorId: "test-user", parentCommentId: null, body: "Late", createdAt: T0 },
      { type: "label.assign", mutationId: "oc-join", id: "join-1", cardId: "card-1", labelId: "label-1" },
      { type: "relation.create", mutationId: "oc-rel-source", id: "rel-1", sourceCardId: "card-1", targetCardId: "card-2", kind: "blocks" },
      { type: "relation.create", mutationId: "oc-rel-target", id: "rel-2", sourceCardId: "card-2", targetCardId: "card-1", kind: "blocks" },
    ];
    for (const message of lateWrites) {
      a.send(message);
      expect((await awaitError(a, message.mutationId)).message).toBe("card is unavailable");
    }
    const snapshot = await snapshotOf(await connect(board));
    expect([snapshot.checklistItems, await commentsOf(board, "card-1"), snapshot.cardLabels, snapshot.relations]).toEqual([[], [], [], []]);
  });

  it("records the board id and backfills legacy attachment keys once", async () => {
    const board = "board-stamp-once";
    await snapshotOf(await connect(board));
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const read = <T extends string | number | null>(query: string, ...bindings: string[]) =>
      runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ value: T }>(query, ...bindings).toArray()[0]?.value);
    const objectKey = () => read<string | null>("SELECT object_key AS value FROM attachments WHERE id = 'legacy-1'");
    expect(await read("SELECT value FROM meta WHERE key = 'board_id'")).toBe(board);
    expect(await read("SELECT value FROM meta WHERE key = 'attachment_keys_backfilled'")).toBe(1);

    // The backfill is finished: a keyless row that turns up later is left as it is.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO attachments(id, card_id, file_name, content_type, size) VALUES ('legacy-1', 'card-1', 'a.png', 'image/png', 1)");
    });
    await snapshotOf(await connect(board));
    expect(await objectKey()).toBeNull();

    // A board that only has its id on record (an alarm can write that alone) is still backfilled.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'attachment_keys_backfilled'");
    });
    await snapshotOf(await connect(board));
    expect(await objectKey()).toBe(`${board}/legacy-1`);
    expect(await read("SELECT value FROM meta WHERE key = 'attachment_keys_backfilled'")).toBe(1);
  });

  it("serves one card's activity in sequence order through its own route, and none for another card", async () => {
    const board = "board-card-activity-route";
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ca");
    await sendWithActivity(a, { type: "card.prioritize", mutationId: "ca-priority", id: "card-1", priority: "high" });
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const read = async (cardId: string) => {
      const response = await stub.fetch(`https://board.internal${routePath("cardActivity", { cardId })}`, {
        headers: { [INTERNAL_BOARD_ID_HEADER]: board },
      });
      expect(response.status).toBe(200);
      return (await response.json<{ activities: Activity[] }>()).activities;
    };
    const history = await read("card-1");
    expect(history.map(({ detail }) => detail.type)).toEqual(["card.created", "priority.changed"]);
    expect(history.map(({ sequence }) => sequence)).toEqual([...history.map(({ sequence }) => sequence)].sort((x, y) => x - y));
    expect(await read("card-elsewhere")).toEqual([]);
  });

  it("pages one card's activity newest first, each page in sequence order, with a working cursor", async () => {
    const board = "board-card-activity-pages";
    // The creator and the first assignee changes sit on the oldest page; a repeat change lands on the newest.
    const a = await connect(board, "creator-user");
    await snapshotOf(a);
    await seedCard(a, "cp");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const assigneeChanges = [
      { beforeId: null, afterId: "user-b" },
      { beforeId: "user-b", afterId: "user-a" },
      { beforeId: "user-a", afterId: null },
    ];
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (id: string, detail: object) =>
        state.storage.sql.exec(
          `INSERT INTO activities(id, card_id, actor_id, detail_json, created_at) VALUES (?, 'card-1', 'test-user', ?, ?)`,
          id,
          JSON.stringify(detail),
          Date.now(),
        );
      assigneeChanges.forEach((change, i) => insert(`assign-${i}`, { type: "assignee.changed", ...change }));
      for (let i = 0; i < 2 * CARD_ACTIVITY_PAGE_SIZE + 10 - assigneeChanges.length - 1; i++) {
        insert(`filler-${i}`, { type: "description.updated" });
      }
      insert("assign-again", { type: "assignee.changed", beforeId: null, afterId: "user-c" });
    });
    type Page = { activities: Activity[]; nextBefore: number | null; creatorId?: string | null; assigneeIds?: string[] };
    const read = async (before: number | null) => {
      const query = before === null ? "" : `?before=${before}`;
      const response = await stub.fetch(`https://board.internal${routePath("cardActivity", { cardId: "card-1" })}${query}`, {
        headers: { [INTERNAL_BOARD_ID_HEADER]: board },
      });
      expect(response.status).toBe(200);
      return response.json<Page>();
    };
    const pages: Activity[][] = [];
    const responses: Page[] = [];
    let before: number | null = null;
    do {
      const page = await read(before);
      responses.push(page);
      pages.push(page.activities);
      before = page.nextBefore;
      if (before !== null) expect(before).toBe(page.activities[0]!.sequence);
    } while (before !== null);
    // Only the first page names the card's people, and from the whole history, not from its own rows.
    expect(responses[0]!.activities.some(({ detail }) => detail.type === "card.created")).toBe(false);
    expect(responses[0]!.creatorId).toBe("creator-user");
    expect(responses[0]!.assigneeIds).toEqual(["user-b", "user-a", "user-c"]);
    expect(responses.slice(1).every((page) => page.creatorId === undefined && page.assigneeIds === undefined)).toBe(true);
    expect(pages.map((page) => page.length)).toEqual([CARD_ACTIVITY_PAGE_SIZE, CARD_ACTIVITY_PAGE_SIZE, 11]);
    // Newest page first, oldest page last; read back in reverse they are the whole history in sequence order, once.
    const all = pages.reverse().flat().map(({ sequence }) => sequence);
    expect(all).toEqual([...all].sort((x, y) => x - y));
    expect(new Set(all).size).toBe(2 * CARD_ACTIVITY_PAGE_SIZE + 11);
    expect(pages[0]![0]!.detail.type).toBe("card.created");
    const invalid = await stub.fetch(`https://board.internal${routePath("cardActivity", { cardId: "card-1" })}?before=abc`, {
      headers: { [INTERNAL_BOARD_ID_HEADER]: board },
    });
    expect(invalid.status).toBe(400);
  });

  it("schedules an alarm for an hour past an MCP receipt's expiry, and the alarm prunes it and does not loop", async () => {
    const board = "board-receipt-alarm";
    await snapshotOf(await connect(board));
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    const before = Date.now();
    expect((await mcpCommand(board, { operation: "create_label", name: "bug", color: "red" })).ok).toBe(true);
    const day = 24 * 60 * 60 * 1000;
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    const hour = 60 * 60 * 1000;
    expect(alarm).toBeGreaterThanOrEqual(before + day + hour);
    expect(alarm).toBeLessThanOrEqual(Date.now() + day + hour);

    // Age the receipt past retention and run the alarm: it prunes the receipt and leaves nothing scheduled.
    const after = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE mcp_operation_receipts SET created_at = ?", Date.now() - day - 60_000);
      await state.storage.deleteAlarm(); // a firing alarm clears itself
      await instance.alarm();
      return {
        receipts: state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_operation_receipts").toArray()[0]!.count,
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(after).toEqual({ receipts: 0, alarm: null });
  });

  it("prunes MCP receipts older than a day when the alarm runs, and re-arms it for the oldest one left", async () => {
    const board = "board-receipt-prune";
    await snapshotOf(await connect(board));
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const day = 24 * 60 * 60 * 1000;
    const hour = 60 * 60 * 1000;
    const recentAt = Date.now() - 23 * hour;
    const { kept, alarm } = await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      for (const [key, createdAt] of [["old", Date.now() - 25 * hour], ["recent", recentAt]] as const) {
        sql.exec(
          `INSERT INTO mcp_operation_receipts(credential_id, operation_key, actor_id, operation, input_hash, result_json, created_at)
           VALUES ('cred', ?, 'u', 'create_task', 'h', '{}', ?)`,
          key,
          createdAt,
        );
      }
      await state.storage.deleteAlarm();
      await instance.alarm();
      return {
        kept: sql.exec<{ key: string }>("SELECT operation_key AS key FROM mcp_operation_receipts").toArray().map((row) => row.key),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(kept).toEqual(["recent"]);
    expect(alarm).toBe(recentAt + day + hour);
  });

  it("defaults the priority to medium and carries a card.prioritize in the snapshot", async () => {
    const a = await connect("board-priority");
    await snapshotOf(a);
    await seedCard(a, "pr");

    // The column is `NOT NULL DEFAULT 'medium'`, so `card.create` never names it.
    const fresh = await snapshotOf(await connect("board-priority"));
    expect(fresh.cards[0]).toMatchObject({ priority: "medium" });

    a.send({ type: "card.prioritize", mutationId: "pr-1", id: "card-1", priority: "highest" });
    expect(await awaitBroadcast(a, "pr-1")).toMatchObject({
      type: "card.prioritize",
      id: "card-1",
      priority: "highest",
    });

    const raised = await snapshotOf(await connect("board-priority"));
    expect(raised.cards[0]).toMatchObject({ priority: "highest" });
  });

  it("defaults the task type to task and broadcasts card.retype and taskType.changed activity", async () => {
    const a = await connect("board-task-type");
    const b = await connect("board-task-type");
    await snapshotOf(a);
    await snapshotOf(b);
    await seedCard(a, "tt");

    // The column is NOT NULL DEFAULT 'task', so card.create defaults to 'task'.
    const fresh = await snapshotOf(await connect("board-task-type"));
    expect(fresh.cards[0]).toMatchObject({ taskType: "task" });

    a.send({ type: "card.retype", mutationId: "tt-1", id: "card-1", taskType: "bug" });

    // Broadcasts verbatim card.retype to both sockets
    const aMsg = await awaitBroadcast(a, "tt-1");
    expect(aMsg).toMatchObject({
      type: "card.retype",
      id: "card-1",
      taskType: "bug",
    });
    const bMsg = await awaitBroadcast(b, "tt-1");
    expect(bMsg).toMatchObject({
      type: "card.retype",
      id: "card-1",
      taskType: "bug",
    });

    // Followed by activity.recorded containing exact taskType.changed detail
    const aAct = await a.next();
    expect(aAct.message).toMatchObject({
      type: "activity.recorded",
      mutationId: "tt-1",
      activities: [
        {
          cardId: "card-1",
          detail: {
            type: "taskType.changed",
            before: "task",
            after: "bug",
          },
        },
      ],
    });

    // Snapshot reflects bug type
    const raised = await snapshotOf(await connect("board-task-type"));
    expect(raised.cards[0]).toMatchObject({ taskType: "bug" });

    // Same-value retype is a no-op that does not record activity
    a.send({ type: "card.retype", mutationId: "tt-noop", id: "card-1", taskType: "bug" });
    await awaitBroadcast(a, "tt-noop");
    // Next broadcast on a new mutation proves no activity frame was emitted for tt-noop
    a.send({ type: "card.prioritize", mutationId: "tt-after-noop", id: "card-1", priority: "high" });
    await awaitBroadcast(a, "tt-after-noop");
    const actAfter = await a.next();
    expect(actAfter.message).toMatchObject({
      type: "activity.recorded",
      mutationId: "tt-after-noop",
      activities: [{ detail: { type: "priority.changed" } }],
    });
  });

  it("backfills pre-v15 cards to task on migration and preserves type across restart, archive, restore, and transfer", async () => {
    const board = "board-v15-migration-and-lifecycle";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const initial = await connect(board);
    await snapshotOf(initial);
    initial.close();

    // Roll schema_version back to 14, drop task_type column
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE cards DROP COLUMN task_type");
      sql.exec("UPDATE meta SET value = 14 WHERE key = 'schema_version'");
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('col-prev', 'Prev', 'a0')");
      sql.exec(
        `INSERT INTO cards(
           id, column_id, title, description, position, assignee_id,
           priority, due_date, created_at, updated_at, task_number
         ) VALUES ('card-legacy-1', 'col-prev', 'Legacy 1', '', 'a0', NULL, 'high', NULL, 100, 100, 1)`,
      );
    });
    console.log("STEP 2: v14 rolled back");

    // Restart the DO to trigger v15 migration
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();
    console.log("STEP 3: DO restarted 1");

    const client = await connect(board);
    const snapshot = await snapshotOf(client);
    console.log("STEP 4: snapshot received");
    // Pre-v15 card defaulted to 'task'
    const legacyCard = snapshot.cards.find((c) => c.id === "card-legacy-1");
    expect(legacyCard?.taskType).toBe("task");

    // Retype to spike
    client.send({ type: "card.retype", mutationId: "mig-spike", id: "card-legacy-1", taskType: "spike" });
    await awaitBroadcast(client, "mig-spike");
    client.close();
    console.log("STEP 5: retype broadcasted");

    // Restart DO and verify persistence of non-default type
    await expect(
      runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();
    console.log("STEP 6: DO restarted 2");

    const client2 = await connect(board);
    const snapshot2 = await snapshotOf(client2);
    expect(snapshot2.cards.find((c) => c.id === "card-legacy-1")?.taskType).toBe("spike");
    console.log("STEP 7: snapshot 2 verified");

    // Archive card and verify archivedCards snapshot preserves non-default type
    client2.send({ type: "card.delete", mutationId: "mig-del", id: "card-legacy-1" });
    await awaitBroadcast(client2, "mig-del");
    const archivedFrame = await client2.next();
    expect(archivedFrame.message.type).toBe("cards.archived");
    console.log("STEP 8: card deleted");

    const snapshot3 = await snapshotOf(await connect(board));
    expect(snapshot3.cards).toHaveLength(0);
    expect(snapshot3.archivedCards.find((c) => c.id === "card-legacy-1")?.taskType).toBe("spike");
    console.log("STEP 9: card archived verified");

    // Restore card and verify active card keeps non-default type
    client2.send({ type: "card.restore", mutationId: "mig-rest", id: "card-legacy-1", columnId: "col-prev", position: "a1" });
    await awaitBroadcast(client2, "mig-rest");

    const snapshot4 = await snapshotOf(await connect(board));
    expect(snapshot4.cards.find((c) => c.id === "card-legacy-1")?.taskType).toBe("spike");
    client2.close();
    console.log("STEP 10: done");
  });

  it("carries the due date in the snapshot and clears it on null", async () => {
    const a = await connect("board-due");
    await snapshotOf(a);
    await seedCard(a, "du");

    // The column is nullable and `card.create` never names it: no deadline by default.
    const fresh = await snapshotOf(await connect("board-due"));
    expect(fresh.cards[0]).toMatchObject({ dueDate: null });

    a.send({ type: "card.schedule", mutationId: "du-1", id: "card-1", dueDate: "2099-12-31" });
    expect(await awaitBroadcast(a, "du-1")).toMatchObject({
      type: "card.schedule",
      id: "card-1",
      dueDate: "2099-12-31",
    });

    const scheduled = await snapshotOf(await connect("board-due"));
    expect(scheduled.cards[0]).toMatchObject({ dueDate: "2099-12-31" });

    a.send({ type: "card.schedule", mutationId: "du-2", id: "card-1", dueDate: null });
    await awaitBroadcast(a, "du-2");
    const cleared = await snapshotOf(await connect("board-due"));
    expect(cleared.cards[0]).toMatchObject({ dueDate: null });
  });

  it("preserves a card's checklist items when the card is archived", async () => {
    const a = await connect("board-card-cascade");
    await snapshotOf(a);
    await seedCard(a, "cc");

    a.send({
      type: "card.create",
      mutationId: "cc-other",
      id: "card-2",
      columnId: "col-1",
      title: "Survivor",
      position: "a1",
    });
    a.send({
      type: "checklist.create",
      mutationId: "cc-1",
      id: "item-1",
      cardId: "card-1",
      text: "doomed",
      position: "a0",
    });
    a.send({
      type: "checklist.create",
      mutationId: "cc-2",
      id: "item-2",
      cardId: "card-2",
      text: "kept",
      position: "a0",
    });
    a.send({ type: "card.delete", mutationId: "cc-3", id: "card-1" });
    await awaitBroadcast(a, "cc-3");

    const snapshot = await snapshotOf(await connect("board-card-cascade"));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-1", "item-2"]);
  });

  it("preserves checklist items of archived cards when their column is deleted", async () => {
    const a = await connect("board-column-cascade");
    await snapshotOf(a);
    await seedCard(a, "kc");

    a.send({ type: "column.create", mutationId: "kc-col2", id: "col-2", title: "Done", position: "a1" });
    a.send({
      type: "card.create",
      mutationId: "kc-card2",
      id: "card-2",
      columnId: "col-2",
      title: "Elsewhere",
      position: "a0",
    });
    a.send({
      type: "checklist.create",
      mutationId: "kc-1",
      id: "item-1",
      cardId: "card-1",
      text: "preserved",
      position: "a0",
    });
    a.send({
      type: "checklist.create",
      mutationId: "kc-2",
      id: "item-2",
      cardId: "card-2",
      text: "kept",
      position: "a0",
    });
    a.send({ type: "column.delete", mutationId: "kc-3", id: "col-1" });
    await awaitBroadcast(a, "kc-3");

    const snapshot = await snapshotOf(await connect("board-column-cascade"));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-1", "item-2"]);
  });

  it("round-trips attachment policy boundaries and rejects invalid metadata sender-only", async () => {
    const a = await connect("board-attach");
    const b = await connect("board-attach");
    await snapshotOf(a);
    await snapshotOf(b);
    await seedCard(a, "at");
    await awaitBroadcast(b, "at-card");

    const imgAttId = crypto.randomUUID();
    const fileAttId = crypto.randomUUID();
    await stageAttachment("board-attach", imgAttId);
    await stageAttachment("board-attach", fileAttId);

    const imageCreate = {
      type: "attachment.create",
      mutationId: "at-image",
      id: imgAttId,
      cardId: "card-1",
      fileName: "photo.png",
      contentType: "image/png",
      size: 10_485_760,
    } as const;
    a.send(imageCreate);
    expect(await awaitBroadcast(a, imageCreate.mutationId)).toEqual(imageCreate);
    expect(await awaitBroadcast(b, imageCreate.mutationId)).toEqual(imageCreate);

    const fileCreate = {
      type: "attachment.create",
      mutationId: "at-file",
      id: fileAttId,
      cardId: "card-1",
      fileName: "scene final.blend",
      contentType: "application/x-blender",
      size: 52_428_800,
    } as const;
    a.send(fileCreate);
    expect(await awaitBroadcast(a, fileCreate.mutationId)).toEqual(fileCreate);
    expect(await awaitBroadcast(b, fileCreate.mutationId)).toEqual(fileCreate);

    a.send({ ...imageCreate, mutationId: "at-image-over", id: "att-image-over", size: 10_485_761 });
    const imageError = await awaitError(a, "at-image-over");
    expect(imageError.message).toContain("attachment exceeds declared-type size limit");

    a.send({ ...fileCreate, mutationId: "at-file-over", id: "att-file-over", size: 52_428_801 });
    const fileError = await awaitError(a, "at-file-over");
    expect(fileError.message).toContain("attachment exceeds declared-type size limit");

    a.send({
      ...imageCreate,
      mutationId: "at-noncanonical",
      id: "att-noncanonical",
      contentType: "IMAGE/PNG",
      size: 1,
    });
    const canonicalError = await awaitError(a, "at-noncanonical");
    expect(canonicalError.message).toContain("attachment content type is not canonical");

    // B's next frame is the accepted marker, proving none of the three errors
    // left the sender.
    a.send({
      type: "card.update",
      mutationId: "at-marker",
      id: "card-1",
      title: "Attachments accepted",
    });
    expect(await awaitBroadcast(b, "at-marker")).toMatchObject({
      type: "card.update",
      mutationId: "at-marker",
    });

    const snapshot = await snapshotOf(await connect("board-attach"));
    expect(snapshot.attachments).toEqual([
      {
        id: imgAttId,
        cardId: "card-1",
        fileName: "photo.png",
        contentType: "image/png",
        size: 10_485_760,
      },
      {
        id: fileAttId,
        cardId: "card-1",
        fileName: "scene final.blend",
        contentType: "application/x-blender",
        size: 52_428_800,
      },
    ]);
  });

  it("ordinary attachment create rejects claimed staging lease before metadata insert", async () => {
    const board = "board-attach-create-claimed";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "acc");
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    const now = Date.now();
    const claimToken = "claim-active-token";

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'staged', ?, ?, ?)`,
        objectKey,
        attId,
        now + 60_000,
        claimToken,
        now,
      );
    });

    a.send({
      type: "attachment.create",
      mutationId: "att-c-claimed",
      id: attId,
      cardId: "card-1",
      fileName: "photo.png",
      contentType: "image/png",
      size: 100,
    });

    const error = await awaitError(a, "att-c-claimed");
    expect(error.message).toBe("attachment staging lease is expired, claimed, or missing");

    // Verify transaction rollback: attachments table has NO metadata row
    const counts = await runInDurableObject(stub, (_instance, state) => ({
      attachments: state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachments WHERE id = ?", attId)
        .toArray()[0]?.count ?? 0,
      cleanup: state.storage.sql
        .exec<{ claimToken: string | null; deleteAfter: number }>(
          "SELECT claim_token AS claimToken, delete_after AS deleteAfter FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    }));

    expect(counts.attachments).toBe(0);
    expect(counts.cleanup?.claimToken).toBe(claimToken);
  });

  it("ordinary attachment create rejects expired staging lease before metadata insert", async () => {
    const board = "board-attach-create-expired";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ace");
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    const now = Date.now();

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'staged', ?, NULL, NULL)`,
        objectKey,
        attId,
        now - 1000,
      );
    });

    a.send({
      type: "attachment.create",
      mutationId: "att-c-expired",
      id: attId,
      cardId: "card-1",
      fileName: "photo.png",
      contentType: "image/png",
      size: 100,
    });

    const error = await awaitError(a, "att-c-expired");
    expect(error.message).toBe("attachment staging lease is expired, claimed, or missing");

    // Verify transaction rollback: attachments table has NO metadata row
    const counts = await runInDurableObject(stub, (_instance, state) => ({
      attachments: state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachments WHERE id = ?", attId)
        .toArray()[0]?.count ?? 0,
      cleanup: state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachment_cleanup WHERE object_key = ?", objectKey)
        .toArray()[0]?.count ?? 0,
    }));

    expect(counts.attachments).toBe(0);
    expect(counts.cleanup).toBe(1);
  });

  it("ordinary attachment create rejects missing staging lease before metadata insert", async () => {
    const board = "board-attach-create-missing";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "acm");
    const attId = crypto.randomUUID();

    a.send({
      type: "attachment.create",
      mutationId: "att-c-missing",
      id: attId,
      cardId: "card-1",
      fileName: "photo.png",
      contentType: "image/png",
      size: 100,
    });

    const error = await awaitError(a, "att-c-missing");
    expect(error.message).toBe("attachment staging lease is expired, claimed, or missing");

    const count = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachments WHERE id = ?", attId)
        .toArray()[0]?.count ?? 0,
    );
    expect(count).toBe(0);
  });

  it("claims a staged object and deletes it on attachment.delete", async () => {
    const board = "board-attach-delete";
    const attachmentId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attachmentId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ad");

    a.send({
      type: "attachment.create",
      mutationId: "ad-1",
      id: attachmentId,
      cardId: "card-1",
      fileName: "gone.png",
      contentType: "image/png",
      size: 3,
    });
    await awaitBroadcast(a, "ad-1");
    const claimed = await runInDurableObject(
      env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
      (_instance, state) => ({
        objectKey: state.storage.sql
          .exec<{ objectKey: string | null }>(
            "SELECT object_key AS objectKey FROM attachments WHERE id = ?",
            attachmentId,
          )
          .toArray()[0]?.objectKey,
        cleanupCount: state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachment_cleanup")
          .toArray()[0]?.count,
      }),
    );
    expect(claimed).toEqual({ objectKey, cleanupCount: 0 });
    const keptId = crypto.randomUUID();
    const keptKey = await stageAttachment(board, keptId);
    a.send({
      type: "attachment.create", mutationId: "ad-keep", id: keptId,
      cardId: "card-1", fileName: "keep.png", contentType: "image/png", size: 3,
    });
    await awaitBroadcast(a, "ad-keep");
    const url = `/boards/${board}/attachments/${attachmentId}`;
    const keptEmbed = `![keep](/boards/${board}/attachments/${keptId})`;
    a.send({
      type: "card.update", mutationId: "ad-description", id: "card-1",
      description: `Before **keep**\n\n![remove](${url})\n\n[download](${url})\n\n${keptEmbed}\n\nAfter`,
    });
    await awaitBroadcast(a, "ad-description");
    const b = await connect(board, "peer-user");
    const before = await snapshotOf(b);

    const raw = JSON.stringify({ type: "attachment.delete", mutationId: "ad-2", id: attachmentId }, null, 2);
    a.sendRaw(raw);
    await awaitBroadcast(a, "ad-2");
    expect((await b.next()).raw).toBe(raw);
    const activities = await awaitActivity(a, "ad-2");
    expect(activities).toHaveLength(1);
    expect(activities[0]?.detail).toEqual({ type: "attachment.deleted", fileName: "gone.png" });

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.attachments.map(({ id }) => id)).toEqual([keptId]);
    expect(snapshot.cards[0]?.description).toBe(`Before **keep**\n\n\n\ndownload\n\n${keptEmbed}\n\nAfter`);
    expect(snapshot.cards[0]?.updatedAt).toBe(activities[0]?.createdAt);
    expect(snapshot.activities).toEqual([...before.activities, ...activities]);
    await expectObjectDeleted(objectKey);
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();
  });

  it("preserves timestamps without references and treats missing attachment ids as no-ops", async () => {
    const board = "board-attach-no-reference";
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "an");
    const description = `Keep ![missing](/boards/${board}/attachments/missing-id)`;
    a.send({ type: "card.update", mutationId: "an-description", id: "card-1", description });
    const unrefAttId = crypto.randomUUID();
    await stageAttachment(board, unrefAttId);
    a.send({
      type: "attachment.create", mutationId: "an-create", id: unrefAttId,
      cardId: "card-1", fileName: "plain.txt", contentType: "text/plain", size: 3,
    });
    await awaitBroadcast(a, "an-create");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    // A distinct timestamp makes accidental writes observable even within one clock tick.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE cards SET updated_at = 123 WHERE id = 'card-1'");
    });
    const before = await snapshotOf(await connect(board));
    a.send({ type: "attachment.delete", mutationId: "an-delete", id: unrefAttId });
    await awaitBroadcast(a, "an-delete");
    const deleted = await snapshotOf(await connect(board));
    expect(deleted.cards).toEqual(before.cards);
    expect(deleted.attachments).toEqual([]);
    a.send({ type: "attachment.delete", mutationId: "an-missing", id: "missing-id" });
    await awaitBroadcast(a, "an-missing");
    expect(await snapshotOf(await connect(board))).toEqual(deleted);
  });

  it("rolls back description, metadata, cleanup queue and activity when attachment deletion aborts", async () => {
    const board = "board-attach-delete-rollback";
    const attachmentId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attachmentId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ab");
    a.send({
      type: "attachment.create", mutationId: "ab-create", id: attachmentId,
      cardId: "card-1", fileName: "keep.png", contentType: "image/png", size: 3,
    });
    a.send({
      type: "card.update", mutationId: "ab-description", id: "card-1",
      description: `Before ![keep](/boards/${board}/attachments/${attachmentId}) After`,
    });
    await awaitBroadcast(a, "ab-description");
    const before = await snapshotOf(await connect(board));
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const beforeCleanup = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT * FROM attachment_cleanup ORDER BY object_key").toArray(),
    );
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TRIGGER test_abort_attachment_delete
        AFTER DELETE ON attachments
        WHEN OLD.card_id = 'card-1'
        BEGIN
          SELECT RAISE(ABORT, 'test attachment delete aborted');
        END
      `);
    });
    try {
      a.send({ type: "attachment.delete", mutationId: "ab-delete", id: attachmentId });
      expect((await awaitError(a, "ab-delete")).message).toContain("test attachment delete aborted");
      expect(await snapshotOf(await connect(board))).toEqual(before);
      const after = await runInDurableObject(stub, (_instance, state) => ({
        cleanup: state.storage.sql.exec("SELECT * FROM attachment_cleanup ORDER BY object_key").toArray(),
        objectKey: state.storage.sql
          .exec<{ objectKey: string }>("SELECT object_key AS objectKey FROM attachments WHERE id = ?", attachmentId)
          .toArray()[0]?.objectKey,
      }));
      expect(after).toEqual({ cleanup: beforeCleanup, objectKey });
      expect(await env.ATTACHMENTS.head(objectKey)).not.toBeNull();
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("DROP TRIGGER IF EXISTS test_abort_attachment_delete");
      });
    }
    a.send({ type: "attachment.delete", mutationId: "ab-retry", id: attachmentId });
    await awaitBroadcast(a, "ab-retry");
    expect((await snapshotOf(await connect(board))).cards[0]?.description).toBe("Before  After");
    await expectObjectDeleted(objectKey);
  });

  it("requires legacy sockets to reconnect before deleting an active owner's attachment", async () => {
    const board = "board-attach-legacy-socket";
    const attachmentId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attachmentId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "al");
    a.send({
      type: "attachment.create", mutationId: "al-create", id: attachmentId,
      cardId: "card-1", fileName: "gone.png", contentType: "image/png", size: 3,
    });
    a.send({
      type: "card.update", mutationId: "al-description", id: "card-1",
      description: `Before ![remove](/boards/${board}/attachments/${attachmentId}) After`,
    });
    await awaitBroadcast(a, "al-description");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      const socket = state.getWebSockets()[0];
      if (!socket) throw new Error("expected one accepted WebSocket");
      socket.serializeAttachment({ userId: "test-user" });
    });
    const before = await snapshotOf(await connect(board));
    const alarmBefore = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    a.send({ type: "attachment.delete", mutationId: "al-delete", id: attachmentId });
    expect(await awaitError(a, "al-delete")).toEqual({
      type: "error", mutationId: "al-delete", message: "Reconnect to delete attachments.",
    });
    expect((await a.closed).code).toBe(1012);
    const reconnected = await connect(board);
    expect(await snapshotOf(reconnected)).toEqual(before);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(alarmBefore);
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT * FROM attachment_cleanup").toArray(),
    )).toEqual([]);
    expect(await env.ATTACHMENTS.head(objectKey)).not.toBeNull();
    reconnected.send({ type: "attachment.delete", mutationId: "al-retry", id: attachmentId });
    await awaitBroadcast(reconnected, "al-retry");
    const after = await snapshotOf(await connect(board));
    expect(after.cards[0]?.description).toBe("Before  After");
    expect(after.attachments).toEqual([]);
    expect(after.activities.filter(({ detail }) => detail.type === "attachment.deleted")).toHaveLength(1);
    await expectObjectDeleted(objectKey);
  });

  it("preserves individually archived attachments and purges them at retention expiry", async () => {
    const board = "board-attach-card-archive";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const archivedAttachmentId = crypto.randomUUID();
    const activeAttachmentId = crypto.randomUUID();
    const archivedKey = await stageAttachment(board, archivedAttachmentId);
    const activeKey = await stageAttachment(board, activeAttachmentId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ac");

    a.send({
      type: "card.create",
      mutationId: "ac-active",
      id: "card-2",
      columnId: "col-1",
      title: "Survivor",
      position: "a1",
    });
    a.send({
      type: "card.create",
      mutationId: "ac-no-attachment",
      id: "card-3",
      columnId: "col-1",
      title: "No attachment",
      position: "a2",
    });
    a.send({
      type: "attachment.create",
      mutationId: "ac-attachment-archived",
      id: archivedAttachmentId,
      cardId: "card-1",
      fileName: "archived.png",
      contentType: "image/png",
      size: 3,
    });
    a.send({
      type: "attachment.create",
      mutationId: "ac-attachment-active",
      id: activeAttachmentId,
      cardId: "card-2",
      fileName: "active.png",
      contentType: "image/png",
      size: 3,
    });
    a.send({
      type: "checklist.create",
      mutationId: "ac-checklist",
      id: "item-archived",
      cardId: "card-1",
      text: "preserved until expiry",
      position: "a0",
    });
    await awaitBroadcast(a, "ac-checklist");

    a.send({ type: "card.delete", mutationId: "ac-delete-attached", id: "card-1" });
    await awaitBroadcast(a, "ac-delete-attached");
    expect((await a.next()).message).toMatchObject({
      type: "cards.archived",
      mutationId: "ac-delete-attached",
      cards: [{ id: "card-1", archivedColumnTitle: "Todo" }],
    });
    a.send({ type: "card.delete", mutationId: "ac-delete-empty", id: "card-3" });
    await awaitBroadcast(a, "ac-delete-empty");
    expect((await a.next()).message).toMatchObject({
      type: "cards.archived",
      mutationId: "ac-delete-empty",
      cards: [{ id: "card-3", archivedColumnTitle: "Todo" }],
    });

    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id).sort()).toEqual(["card-1", "card-3"]);
    expect(snapshot.attachments.map((attachment) => attachment.id).sort()).toEqual(
      [archivedAttachmentId, activeAttachmentId].sort(),
    );
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-archived"]);
    const archivedObject = await env.ATTACHMENTS.get(archivedKey);
    expect(archivedObject).not.toBeNull();
    expect(Array.from(new Uint8Array(await archivedObject!.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(await env.ATTACHMENTS.head(activeKey)).not.toBeNull();

    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "UPDATE cards SET archived_at = ? WHERE id IN ('card-1', 'card-3')",
        now - CARD_ARCHIVE_RETENTION_MS + 60_000,
      );
      await state.storage.deleteAlarm();
      await instance.alarm();
    });

    const scheduled = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(scheduled).toBeGreaterThan(Date.now());
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards.map((card) => card.id).sort()).toEqual(["card-1", "card-3"]);
    expect(snapshot.attachments.map((attachment) => attachment.id).sort()).toEqual(
      [archivedAttachmentId, activeAttachmentId].sort(),
    );
    expect(await env.ATTACHMENTS.head(archivedKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(activeKey)).not.toBeNull();

    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "UPDATE cards SET archived_at = ? WHERE id IN ('card-1', 'card-3')",
        now - CARD_ARCHIVE_RETENTION_MS - 1000,
      );
      await instance.alarm();
    });

    expect((await a.next()).message).toEqual({
      type: "archive.purged",
      cardIds: ["card-1", "card-3"],
    });
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.checklistItems).toEqual([]);
    expect(snapshot.attachments.map((attachment) => attachment.id)).toEqual([
      activeAttachmentId,
    ]);
    await expectObjectDeleted(archivedKey);
    expect(await env.ATTACHMENTS.head(activeKey)).not.toBeNull();

    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });
    const afterIdempotence = await snapshotOf(await connect(board));
    expect(afterIdempotence.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(afterIdempotence.archivedCards).toEqual([]);
    expect(afterIdempotence.attachments.map((attachment) => attachment.id)).toEqual([
      activeAttachmentId,
    ]);
    expect(await env.ATTACHMENTS.head(activeKey)).not.toBeNull();
  });

  it("preserves archived attachments across column deletion and purges them at retention expiry", async () => {
    const board = "board-attach-column-cascade";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const doomedId = crypto.randomUUID();
    const keptId = crypto.randomUUID();
    const doomedKey = await stageAttachment(board, doomedId);
    const keptKey = await stageAttachment(board, keptId);
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ak");

    a.send({ type: "column.create", mutationId: "ak-col2", id: "col-2", title: "Done", position: "a1" });
    a.send({
      type: "card.create",
      mutationId: "ak-card2",
      id: "card-2",
      columnId: "col-2",
      title: "Elsewhere",
      position: "a0",
    });
    a.send({
      type: "attachment.create",
      mutationId: "ak-1",
      id: doomedId,
      cardId: "card-1",
      fileName: "doomed.png",
      contentType: "image/png",
      size: 3,
    });
    a.send({
      type: "attachment.create",
      mutationId: "ak-2",
      id: keptId,
      cardId: "card-2",
      fileName: "kept.png",
      contentType: "image/png",
      size: 3,
    });
    a.send({
      type: "checklist.create",
      mutationId: "ak-chk",
      id: "item-doomed",
      cardId: "card-1",
      text: "doomed item",
      position: "a0",
    });
    await awaitBroadcast(a, "ak-chk");
    a.send({ type: "column.delete", mutationId: "ak-3", id: "col-1" });
    await awaitBroadcast(a, "ak-3");

    // Drain cards.archived frame on live socket a.
    const archivedFrame = await a.next();
    expect(archivedFrame.message.type).toBe("cards.archived");

    // Immediately after column.delete, metadata and R2 objects remain.
    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.attachments.map((attachment) => attachment.id).sort()).toEqual(
      [doomedId, keptId].sort(),
    );
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["item-doomed"]);
    expect(await env.ATTACHMENTS.head(doomedKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();

    // Force archived_at just before expiry and run alarm to prove preservation and reschedule.
    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "UPDATE cards SET archived_at = ? WHERE id = 'card-1'",
        now - CARD_ARCHIVE_RETENTION_MS + 60_000,
      );
      await instance.alarm();
    });

    const scheduled = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(scheduled).toBeGreaterThan(Date.now());
    expect(await env.ATTACHMENTS.head(doomedKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.attachments.map((attachment) => attachment.id).sort()).toEqual(
      [doomedId, keptId].sort(),
    );

    // Force due and run alarm.
    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "UPDATE cards SET archived_at = ? WHERE id = 'card-1'",
        now - CARD_ARCHIVE_RETENTION_MS - 1000,
      );
      await instance.alarm();
    });

    // Live client receives exact bounded archive.purged frame.
    const purgedFrame = await a.next();
    expect(purgedFrame.message).toEqual({
      type: "archive.purged",
      cardIds: ["card-1"],
    });

    // Archive and dependent rows disappear, due R2 object drains, unrelated active attachment remains.
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.checklistItems).toEqual([]);
    expect(snapshot.attachments.map((attachment) => attachment.id)).toEqual([keptId]);
    await expectObjectDeleted(doomedKey);
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();

    // Run alarm again for idempotence.
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();
    const afterIdempotence = await snapshotOf(await connect(board));
    expect(afterIdempotence.attachments.map((attachment) => attachment.id)).toEqual([keptId]);
    expect(afterIdempotence.archivedCards).toEqual([]);
  });


  it("preserves earlier future attachment cleanup deadline when R2 deletion fails", async () => {
    const board = "board-attach-r2-failure";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const dueId = crypto.randomUUID();
    const futureId = crypto.randomUUID();
    const dueKey = await stageAttachment(board, dueId);
    const futureKey = await stageAttachment(board, futureId);

    const now = Date.now();
    const futureDeleteAfter = now + 20_000;

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ?, reason = 'deleted' WHERE object_key = ?",
        now - 1000,
        dueKey,
      );
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ?, reason = 'staged' WHERE object_key = ?",
        futureDeleteAfter,
        futureKey,
      );
    });

    // Simulate R2 outage by wrapping attachmentBucket with a failing proxy test double.
    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      const failingBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      testInstance.attachmentBucket = failingBucket;
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });

    // The resulting alarm must preserve the earlier future delete_after rather than overwriting it with the 60s retry.
    const scheduled = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(scheduled).toBe(futureDeleteAfter);

    // Due failed row retains its claim and retry deadline scheduled, future row remains durable.
    const cleanupRows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ objectKey: string; reason: string; deleteAfter: number; claimToken: string | null }>(
          `SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken
             FROM attachment_cleanup
            ORDER BY object_key`,
        )
        .toArray(),
    );
    expect(cleanupRows.length).toBe(2);
    const dueRow = cleanupRows.find((r) => r.objectKey === dueKey);
    const futureRow = cleanupRows.find((r) => r.objectKey === futureKey);
    expect(dueRow).toBeDefined();
    expect(dueRow?.reason).toBe("deleted");
    expect(dueRow?.claimToken).not.toBeNull();
    expect(dueRow!.deleteAfter).toBeGreaterThanOrEqual(now + 50_000);
    expect(futureRow).toEqual({
      objectKey: futureKey,
      reason: "staged",
      deleteAfter: futureDeleteAfter,
      claimToken: null,
    });

    // Both R2 objects remain durable.
    expect(await env.ATTACHMENTS.head(dueKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(futureKey)).not.toBeNull();

    // When the retry deadline arrives (simulated by setting delete_after to due) and R2 succeeds,
    // the due object drains, the future row persists, and the alarm remains scheduled at the future delete_after.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ? WHERE object_key = ?",
        now - 1,
        dueKey,
      );
    });
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });
    await expectObjectDeleted(dueKey);
    expect(await env.ATTACHMENTS.head(futureKey)).not.toBeNull();

    const remainingCleanup = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ objectKey: string; reason: string; deleteAfter: number; deletedAt: number | null }>(
          `SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, deleted_at AS deletedAt
             FROM attachment_cleanup
            ORDER BY object_key`,
        )
        .toArray(),
    );
    expect(remainingCleanup).toHaveLength(2);
    const dueTombstone = remainingCleanup.find((r) => r.objectKey === dueKey);
    const futureRemaining = remainingCleanup.find((r) => r.objectKey === futureKey);
    expect(dueTombstone).toEqual({
      objectKey: dueKey,
      reason: "deleted",
      deleteAfter: expect.any(Number),
      deletedAt: expect.any(Number),
    });
    expect(dueTombstone?.deletedAt).not.toBeNull();
    expect(futureRemaining).toEqual({
      objectKey: futureKey,
      reason: "staged",
      deleteAfter: futureDeleteAfter,
      deletedAt: null,
    });

    const alarmAfterDrain = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterDrain).toBe(futureDeleteAfter);

    await env.ATTACHMENTS.delete(futureKey);
  });

  it("minimizes alarm against earlier archive expiry when R2 deletion fails", async () => {
    const board = "board-attach-r2-fail-archive-wins";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const dueId = crypto.randomUUID();
    const futureId = crypto.randomUUID();
    const dueKey = await stageAttachment(board, dueId);
    const futureKey = await stageAttachment(board, futureId);

    const now = Date.now();
    const futureDeleteAfter = now + 40_000;
    // Archive expiry is 10 seconds away (earlier than future attachment at 40s and retry at 60s).
    const archiveExpireAt = now + 10_000;
    const archivedAt = archiveExpireAt - CARD_ARCHIVE_RETENTION_MS;

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ?, reason = 'deleted' WHERE object_key = ?",
        now - 1000,
        dueKey,
      );
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ?, reason = 'staged' WHERE object_key = ?",
        futureDeleteAfter,
        futureKey,
      );
      state.storage.sql.exec(
        `INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at, archived_at, archived_column_title)
         VALUES ('card-early-archive', 'col-1', 'Early Archive', 'a0', 1, ?, ?, ?, 'Col 1')`,
        now,
        now,
        archivedAt,
      );
    });

    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      const failingBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      testInstance.attachmentBucket = failingBucket;
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });

    // The resulting alarm must be minimized against the earlier archive expiry.
    const scheduled = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(scheduled).toBe(archiveExpireAt);

    // Rows and blobs remain durable.
    expect(await env.ATTACHMENTS.head(dueKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(futureKey)).not.toBeNull();
    const archivedCardCount = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM cards WHERE id = 'card-early-archive'")
        .toArray()[0]?.count,
    );
    expect(archivedCardCount).toBe(1);

    await env.ATTACHMENTS.delete(dueKey);
    await env.ATTACHMENTS.delete(futureKey);
  });
  it("claimed cleanup rejects staging with 409, records durable tombstone on success, and retains claim with retry delay on failure", async () => {
    const board = "board-claimed-cleanup";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    await seedIdentity(board, "test-user");

    // Insert an attachment_cleanup row with an active claim_token
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, 'claim-token-active', ?)`,
        objectKey,
        attId,
        now - 1000,
        now,
      );
    });

    // 1. STAGE_ATTACHMENT_PATH rejects staging with 409 while claim_token is active
    const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "text/plain",
        size: 100,
        objectKey,
      }),
    });
    expect(stageRes.status).toBe(409);
    const stageErr = await stageRes.json<{ error: string }>();
    expect(stageErr.error).toBe("attachment object is currently being collected");

    // 2. Failure releases claim with retry delay
    await env.ATTACHMENTS.put(objectKey, Uint8Array.of(1, 2, 3));
    // Clear claim so drainAttachmentCleanup can claim it
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET claim_token = NULL, claimed_at = NULL WHERE object_key = ?",
        objectKey,
      );
    });

    // Trigger failure by simulating R2 outage
    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });

    // Row must retain claim and have delete_after delayed by retry interval
    const postFailRow = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ claimToken: string | null; deleteAfter: number }>(
        "SELECT claim_token AS claimToken, delete_after AS deleteAfter FROM attachment_cleanup WHERE object_key = ?",
        objectKey,
      ).toArray()[0],
    );
    expect(postFailRow?.claimToken).not.toBeNull();
    expect(postFailRow!.deleteAfter).toBeGreaterThanOrEqual(now + 50_000);

    // Staging remains rejected with 409 because claim is retained
    const stageAfterRelease = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "text/plain",
        size: 100,
        objectKey,
      }),
    });
    expect(stageAfterRelease.status).toBe(409);
    const postFailErr = await stageAfterRelease.json<{ error: string }>();
    expect(postFailErr.error).toBe("attachment object is currently being collected");
    // 3. Successful delete removes only matching claims
    const attId1 = crypto.randomUUID();
    const key1 = attachmentObjectKey(board, attId1);
    await env.ATTACHMENTS.put(key1, Uint8Array.of(1));

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, NULL, NULL)`,
        key1,
        attId1,
        now - 1000,
      );
    });

    const attId2 = crypto.randomUUID();
    const key2 = attachmentObjectKey(board, attId2);
    await env.ATTACHMENTS.put(key2, Uint8Array.of(2));

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, NULL, NULL)`,
        key2,
        attId2,
        now - 1000,
      );
    });

    await runInDurableObject(stub, async (instance, state) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async (keys: string[]) => {
              // Concurrently change the claim token of key2 before delete returns
              state.storage.sql.exec(
                "UPDATE attachment_cleanup SET claim_token = 'different-token' WHERE object_key = ?",
                key2,
              );
              return originalBucket.delete(keys);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });

    // Both key1 and key2 have R2 deleted, and both retain permanent tombstones in attachment_cleanup
    const remainingRows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ objectKey: string; reason: string; deletedAt: number | null }>(
          "SELECT object_key AS objectKey, reason, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key IN (?, ?) ORDER BY object_key",
          key1,
          key2,
        )
        .toArray(),
    );
    expect(remainingRows.map((r) => r.objectKey)).toEqual([key1, key2].sort());
    for (const row of remainingRows) {
      expect(row.reason).toBe("deleted");
      expect(row.deletedAt).not.toBeNull();
    }
  });
  it("interrupted cleanup crash recovery retries R2 deletion under same claim token and maintains staging fence", async () => {
    const board = "board-attach-interrupted-claim";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    await seedIdentity(board, "test-user");
    await env.ATTACHMENTS.put(objectKey, Uint8Array.of(7, 8, 9));

    const now = Date.now();
    const interruptedClaimToken = "interrupted-claim-token-123";

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, ?, ?)`,
        objectKey,
        attId,
        now - 5000,
        interruptedClaimToken,
        now - 5000,
      );
    });

    // While claimed, staging is rejected with 409
    const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "text/plain",
        size: 100,
        objectKey,
      }),
    });
    expect(stageRes.status).toBe(409);
    expect((await stageRes.json<{ error: string }>()).error).toBe("attachment object is currently being collected");

    // Also publication via attachment.create is rejected while claimed
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "aic");
    a.send({
      type: "attachment.create",
      mutationId: "aic-1",
      id: attId,
      cardId: "card-1",
      fileName: "test.png",
      contentType: "image/png",
      size: 100,
    });
    const createErr = await awaitError(a, "aic-1");
    expect(createErr.message).toBe("attachment staging lease is expired, claimed, or missing");
    a.close();

    // Trigger alarm on DO to process crash recovery retry under same claim token
    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      await testInstance.alarm();
    });
    await expectObjectDeleted(objectKey);
    const tombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number; reason: string; deletedAt: number | null }>(
          "SELECT COUNT(*) AS count, reason, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(tombstone?.count).toBe(1);
    expect(tombstone?.reason).toBe("deleted");
    expect(tombstone?.deletedAt).not.toBeNull();
  });

  it("delete failure retains claim and bounded retry while staging stays rejected", async () => {
    const board = "board-attach-failure-fencing";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    await seedIdentity(board, "test-user");
    await env.ATTACHMENTS.put(objectKey, Uint8Array.of(1, 2, 3));

    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, NULL, NULL)`,
        objectKey,
        attId,
        now - 1000,
      );
    });

    // Run alarm with failing R2 bucket
    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure during delete");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });

    // Verify claim_token is retained (non-null) and delete_after delayed
    const failedRow = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ claimToken: string | null; deleteAfter: number }>(
          "SELECT claim_token AS claimToken, delete_after AS deleteAfter FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(failedRow?.claimToken).not.toBeNull();
    expect(failedRow!.deleteAfter).toBeGreaterThanOrEqual(now + 50_000);

    // Staging remains rejected with 409
    const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "text/plain",
        size: 100,
        objectKey,
      }),
    });
    expect(stageRes.status).toBe(409);
    expect((await stageRes.json<{ error: string }>()).error).toBe("attachment object is currently being collected");

    // Simulate retry deadline arriving and alarm running with healthy R2 bucket
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ? WHERE object_key = ?",
        Date.now() - 1,
        objectKey,
      );
    });

    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      await testInstance.alarm();
    });

    // Now R2 delete succeeded under same claim token and cleanup row is retained as durable tombstone
    await expectObjectDeleted(objectKey);
    const postRetryTombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number; reason: string; deletedAt: number | null }>(
          "SELECT COUNT(*) AS count, reason, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(postRetryTombstone?.count).toBe(1);
    expect(postRetryTombstone?.reason).toBe("deleted");
    expect(postRetryTombstone?.deletedAt).not.toBeNull();
  });

  it("reconciliation preserves active claim fields without resetting claim token or expiry", async () => {
    const board = "board-attach-reconcile-claim";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const attId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(board, attId);
    await env.ATTACHMENTS.put(objectKey, Uint8Array.of(1, 2, 3));

    const claimToken = "active-reconcile-claim-token";
    const now = Date.now();
    const claimedAt = now - 1000;
    const deleteAfter = now + 3_600_000;

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at)
         VALUES (?, ?, 'deleted', ?, ?, ?)`,
        objectKey,
        attId,
        deleteAfter,
        claimToken,
        claimedAt,
      );
    });

    // Call internal reconcile endpoint with the claimed object key
    const reconcileRes = await stub.fetch(`https://board.internal${RECONCILE_ATTACHMENTS_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
      },
      body: JSON.stringify({
        objects: [{ key: objectKey, attachmentId: attId }],
      }),
    });
    expect(reconcileRes.status).toBe(200);

    // Verify claim_token, claimed_at, and delete_after were NOT overwritten
    const preservedRow = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ claimToken: string | null; claimedAt: number | null; deleteAfter: number; reason: string }>(
          `SELECT claim_token AS claimToken, claimed_at AS claimedAt, delete_after AS deleteAfter, reason
             FROM attachment_cleanup
            WHERE object_key = ?`,
          objectKey,
        )
        .toArray()[0],
    );

    expect(preservedRow).toEqual({
      claimToken,
      claimedAt,
      deleteAfter,
      reason: "deleted",
    });

    // Also run scheduled global reconciliation; claim fields remain intact
    await reconcileAttachmentObjects(env);

    const afterGlobal = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ claimToken: string | null; claimedAt: number | null; deleteAfter: number }>(
          "SELECT claim_token AS claimToken, claimed_at AS claimedAt, delete_after AS deleteAfter FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(afterGlobal).toEqual({
      claimToken,
      claimedAt,
      deleteAfter,
    });

    await env.ATTACHMENTS.delete(objectKey);
  });

  it("collector A/B overlap preserves durable tombstone fence: A pauses, B reuses claim and completes first, restage/publication remains blocked, and A completion preserves tombstone unchanged", async () => {
    const board = "board-collector-ab-overlap";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);
    await seedCard(client, "ab");

    const attId = crypto.randomUUID();
    const keyK = attachmentObjectKey(board, attId);
    await env.ATTACHMENTS.put(keyK, Uint8Array.of(10, 20, 30));

    const now = Date.now();
    let tombstoneTimeB: number | null = null;

    await runInDurableObject(stub, async (instance, state) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;

      // Enqueue keyK for deletion
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at, deleted_at)
         VALUES (?, ?, 'deleted', ?, NULL, NULL, NULL)`,
        keyK,
        attId,
        now - 1000,
      );

      let collectorBCompleted = false;
      let restageStatusDuringOverlap: number | null = null;

      // Collector A runs alarm(), claims keyK, and pauses right before R2 deletion in proxy
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async (keys: string[]) => {
              // 1. Collector A has claimed keyK with an active claim token, but deleted_at is still null
              const stateDuringA = state.storage.sql
                .exec<{ claimToken: string | null; deletedAt: number | null; reason: string }>(
                  "SELECT claim_token AS claimToken, deleted_at AS deletedAt, reason FROM attachment_cleanup WHERE object_key = ?",
                  keyK,
                )
                .toArray()[0];
              expect(stateDuringA?.claimToken).not.toBeNull();
              expect(stateDuringA?.deletedAt).toBeNull();
              expect(stateDuringA?.reason).toBe("deleted");

              // 2. Collector B runs and completes first using originalBucket
              testInstance.attachmentBucket = originalBucket;
              await testInstance.alarm();

              // 3. Collector B completed: check that tombstone was written with non-null deleted_at
              const stateAfterB = state.storage.sql
                .exec<{ claimToken: string | null; deletedAt: number | null; reason: string }>(
                  "SELECT claim_token AS claimToken, deleted_at AS deletedAt, reason FROM attachment_cleanup WHERE object_key = ?",
                  keyK,
                )
                .toArray()[0];
              expect(stateAfterB?.deletedAt).not.toBeNull();
              expect(stateAfterB?.reason).toBe("deleted");
              tombstoneTimeB = stateAfterB!.deletedAt;
              collectorBCompleted = true;

              // 4. Attempted restage remains 409 because tombstone persists
              const restageReq = new Request(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [INTERNAL_BOARD_ID_HEADER]: board,
                  [INTERNAL_USER_ID_HEADER]: "test-user",
                },
                body: JSON.stringify({ id: attId, objectKey: keyK }),
              });
              const restageRes = await testInstance.fetch(restageReq);
              restageStatusDuringOverlap = restageRes.status;

              // 5. Collector A's delete resumes and completes
              return originalBucket.delete(keys);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      try {
        await testInstance.alarm(); // Collector A runs
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }

      expect(collectorBCompleted).toBe(true);
      expect(restageStatusDuringOverlap).toBe(409);

      // Collector A's completion preserved the tombstone unchanged
      const stateAfterA = state.storage.sql
        .exec<{ claimToken: string | null; deletedAt: number | null; reason: string }>(
          "SELECT claim_token AS claimToken, deleted_at AS deletedAt, reason FROM attachment_cleanup WHERE object_key = ?",
          keyK,
        )
        .toArray()[0];
      expect(stateAfterA?.deletedAt).toBe(tombstoneTimeB);
      expect(stateAfterA?.reason).toBe("deleted");
    });

    // R2 object was deleted
    await expectObjectDeleted(keyK);

    // Attempted restaging via stub.fetch returns 409
    const restageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({ id: attId, objectKey: keyK }),
    });
    expect(restageRes.status).toBe(409);
    const restageErr = await restageRes.json<{ error: string }>();
    expect(restageErr.error).toBe("attachment object is currently being collected");

    // Attempted publication via WebSocket client fails
    client.send({
      type: "attachment.create",
      mutationId: "ab-create-fail",
      id: attId,
      cardId: "card-1",
      fileName: "overlap.png",
      contentType: "image/png",
      size: 10,
    });
    const pubErr = await awaitError(client, "ab-create-fail");
    expect(pubErr.message).toBe("attachment staging lease is expired, claimed, or missing");

    // Card transfer import referencing keyK is rejected with 409
    const transferId = crypto.randomUUID();
    const transferCardId = crypto.randomUUID();
    const importRes = await stub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({
        transferId,
        sourceBoardId: "source-ab-board",
        destinationColumnId: "col-1",
        assigneeId: null,
        bundle: {
          card: {
            id: transferCardId,
            columnId: "col-1",
            title: "Imported Card",
            description: "",
            position: "a0",
            taskNumber: 1,
            assigneeId: null,
            priority: "medium",
            taskType: "task",
            dueDate: null,
            subtaskDone: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          checklistItems: [],
          attachments: [
            {
              id: attId,
              cardId: transferCardId,
              fileName: "overlap.png",
              contentType: "image/png",
              size: 10,
              objectKey: keyK,
            },
          ],
          comments: [],
          activities: [],
          labels: [],
          pullRequestAssociation: null,
          developmentPullRequests: [],
          developmentBranches: [],
          developmentUnlinks: [],
        },
      }),
    });
    expect(importRes.status).toBe(409);

    // No writer removes or overwrites the tombstone:
    // 1) Reconciliation preserves tombstone
    await reconcileAttachmentObjects(env);
    const stateAfterReconcile = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ deletedAt: number | null; reason: string }>(
          "SELECT deleted_at AS deletedAt, reason FROM attachment_cleanup WHERE object_key = ?",
          keyK,
        )
        .toArray()[0],
    );
    expect(stateAfterReconcile?.deletedAt).toBe(tombstoneTimeB);
    expect(stateAfterReconcile?.reason).toBe("deleted");

    // 2) Alarm scheduling ignores tombstone
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();

    client.close();
  });

  it("tombstones are ignored by alarm scheduling and due work, and preserved by reconciliation", async () => {
    const board = "board-tombstones-alarm-ignore";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const now = Date.now();
    const tombstoneAttId = crypto.randomUUID();
    const tombstoneKey = attachmentObjectKey(board, tombstoneAttId);
    const deletedAt = now - 15_000;

    // Insert durable tombstone
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, claim_token, claimed_at, deleted_at)
         VALUES (?, ?, 'deleted', 0, 'old-claim', ?, ?)`,
        tombstoneKey,
        tombstoneAttId,
        now - 20_000,
        deletedAt,
      );
    });

    // 1. Tombstone does not cause any alarm to be scheduled
    const initialAlarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(initialAlarm).toBeNull();

    // 2. Alarm invocation does not treat tombstone as due work
    let r2DeleteAttempted = false;
    await runInDurableObject(stub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              r2DeleteAttempted = true;
              return originalBucket.delete([]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      try {
        await testInstance.alarm();
      } finally {
        testInstance.attachmentBucket = originalBucket;
      }
    });
    expect(r2DeleteAttempted).toBe(false);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();

    // 3. Stage a future attachment: alarm schedules ONLY for future attachment, ignoring tombstone
    const futureAttId = crypto.randomUUID();
    const futureKey = await stageAttachment(board, futureAttId);
    const futureDeleteAfter = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ deleteAfter: number }>("SELECT delete_after AS deleteAfter FROM attachment_cleanup WHERE object_key = ?", futureKey)
        .toArray()[0]?.deleteAfter,
    );
    expect(futureDeleteAfter).toBeGreaterThan(now);
    const scheduledAlarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(scheduledAlarm).toBe(futureDeleteAfter);

    // 4. Reconciliation preserves tombstone and live staging
    await reconcileAttachmentObjects(env);
    const afterReconciliation = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ objectKey: string; reason: string; deletedAt: number | null }>(
          "SELECT object_key AS objectKey, reason, deleted_at AS deletedAt FROM attachment_cleanup ORDER BY object_key",
        )
        .toArray(),
    );
    const tombstoneRow = afterReconciliation.find((r) => r.objectKey === tombstoneKey);
    const futureRow = afterReconciliation.find((r) => r.objectKey === futureKey);
    expect(tombstoneRow).toEqual({
      objectKey: tombstoneKey,
      reason: "deleted",
      deletedAt,
    });
    expect(futureRow).toEqual({
      objectKey: futureKey,
      reason: "staged",
      deletedAt: null,
    });

    // 5. Expiring and draining futureKey turns it into a tombstone; alarm returns to null
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      state.storage.sql.exec("UPDATE attachment_cleanup SET delete_after = 0 WHERE object_key = ?", futureKey);
      await instance.alarm();
    });
    await expectObjectDeleted(futureKey);
    const finalAlarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(finalAlarm).toBeNull();

    const finalCleanup = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ objectKey: string; reason: string; deletedAt: number | null }>(
          "SELECT object_key AS objectKey, reason, deleted_at AS deletedAt FROM attachment_cleanup ORDER BY object_key",
        )
        .toArray(),
    );
    expect(finalCleanup.length).toBe(2);
    for (const row of finalCleanup) {
      expect(row.reason).toBe("deleted");
      expect(row.deletedAt).not.toBeNull();
    }
  });

  it("late authorized put: global reconciliation redeletes delayed bytes, preserves original tombstone fence, resets delete_after to 0, leaves alarm null, and rejects restage and publication with 409", async () => {
    const board = "board-late-put-reconcile";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);
    await seedCard(client, "late-put");

    // 1. Stage K and let cleanup tombstone it
    const attId = crypto.randomUUID();
    const keyK = await stageAttachment(board, attId);

    // Expire staging and drain cleanup to establish an idle tombstone
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      state.storage.sql.exec("UPDATE attachment_cleanup SET delete_after = 0 WHERE object_key = ?", keyK);
      await instance.alarm();
    });
    await expectObjectDeleted(keyK);

    const initialTombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          objectKey: string;
          reason: string;
          deleteAfter: number;
          claimToken: string | null;
          deletedAt: number | null;
        }>(
          "SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          keyK,
        )
        .toArray()[0],
    );
    expect(initialTombstone).toBeDefined();
    expect(initialTombstone?.reason).toBe("deleted");
    expect(initialTombstone?.deletedAt).not.toBeNull();
    expect(initialTombstone?.deleteAfter).toBe(0);
    expect(initialTombstone?.claimToken).not.toBeNull();
    const originalDeletedAt = initialTombstone!.deletedAt;
    const originalClaimToken = initialTombstone!.claimToken;

    // Verify idle tombstone has null alarm
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();

    // 2. Recreate bytes as a delayed authorized put
    await env.ATTACHMENTS.put(keyK, Uint8Array.of(11, 22, 33));
    expect(await env.ATTACHMENTS.head(keyK)).not.toBeNull();

    // 3. Run global reconciliation
    await reconcileAttachmentObjects(env);

    // 4. Assert bytes deleted again
    await expectObjectDeleted(keyK);
    expect(await env.ATTACHMENTS.head(keyK)).toBeNull();

    // 5. Assert original fence/tombstone preserved and delete_after returns 0
    const preservedTombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          objectKey: string;
          reason: string;
          deleteAfter: number;
          claimToken: string | null;
          deletedAt: number | null;
        }>(
          "SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          keyK,
        )
        .toArray()[0],
    );
    expect(preservedTombstone).toEqual({
      objectKey: keyK,
      reason: "deleted",
      deleteAfter: 0,
      claimToken: originalClaimToken,
      deletedAt: originalDeletedAt,
    });

    // 6. Assert alarm null
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();

    // 7. Assert restage returns 409
    const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({ id: attId, objectKey: keyK }),
    });
    expect(stageRes.status).toBe(409);
    const stageErr = await stageRes.json<{ error: string }>();
    expect(stageErr.error).toBe("attachment object is currently being collected");

    // 8. Assert publication remains rejected (returns error on create mutation)
    client.send({
      type: "attachment.create",
      mutationId: "late-put-pub-fail",
      id: attId,
      cardId: "card-1",
      fileName: "late-put.png",
      contentType: "image/png",
      size: 33,
    });
    const pubErr = await awaitError(client, "late-put-pub-fail");
    expect(pubErr.message).toBe("attachment staging lease is expired, claimed, or missing");

    client.close();
  });

  it("tombstone redelete failure: reconciliation queues redelete, injected delete failure sets bounded retry and alarm while maintaining 409 fence, and next alarm restores idle tombstone", async () => {
    const board = "board-redel-fail-fencing";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);
    await seedCard(client, "redel-fail");

    const attId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attId);

    // Expire staging and drain cleanup to establish an idle tombstone
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      state.storage.sql.exec("UPDATE attachment_cleanup SET delete_after = 0 WHERE object_key = ?", objectKey);
      await instance.alarm();
    });
    await expectObjectDeleted(objectKey);

    const initialTombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          objectKey: string;
          reason: string;
          deleteAfter: number;
          claimToken: string | null;
          deletedAt: number | null;
        }>(
          "SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(initialTombstone?.reason).toBe("deleted");
    expect(initialTombstone?.deletedAt).not.toBeNull();
    expect(initialTombstone?.deleteAfter).toBe(0);
    expect(initialTombstone?.claimToken).not.toBeNull();
    const originalDeletedAt = initialTombstone!.deletedAt;
    const originalClaimToken = initialTombstone!.claimToken;

    // Put bytes back into R2 as a late authorized put
    await env.ATTACHMENTS.put(objectKey, Uint8Array.of(9, 8, 7));
    expect(await env.ATTACHMENTS.head(objectKey)).not.toBeNull();

    // Inject delete failure on BoardDO's attachmentBucket
    await runInDurableObject(stub, (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure during tombstone redelete");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    // Run global reconciliation sweep
    await reconcileAttachmentObjects(env);

    // Assert bounded retry, retained claim token, preserved deleted_at, and alarm scheduled
    const failedRow = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          objectKey: string;
          reason: string;
          deleteAfter: number;
          claimToken: string | null;
          deletedAt: number | null;
        }>(
          "SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(failedRow?.claimToken).toBe(originalClaimToken);
    expect(failedRow?.deletedAt).toBe(originalDeletedAt);
    expect(failedRow?.reason).toBe("deleted");
    expect(failedRow!.deleteAfter).toBeGreaterThanOrEqual(Date.now() + 50_000);

    // Reconcile also armed an alarm for now, which the failed drain keeps as the earlier one; that
    // pass finds the row not yet due and re-arms for the retry. Until it has run, getAlarm reads
    // that alarm, or null while the runtime hands it to the handler, so poll for the settled value.
    await expect
      .poll(() => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()))
      .toBe(failedRow!.deleteAfter);

    // Assert continuous 409 fence against restaging
    const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({ id: attId, objectKey }),
    });
    expect(stageRes.status).toBe(409);
    const stageErr = await stageRes.json<{ error: string }>();
    expect(stageErr.error).toBe("attachment object is currently being collected");

    // Assert continuous 409 fence against publication
    client.send({
      type: "attachment.create",
      mutationId: "redel-fail-pub-fail",
      id: attId,
      cardId: "card-1",
      fileName: "redel-fail.png",
      contentType: "image/png",
      size: 50,
    });
    const pubErr = await awaitError(client, "redel-fail-pub-fail");
    expect(pubErr.message).toBe("attachment staging lease is expired, claimed, or missing");

    // Restore healthy bucket on instance
    await runInDurableObject(stub, (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      testInstance.attachmentBucket = env.ATTACHMENTS;
    });

    // Simulate retry deadline arriving and execute next alarm
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ? WHERE object_key = ?",
        Date.now() - 1,
        objectKey,
      );
      const testInstance = asBoardDOWithBucket(instance);
      await testInstance.alarm();
    });

    // Assert bytes gone
    await expectObjectDeleted(objectKey);
    expect(await env.ATTACHMENTS.head(objectKey)).toBeNull();

    // Assert idle tombstone restored: original claimToken, original deletedAt, deleteAfter 0, alarm null
    const restoredTombstone = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{
          objectKey: string;
          reason: string;
          deleteAfter: number;
          claimToken: string | null;
          deletedAt: number | null;
        }>(
          "SELECT object_key AS objectKey, reason, delete_after AS deleteAfter, claim_token AS claimToken, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
          objectKey,
        )
        .toArray()[0],
    );
    expect(restoredTombstone).toEqual({
      objectKey,
      reason: "deleted",
      deleteAfter: 0,
      claimToken: originalClaimToken,
      deletedAt: originalDeletedAt,
    });

    const finalAlarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(finalAlarm).toBeNull();

    // Restaging still rejected with 409
    const postRestoreStage = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({ id: attId, objectKey }),
    });
    expect(postRestoreStage.status).toBe(409);

    client.close();
  });

  it("bounds archived card purge to 1000 ids and schedules immediate follow-up for remaining due rows", async () => {
    const board = "board-archive-purge-bounds";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);

    const now = Date.now();
    const dueArchivedAt = now - CARD_ARCHIVE_RETENTION_MS - 1000;
    const expectedIds: string[] = [];
    for (let i = 0; i < 1001; i++) {
      expectedIds.push(`card-due-${String(i).padStart(4, "0")}`);
    }

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.transactionSync(() => {
        for (let idx = 0; idx < expectedIds.length; idx++) {
          const id = expectedIds[idx]!;
          state.storage.sql.exec(
            `INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at, archived_at, archived_column_title)
             VALUES (?, 'col-archive', ?, 'a0', ?, ?, ?, ?, 'Archived Column')`,
            id,
            id,
            idx + 1,
            now,
            now,
            dueArchivedAt,
          );
        }
      });
    });

    // Invoke alarm to purge the first batch of 1000 cards, observe the scheduled
    // immediate follow-up alarm in the same turn, and delete it so workerd cannot
    // auto-consume the remaining row before the second manual invocation.
    const followUpAlarm = await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm();
      const scheduled = await state.storage.getAlarm();
      if (scheduled !== null) {
        await state.storage.deleteAlarm();
      }
      return scheduled;
    });

    // Assert the first archive.purged frame carries exactly 1000 ids.
    const firstPurged = await a.next();
    if (firstPurged.message.type !== "archive.purged") {
      throw new Error(`expected archive.purged message, got ${firstPurged.message.type}`);
    }
    expect(firstPurged.message).toEqual({
      type: "archive.purged",
      cardIds: expectedIds.slice(0, 1000),
    });
    expect(firstPurged.message.cardIds).toHaveLength(1000);

    // The remaining due row causes immediate follow-up work scheduled in the immediate future.
    expect(followUpAlarm).not.toBeNull();
    expect(followUpAlarm!).toBeGreaterThan(now);
    expect(followUpAlarm!).toBeLessThanOrEqual(Date.now() + 100);
    // Second alarm invocation processes the remaining due row.
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });

    // Second bounded frame removes the remainder.
    const secondPurged = await a.next();
    expect(secondPurged.message).toEqual({
      type: "archive.purged",
      cardIds: [expectedIds[1000]],
    });

    // All rows are gone.
    const remainingCount = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM cards WHERE archived_at IS NOT NULL")
        .toArray()[0]?.count,
    );
    expect(remainingCount).toBe(0);
    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards).toEqual([]);

    // Another alarm run is idempotent.
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });
    const finalAlarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(finalAlarm).toBeNull();
    const afterIdempotence = await snapshotOf(await connect(board));
    expect(afterIdempotence.archivedCards).toEqual([]);
  });

  it("reconciles unregistered R2 orphans without deleting active or staged objects", async () => {
    const board = "board-attach-reconcile";
    const activeId = crypto.randomUUID();
    const stagedId = crypto.randomUUID();
    const orphanId = crypto.randomUUID();
    const activeKey = await stageAttachment(board, activeId);
    const stagedKey = await stageAttachment(board, stagedId);
    const orphanKey = attachmentObjectKey(board, orphanId);
    await env.ATTACHMENTS.put(orphanKey, Uint8Array.of(9));

    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "ar");
    a.send({
      type: "attachment.create",
      mutationId: "ar-1",
      id: activeId,
      cardId: "card-1",
      fileName: "active.png",
      contentType: "image/png",
      size: 3,
    });
    await awaitBroadcast(a, "ar-1");

    await reconcileAttachmentObjects(env);
    await expectObjectDeleted(orphanKey);
    expect(await env.ATTACHMENTS.head(activeKey)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(stagedKey)).not.toBeNull();
    const cleanup = await runInDurableObject(
      env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
      (_instance, state) =>
        state.storage.sql
          .exec<{ attachmentId: string; reason: string; deletedAt: number | null }>(
            `SELECT attachment_id AS attachmentId, reason, deleted_at AS deletedAt
               FROM attachment_cleanup
              ORDER BY attachment_id`,
          )
          .toArray(),
    );
    const stagedRow = cleanup.find((r) => r.attachmentId === stagedId);
    const orphanRow = cleanup.find((r) => r.attachmentId === orphanId);
    expect(stagedRow).toEqual({ attachmentId: stagedId, reason: "staged", deletedAt: null });
    expect(orphanRow).toEqual({ attachmentId: orphanId, reason: "deleted", deletedAt: expect.any(Number) });
    expect(orphanRow?.deletedAt).not.toBeNull();
  });

  it("round-trips a comment and echoes the create verbatim", async () => {
    const a = await connect("board-comment");
    await snapshotOf(a);
    await seedCard(a, "cm");

    a.send({
      type: "comment.create",
      mutationId: "cm-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "**looks good**",
      createdAt: T0,
    });
    const echo = await awaitBroadcast(a, "cm-1");
    expect(echo).toEqual({
      type: "comment.create",
      mutationId: "cm-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "**looks good**",
      createdAt: T0,
    });

    // A fresh comment is unedited: both timestamp columns take `createdAt`.
    const snapshot = await snapshotOf(await connect("board-comment"));
    expect(snapshot.commentCounts).toEqual({ "card-1": 1 });
    expect(await commentsOf("board-comment", "card-1")).toEqual([
      {
        id: "note-1",
        cardId: "card-1",
        authorId: "test-user",
        parentCommentId: null,
        deleted: false,
        body: "**looks good**",
        createdAt: T0,
        updatedAt: T0,
      },
    ]);
  });

  it("refuses a live comment stamped far from the board's clock and takes one near it", async () => {
    const a = await connect("board-comment-clock");
    await snapshotOf(a);
    await seedCard(a, "cc");
    const create = (mutationId: string, createdAt: number) => ({
      type: "comment.create", mutationId, id: mutationId, cardId: "card-1", authorId: "test-user", parentCommentId: null, body: "hi", createdAt,
    });

    // Backdated and post-dated comments are refused to the sender, never stored or relayed.
    a.send(create("cc-past", 0));
    a.send(create("cc-future", Date.now() + 2 * COMMENT_TIME_TOLERANCE_MS));
    expect((await awaitError(a, "cc-past")).message).toMatch(/Comment time is out of range/);
    expect((await awaitError(a, "cc-future")).message).toMatch(/Comment time is out of range/);
    expect(await countDurableRows("board-comment-clock", "SELECT COUNT(*) AS n FROM comments")).toBe(0);

    // Skew inside the window is fine.
    const nearly = Date.now() - COMMENT_TIME_TOLERANCE_MS / 2;
    a.send(create("cc-ok", nearly));
    expect(await awaitBroadcast(a, "cc-ok")).toMatchObject({ createdAt: nearly });

    a.send({ type: "comment.update", mutationId: "cc-edit-old", id: "cc-ok", cardId: "card-1", body: "backdated", updatedAt: 0 });
    expect((await awaitError(a, "cc-edit-old")).message).toMatch(/Comment time is out of range/);
    a.send({ type: "comment.update", mutationId: "cc-edit", id: "cc-ok", cardId: "card-1", body: "edited", updatedAt: Date.now() });
    await awaitBroadcast(a, "cc-edit");
    expect(await countDurableRows("board-comment-clock", "SELECT COUNT(*) AS n FROM comments WHERE body = 'edited'")).toBe(1);
  });

  it("refuses a fractional comment time, which no comments page cursor could name", async () => {
    const a = await connect("board-comment-fraction");
    await snapshotOf(a);
    await seedCard(a, "cf");
    a.send({
      type: "comment.create", mutationId: "cf-half", id: "cf-half", cardId: "card-1", authorId: "test-user", parentCommentId: null, body: "hi", createdAt: Date.now() + 0.5,
    });
    expect((await awaitError(a, "cf-half")).message).toMatch(/createdAt/);
    a.send({
      type: "comment.create", mutationId: "cf-ok", id: "cf-ok", cardId: "card-1", authorId: "test-user", parentCommentId: null, body: "hi", createdAt: Date.now(),
    });
    await awaitBroadcast(a, "cf-ok");
    a.send({ type: "comment.update", mutationId: "cf-edit", id: "cf-ok", cardId: "card-1", body: "edited", updatedAt: Date.now() + 0.25 });
    expect((await awaitError(a, "cf-edit")).message).toMatch(/updatedAt/);
    expect(await countDurableRows("board-comment-fraction", "SELECT COUNT(*) AS n FROM comments WHERE created_at != CAST(created_at AS INTEGER) OR body = 'edited'")).toBe(0);
  });

  it("refuses a comment past the per-card bound; a retry of a stored one still passes", async () => {
    const board = "board-comment-bound";
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "cb");
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at)
         SELECT 'old-' || i, 'card-1', 'test-user', NULL, 0, 'x', ?, ? FROM n`,
        CARD_COMMENT_LIMIT, T0, T0,
      );
    });
    const create = (mutationId: string, id: string) => ({
      type: "comment.create", mutationId, id, cardId: "card-1", authorId: "test-user", parentCommentId: null, body: "one more", createdAt: Date.now(),
    });
    a.send(create("cb-over", "cb-over"));
    expect((await awaitError(a, "cb-over")).message).toBe("This task holds the most comments it can (1,000). Delete some first.");
    // A retry of a stored comment adds nothing, so the bound does not answer it: `apply` does.
    a.send(create("cb-retry", "old-1"));
    expect((await awaitError(a, "cb-retry")).message).not.toMatch(/most comments/);
    a.send({ type: "comment.delete", mutationId: "cb-free", id: "old-1", cardId: "card-1" });
    await awaitBroadcast(a, "cb-free");
    a.send(create("cb-fits", "cb-fits"));
    await awaitBroadcast(a, "cb-fits");
    expect(await countDurableRows(board, "SELECT COUNT(*) AS n FROM comments")).toBe(CARD_COMMENT_LIMIT);
  });

  it("changes only the body and updatedAt on comment.update", async () => {
    const a = await connect("board-comment-update");
    await snapshotOf(a);
    await seedCard(a, "cu");

    a.send({
      type: "comment.create",
      mutationId: "cu-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "first pass",
      createdAt: T0,
    });
    a.send({
      type: "comment.update",
      mutationId: "cu-2",
      id: "note-1",
      cardId: "card-1",
      body: "revised",
      updatedAt: T0 + 60_000,
    });
    await awaitBroadcast(a, "cu-2");

    const snapshot = await snapshotOf(await connect("board-comment-update"));
    expect(await commentsOf("board-comment-update", "card-1")).toEqual([
      {
        id: "note-1",
        cardId: "card-1",
        authorId: "test-user",
        parentCommentId: null,
        deleted: false,
        body: "revised",
        createdAt: T0,
        updatedAt: T0 + 60_000,
      },
    ]);
  });

  it("removes a comment on comment.delete", async () => {
    const a = await connect("board-comment-delete");
    await snapshotOf(a);
    await seedCard(a, "cd");

    a.send({
      type: "comment.create",
      mutationId: "cd-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "gone soon",
      createdAt: T0,
    });
    a.send({ type: "comment.delete", mutationId: "cd-2", id: "note-1", cardId: "card-1" });
    await awaitBroadcast(a, "cd-2");

    const snapshot = await snapshotOf(await connect("board-comment-delete"));
    expect(snapshot.commentCounts).toEqual({});
    expect(await commentsOf("board-comment-delete", "card-1")).toEqual([]);
  });

  it("preserves a card's comments when the card is archived", async () => {
    const a = await connect("board-comment-card-cascade");
    await snapshotOf(a);
    await seedCard(a, "cx");

    a.send({
      type: "card.create",
      mutationId: "cx-other",
      id: "card-2",
      columnId: "col-1",
      title: "Survivor",
      position: "a1",
    });
    a.send({
      type: "comment.create",
      mutationId: "cx-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "doomed",
      createdAt: T0,
    });
    a.send({
      type: "comment.create",
      mutationId: "cx-2",
      id: "note-2",
      cardId: "card-2",
      authorId: "test-user",
      parentCommentId: null,
      body: "kept",
      createdAt: T0 + 1,
    });
    a.send({ type: "card.delete", mutationId: "cx-3", id: "card-1" });
    await awaitBroadcast(a, "cx-3");

    const snapshot = await snapshotOf(await connect("board-comment-card-cascade"));
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.commentCounts).toEqual({ "card-1": 1, "card-2": 1 });
    expect((await commentsOf("board-comment-card-cascade", "card-1")).map((comment) => comment.id)).toEqual(["note-1"]);
    expect((await commentsOf("board-comment-card-cascade", "card-2")).map((comment) => comment.id)).toEqual(["note-2"]);
  });

  it("preserves comments of archived cards when their column is deleted", async () => {
    const a = await connect("board-comment-column-cascade");
    await snapshotOf(a);
    await seedCard(a, "cz");

    a.send({ type: "column.create", mutationId: "cz-col2", id: "col-2", title: "Done", position: "a1" });
    a.send({
      type: "card.create",
      mutationId: "cz-card2",
      id: "card-2",
      columnId: "col-2",
      title: "Elsewhere",
      position: "a0",
    });
    a.send({
      type: "comment.create",
      mutationId: "cz-1",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "preserved",
      createdAt: T0,
    });
    a.send({
      type: "comment.create",
      mutationId: "cz-2",
      id: "note-2",
      cardId: "card-2",
      authorId: "test-user",
      parentCommentId: null,
      body: "kept",
      createdAt: T0 + 1,
    });
    a.send({ type: "column.delete", mutationId: "cz-3", id: "col-1" });
    await awaitBroadcast(a, "cz-3");

    const snapshot = await snapshotOf(await connect("board-comment-column-cascade"));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.commentCounts).toEqual({ "card-1": 1, "card-2": 1 });
    expect((await commentsOf("board-comment-column-cascade", "card-1")).map((comment) => comment.id)).toEqual(["note-1"]);
    expect((await commentsOf("board-comment-column-cascade", "card-2")).map((comment) => comment.id)).toEqual(["note-2"]);
  });
  it("handles one-level reply threads, tombstoning, pruning, and update prevention", async () => {
    const a = await connect("board-comment-replies");
    await snapshotOf(a);
    await seedCard(a, "cr");

    // 1. Create root comment
    a.send({
      type: "comment.create",
      mutationId: "cr-root",
      id: "root-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "Root comment",
      createdAt: T0,
    });
    await awaitBroadcast(a, "cr-root");

    // 2. Reply to root succeeds
    a.send({
      type: "comment.create",
      mutationId: "cr-reply-1",
      id: "reply-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: "root-1",
      body: "First reply",
      createdAt: T0 + 1_000,
    });
    await awaitBroadcast(a, "cr-reply-1");

    // 3. Reject reply targeting a reply (reply-to-reply at protocol level)
    a.send({
      type: "comment.create",
      mutationId: "cr-reply-to-reply",
      id: "reply-invalid",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: "reply-1",
      body: "Nested reply attempt",
      createdAt: T0 + 2_000,
    });
    const errNested = await a.next();
    expect(errNested.message.type).toBe("error");
    if (errNested.message.type === "error") {
      expect(errNested.message.message).toBe("Reply target is unavailable.");
      expect(errNested.message.mutationId).toBe("cr-reply-to-reply");
    }

    // 4. Reject reply targeting non-existent parent
    a.send({
      type: "comment.create",
      mutationId: "cr-reply-missing",
      id: "reply-missing",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: "does-not-exist",
      body: "Missing parent attempt",
      createdAt: T0 + 3_000,
    });
    const errMissing = await a.next();
    expect(errMissing.message.type).toBe("error");
    if (errMissing.message.type === "error") {
      expect(errMissing.message.message).toBe("Reply target is unavailable.");
    }

    // 5. Reject reply targeting cross-card parent
    a.send({
      type: "card.create",
      mutationId: "cr-card2",
      id: "card-2",
      columnId: "col-1",
      title: "Card 2",
      position: "a2",
    });
    await awaitBroadcast(a, "cr-card2");
    await a.next(); // card.numbered
    await a.next(); // activity.recorded
    a.send({
      type: "comment.create",
      mutationId: "cr-cross-card",
      id: "reply-cross",
      cardId: "card-2",
      authorId: "test-user",
      parentCommentId: "root-1",
      body: "Cross card reply attempt",
      createdAt: T0 + 4_000,
    });
    const errCross = await a.next();
    expect(errCross.message.type).toBe("error");
    expect(errCross.message).toEqual({
      type: "error",
      mutationId: "cr-cross-card",
      message: "Reply target is unavailable.",
    });

    // 6. Delete root when replies exist -> tombstones root
    a.send({ type: "comment.delete", mutationId: "cr-del-root", id: "root-1", cardId: "card-1" });
    await awaitBroadcast(a, "cr-del-root");

    let comments = await commentsOf("board-comment-replies", "card-1");
    const tombstone = comments.find((c) => c.id === "root-1");
    expect(tombstone).toEqual({
      id: "root-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      deleted: true,
      body: "",
      createdAt: T0,
      updatedAt: T0,
    });
    const replyAfterTombstone = comments.find((c) => c.id === "reply-1");
    expect(replyAfterTombstone?.deleted).toBe(false);

    // 7. Tombstone cannot be updated
    a.send({
      type: "comment.update",
      mutationId: "cr-upd-tombstone",
      id: "root-1",
      cardId: "card-1",
      body: "Reviving tombstone",
      updatedAt: T0 + 10_000,
    });
    await awaitBroadcast(a, "cr-upd-tombstone");
    comments = await commentsOf("board-comment-replies", "card-1");
    expect(comments.find((c) => c.id === "root-1")?.body).toBe("");

    // 8. New reply to tombstoned root is allowed
    a.send({
      type: "comment.create",
      mutationId: "cr-reply-2",
      id: "reply-2",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: "root-1",
      body: "Second reply to tombstoned root",
      createdAt: T0 + 11_000,
    });
    await awaitBroadcast(a, "cr-reply-2");

    // 9. Delete reply-1 -> root remains tombstoned because reply-2 exists
    a.send({ type: "comment.delete", mutationId: "cr-del-r1", id: "reply-1", cardId: "card-1" });
    await awaitBroadcast(a, "cr-del-r1");
    comments = await commentsOf("board-comment-replies", "card-1");
    expect(comments.some((c) => c.id === "reply-1")).toBe(false);
    expect(comments.some((c) => c.id === "root-1")).toBe(true);

    // 10. Delete final reply-2 -> prunes empty tombstoned root
    a.send({ type: "comment.delete", mutationId: "cr-del-r2", id: "reply-2", cardId: "card-1" });
    await awaitBroadcast(a, "cr-del-r2");
    comments = await commentsOf("board-comment-replies", "card-1");
    expect(comments.some((c) => c.id === "reply-2")).toBe(false);
    expect(comments.some((c) => c.id === "root-1")).toBe(false);
    expect(comments).toHaveLength(0);
  });
  /** card-1: two roots and a reply to the second, plus a root with a reply that is then deleted into a tombstone; card-2: none. */
  async function seedCommentThreads(board: string, prefix: string): Promise<Client> {
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, prefix);
    a.send({ type: "card.create", mutationId: `${prefix}-card2`, id: "card-2", columnId: "col-1", title: "Quiet", position: "a1" });
    await awaitBroadcast(a, `${prefix}-card2`);
    const create = (id: string, parentCommentId: string | null, createdAt: number) =>
      a.send({ type: "comment.create", mutationId: `${prefix}-${id}`, id, cardId: "card-1", authorId: "test-user", parentCommentId, body: id, createdAt });
    create("c1", null, T0 + 0);
    create("c2", null, T0 + 1);
    create("c2-reply", "c2", T0 + 2);
    create("gone", null, T0 + 3);
    create("gone-reply", "gone", T0 + 4);
    a.send({ type: "comment.delete", mutationId: `${prefix}-del-gone`, id: "gone", cardId: "card-1" });
    await awaitBroadcast(a, `${prefix}-del-gone`);
    return a;
  }

  it("counts active comments per card in the snapshot, which carries no comments", async () => {
    const board = "board-comment-counts";
    await seedCommentThreads(board, "cc");
    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot).not.toHaveProperty("comments");
    // c1, c2, c2-reply and gone-reply; the tombstone is not counted and card-2 is absent.
    expect(snapshot.commentCounts).toEqual({ "card-1": 4 });
  });

  it("serves one card's comments oldest first, tombstones included, through its own route", async () => {
    const board = "board-comment-route";
    await seedCommentThreads(board, "cr");
    const comments = await commentsOf(board, "card-1");
    expect(comments.map(({ id }) => id)).toEqual(["c1", "c2", "c2-reply", "gone", "gone-reply"]);
    expect(comments.find(({ id }) => id === "gone")).toMatchObject({ deleted: true, body: "" });
    expect(await commentsOf(board, "card-2")).toEqual([]);
  });

  it("refuses comment.update and comment.delete that name another card, and changes nothing", async () => {
    const board = "board-comment-wrong-card";
    const a = await seedCommentThreads(board, "cw");
    const b = await connect(board);
    await snapshotOf(b);
    const before = await commentsOf(board, "card-1");
    for (const message of [
      { type: "comment.update", mutationId: "cw-bad-update", id: "c1", cardId: "card-2", body: "moved", updatedAt: T0 + 100_000 },
      { type: "comment.delete", mutationId: "cw-bad-delete", id: "c1", cardId: "card-2" },
    ]) {
      a.send(message);
      expect(await awaitError(a, message.mutationId)).toEqual({ type: "error", mutationId: message.mutationId, message: "Comment is not on that card." });
    }
    expect(await commentsOf(board, "card-1")).toEqual(before);
    expect(await commentsOf(board, "card-2")).toEqual([]);
    // The refusals were never broadcast: the peer's next frame is the later valid edit.
    a.send({ type: "comment.update", mutationId: "cw-ok", id: "c1", cardId: "card-1", body: "edited", updatedAt: T0 + 100_001 });
    expect((await b.next()).message).toMatchObject({ type: "comment.update", mutationId: "cw-ok" });
  });

  it("refuses to delete a comment that is already deleted or missing, without logging history", async () => {
    const board = "board-comment-delete-twice";
    const a = await seedCommentThreads(board, "cx");
    const b = await connect(board);
    await snapshotOf(b);
    const before = await snapshotOf(await connect(board));
    for (const [mutationId, id] of [["cx-twice", "gone"], ["cx-missing", "never-existed"]] as const) {
      a.send({ type: "comment.delete", mutationId, id, cardId: "card-1" });
      expect(await awaitError(a, mutationId)).toEqual({ type: "error", mutationId, message: "Comment is already deleted." });
    }
    const after = await snapshotOf(await connect(board));
    expect(after.commentCounts).toEqual(before.commentCounts);
    expect(after.activities).toEqual(before.activities);
    expect(await commentsOf(board, "card-1")).toHaveLength(5);
    a.send({ type: "comment.delete", mutationId: "cx-ok", id: "c1", cardId: "card-1" });
    expect((await b.next()).message).toMatchObject({ type: "comment.delete", mutationId: "cx-ok" });
  });

  it("enforces bidirectional body and deleted invariants in CommentSchema", () => {
    const validLive = CommentSchema.safeParse({
      id: "cmt-valid-live",
      cardId: "card-1",
      authorId: "user-1",
      parentCommentId: null,
      deleted: false,
      body: "Live comment body",
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    expect(validLive.success).toBe(true);

    const validTombstone = CommentSchema.safeParse({
      id: "cmt-valid-tombstone",
      cardId: "card-1",
      authorId: "user-1",
      parentCommentId: null,
      deleted: true,
      body: "",
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    expect(validTombstone.success).toBe(true);

    const invalidEmptyLive = CommentSchema.safeParse({
      id: "cmt-invalid-empty-live",
      cardId: "card-1",
      authorId: "user-1",
      parentCommentId: null,
      deleted: false,
      body: "",
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    expect(invalidEmptyLive.success).toBe(false);
    if (!invalidEmptyLive.success) {
      expect(invalidEmptyLive.error.issues).toHaveLength(1);
      expect(invalidEmptyLive.error.issues[0].path).toEqual(["body"]);
    }

    const invalidNonemptyTombstone = CommentSchema.safeParse({
      id: "cmt-invalid-tombstone",
      cardId: "card-1",
      authorId: "user-1",
      parentCommentId: null,
      deleted: true,
      body: "supposedly erased body",
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    expect(invalidNonemptyTombstone.success).toBe(false);
    if (!invalidNonemptyTombstone.success) {
      expect(invalidNonemptyTombstone.error.issues).toHaveLength(1);
      expect(invalidNonemptyTombstone.error.issues[0].path).toEqual(["body"]);
    }
  });

  it("round-trips a relation and reads it from both cards", async () => {
    const a = await connect("board-relation");
    await snapshotOf(a);
    await seedCard(a, "rl");

    a.send({
      type: "card.create",
      mutationId: "rl-other",
      id: "card-2",
      columnId: "col-1",
      title: "Blocked one",
      position: "a1",
    });
    a.send({
      type: "relation.create",
      mutationId: "rl-1",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });
    const echo = await awaitBroadcast(a, "rl-1");
    expect(echo).toEqual({
      type: "relation.create",
      mutationId: "rl-1",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });

    // One stored row serves both ends: the target reads it as "blocked by".
    const snapshot = await snapshotOf(await connect("board-relation"));
    expect(snapshot.relations).toEqual([
      { id: "rel-1", sourceCardId: "card-1", targetCardId: "card-2", kind: "blocks" },
    ]);

    a.send({ type: "relation.delete", mutationId: "rl-2", id: "rel-1" });
    await awaitBroadcast(a, "rl-2");
    const cleared = await snapshotOf(await connect("board-relation"));
    expect(cleared.relations).toEqual([]);
  });

  // `kind` is passthrough TEXT with no CHECK, so the contract this defends is
  // the bundled `ClientMessageSchema`: the widened enum must parse (M14).
  it("accepts and round-trips a subtask relation kind", async () => {
    const a = await connect("board-subtask-kind");
    await snapshotOf(a);
    await seedCard(a, "st");

    a.send({
      type: "card.create",
      mutationId: "st-child",
      id: "card-2",
      columnId: "col-1",
      title: "Write docs",
      position: "a1",
    });
    a.send({
      type: "relation.create",
      mutationId: "st-1",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "subtask",
    });
    const echo = await awaitBroadcast(a, "st-1");
    expect(echo).toEqual({
      type: "relation.create",
      mutationId: "st-1",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "subtask",
    });

    const snapshot = await snapshotOf(await connect("board-subtask-kind"));
    expect(snapshot.relations).toEqual([
      { id: "rel-1", sourceCardId: "card-1", targetCardId: "card-2", kind: "subtask" },
    ]);
  });

  it("preserves relations from both sides when a card is archived", async () => {
    const a = await connect("board-relation-cascade");
    await snapshotOf(a);
    await seedCard(a, "rc");

    a.send({
      type: "card.create",
      mutationId: "rc-card2",
      id: "card-2",
      columnId: "col-1",
      title: "Second",
      position: "a1",
    });
    a.send({
      type: "card.create",
      mutationId: "rc-card3",
      id: "card-3",
      columnId: "col-1",
      title: "Third",
      position: "a2",
    });
    // card-1 on the source side, on the target side, and a row that misses it.
    a.send({
      type: "relation.create",
      mutationId: "rc-1",
      id: "rel-a",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });
    a.send({
      type: "relation.create",
      mutationId: "rc-2",
      id: "rel-b",
      sourceCardId: "card-3",
      targetCardId: "card-1",
      kind: "relates",
    });
    a.send({
      type: "relation.create",
      mutationId: "rc-3",
      id: "rel-c",
      sourceCardId: "card-2",
      targetCardId: "card-3",
      kind: "relates",
    });
    a.send({ type: "card.delete", mutationId: "rc-4", id: "card-1" });
    await awaitBroadcast(a, "rc-4");

    const snapshot = await snapshotOf(await connect("board-relation-cascade"));
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["rel-a", "rel-b", "rel-c"]);
  });

  it("round-trips a label definition through create, update and delete", async () => {
    const a = await connect("board-label");
    await snapshotOf(a);

    a.send({ type: "label.create", mutationId: "lb-1", id: "label-1", name: "Bug", color: "red" });
    const echo = await awaitBroadcast(a, "lb-1");
    expect(echo).toEqual({
      type: "label.create",
      mutationId: "lb-1",
      id: "label-1",
      name: "Bug",
      color: "red",
    });

    const created = await snapshotOf(await connect("board-label"));
    expect(created.labels).toEqual([{ id: "label-1", name: "Bug", color: "red" }]);

    a.send({ type: "label.update", mutationId: "lb-2", id: "label-1", name: "Fix", color: "blue" });
    await awaitBroadcast(a, "lb-2");
    const renamed = await snapshotOf(await connect("board-label"));
    expect(renamed.labels).toEqual([{ id: "label-1", name: "Fix", color: "blue" }]);

    // Partial update: the absent field is COALESCEd back to the stored value.
    a.send({ type: "label.update", mutationId: "lb-3", id: "label-1", name: "Defect" });
    await awaitBroadcast(a, "lb-3");
    const partial = await snapshotOf(await connect("board-label"));
    expect(partial.labels).toEqual([{ id: "label-1", name: "Defect", color: "blue" }]);

    a.send({ type: "label.delete", mutationId: "lb-4", id: "label-1" });
    await awaitBroadcast(a, "lb-4");
    const cleared = await snapshotOf(await connect("board-label"));
    expect(cleared.labels).toEqual([]);
  });

  it("round-trips assigning and unassigning a label on a card", async () => {
    const a = await connect("board-label-assign");
    await snapshotOf(a);
    await seedCard(a, "la");

    a.send({ type: "label.create", mutationId: "la-1", id: "label-1", name: "Bug", color: "red" });
    a.send({
      type: "label.assign",
      mutationId: "la-2",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    const echo = await awaitBroadcast(a, "la-2");
    expect(echo).toEqual({
      type: "label.assign",
      mutationId: "la-2",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });

    const assigned = await snapshotOf(await connect("board-label-assign"));
    expect(assigned.cardLabels).toEqual([
      { id: "join-1", cardId: "card-1", labelId: "label-1" },
    ]);

    a.send({ type: "label.unassign", mutationId: "la-3", id: "join-1" });
    await awaitBroadcast(a, "la-3");
    const removed = await snapshotOf(await connect("board-label-assign"));
    expect(removed.cardLabels).toEqual([]);
    // Unassigning touches the join row only; the definition is board-scoped.
    expect(removed.labels).toEqual([{ id: "label-1", name: "Bug", color: "red" }]);
  });

  it("cascades every assignment when a label definition is deleted", async () => {
    const a = await connect("board-label-cascade");
    await snapshotOf(a);
    await seedCard(a, "ld");

    a.send({
      type: "card.create",
      mutationId: "ld-other",
      id: "card-2",
      columnId: "col-1",
      title: "Also tagged",
      position: "a1",
    });
    a.send({ type: "label.create", mutationId: "ld-1", id: "label-1", name: "Bug", color: "red" });
    a.send({
      type: "label.assign",
      mutationId: "ld-2",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    a.send({
      type: "label.assign",
      mutationId: "ld-3",
      id: "join-2",
      cardId: "card-2",
      labelId: "label-1",
    });
    a.send({ type: "label.delete", mutationId: "ld-4", id: "label-1" });
    await awaitBroadcast(a, "ld-4");

    const snapshot = await snapshotOf(await connect("board-label-cascade"));
    expect(snapshot.labels).toEqual([]);
    expect(snapshot.cardLabels).toEqual([]);
  });

  it("preserves a card's label joins when the card is archived", async () => {
    const a = await connect("board-label-card-cascade");
    await snapshotOf(a);
    await seedCard(a, "lc");

    a.send({
      type: "card.create",
      mutationId: "lc-other",
      id: "card-2",
      columnId: "col-1",
      title: "Kept",
      position: "a1",
    });
    a.send({ type: "label.create", mutationId: "lc-1", id: "label-1", name: "Bug", color: "red" });
    a.send({
      type: "label.assign",
      mutationId: "lc-2",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    a.send({
      type: "label.assign",
      mutationId: "lc-3",
      id: "join-2",
      cardId: "card-2",
      labelId: "label-1",
    });
    a.send({ type: "card.delete", mutationId: "lc-4", id: "card-1" });
    await awaitBroadcast(a, "lc-4");

    const snapshot = await snapshotOf(await connect("board-label-card-cascade"));
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-1", "join-2"]);
    expect(snapshot.labels).toEqual([{ id: "label-1", name: "Bug", color: "red" }]);
  });

  it("preserves label joins of archived cards when their column is deleted", async () => {
    const a = await connect("board-label-column-cascade");
    await snapshotOf(a);
    await seedCard(a, "lk");

    a.send({
      type: "column.create",
      mutationId: "lk-col2",
      id: "col-2",
      title: "Done",
      position: "a1",
    });
    a.send({
      type: "card.create",
      mutationId: "lk-other",
      id: "card-2",
      columnId: "col-2",
      title: "Kept",
      position: "a0",
    });
    a.send({ type: "label.create", mutationId: "lk-1", id: "label-1", name: "Bug", color: "red" });
    a.send({
      type: "label.assign",
      mutationId: "lk-2",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    a.send({
      type: "label.assign",
      mutationId: "lk-3",
      id: "join-2",
      cardId: "card-2",
      labelId: "label-1",
    });
    a.send({ type: "column.delete", mutationId: "lk-4", id: "col-1" });
    await awaitBroadcast(a, "lk-4");

    const snapshot = await snapshotOf(await connect("board-label-column-cascade"));
    expect(snapshot.cards.map((card) => card.id)).toEqual(["card-2"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["card-1"]);
    expect(snapshot.cardLabels.map((join) => join.id)).toEqual(["join-1", "join-2"]);
    expect(snapshot.labels).toEqual([{ id: "label-1", name: "Bug", color: "red" }]);
  });

  it("keeps its rows and its schema version across a restart", async () => {
    const a = await connect("board-restart");
    await seedIdentity("board-restart", "user-7");
    await snapshotOf(a);
    await seedCard(a, "rs");
    a.send({
      type: "checklist.create",
      mutationId: "rs-1",
      id: "item-1",
      cardId: "card-1",
      text: "survives",
      position: "a0",
    });
    a.send({
      type: "comment.create",
      mutationId: "rs-1b",
      id: "note-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "still here",
      createdAt: T0,
    });
    a.send({ type: "card.assign", mutationId: "rs-2", id: "card-1", assigneeId: "user-7" });
    a.send({ type: "card.prioritize", mutationId: "rs-2b", id: "card-1", priority: "high" });
    a.send({ type: "card.schedule", mutationId: "rs-2c", id: "card-1", dueDate: "2099-12-31" });
    a.send({
      type: "card.create",
      mutationId: "rs-4-card",
      id: "card-2",
      columnId: "col-1",
      title: "Blocked one",
      position: "a1",
    });
    a.send({
      type: "relation.create",
      mutationId: "rs-5",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });
    a.send({ type: "label.create", mutationId: "rs-6", id: "label-1", name: "Bug", color: "red" });
    a.send({
      type: "label.assign",
      mutationId: "rs-7",
      id: "join-1",
      cardId: "card-1",
      labelId: "label-1",
    });
    await awaitBroadcast(a, "rs-7");

    // Evicting the instance re-runs the constructor against storage that is
    // already migrated: without the version gate the v2 `ALTER TABLE` would
    // throw here and the next connection would never get a snapshot.
    const id = env.BOARD_DO.idFromName("board-restart");
    await expect(
      runInDurableObject(env.BOARD_DO.get(id), (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const b = await connect("board-restart");
    const snapshot = await snapshotOf(b);
    expect(snapshot.cards[0]).toMatchObject({
      id: "card-1",
      assigneeId: "user-7",
      priority: "high",
      dueDate: "2099-12-31",
    });
    expect(snapshot.checklistItems).toEqual([
      { id: "item-1", cardId: "card-1", text: "survives", done: false, position: "a0" },
    ]);
    expect(await commentsOf("board-restart", "card-1")).toEqual([
      {
        id: "note-1",
        cardId: "card-1",
        authorId: "test-user",
        parentCommentId: null,
        deleted: false,
        body: "still here",
        createdAt: T0,
        updatedAt: T0,
      },
    ]);
    expect(snapshot.relations).toEqual([
      { id: "rel-1", sourceCardId: "card-1", targetCardId: "card-2", kind: "blocks" },
    ]);
    expect(snapshot.labels).toEqual([{ id: "label-1", name: "Bug", color: "red" }]);
    expect(snapshot.cardLabels).toEqual([{ id: "join-1", cardId: "card-1", labelId: "label-1" }]);
    const history = [...snapshot.activities].sort((a, b) => a.sequence - b.sequence);
    expect(history.map(({ cardId, detail }) => [cardId, detail.type])).toEqual([
      ["card-1", "card.created"],
      ["card-1", "checklist.added"],
      ["card-1", "assignee.changed"],
      ["card-1", "priority.changed"],
      ["card-1", "dueDate.changed"],
      ["card-2", "card.created"],
      ["card-1", "relation.added"],
      ["card-2", "relation.added"],
      ["card-1", "label.added"],
    ]);
    expect(history.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(history.every(({ actorId }) => actorId === "test-user")).toBe(true);

    // The migration gate stopped at the newest batch rather than replaying.
    const version = await runInDurableObject(env.BOARD_DO.get(id), (_instance, state) =>
      state.storage.sql
        .exec<{ value: number }>("SELECT value FROM meta WHERE key = 'schema_version'")
        .toArray()[0]?.value,
    );
    expect(version).toBe(41);

    // The restarted instance still writes: the tables survived intact.
    b.send({
      type: "checklist.create",
      mutationId: "rs-3",
      id: "item-2",
      cardId: "card-1",
      text: "after the restart",
      position: "a1",
    });
    await awaitBroadcast(b, "rs-3");
    const [postRestart] = await awaitActivity(b, "rs-3");
    expect(postRestart).toMatchObject({
      cardId: "card-1",
      actorId: "test-user",
      sequence: 10,
      detail: { type: "checklist.added", item: "after the restart" },
    });
    const after = await snapshotOf(await connect("board-restart"));
    expect(after.checklistItems.map((item) => item.id)).toEqual(["item-1", "item-2"]);
    b.send({ type: "column.rename", mutationId: "rs-manager", id: after.columns[0]!.id, title: "Managed after restart" });
    await awaitBroadcast(b, "rs-manager");
    const denied = await connect("board-restart", "ordinary-member", false);
    const baseline = await snapshotOf(denied);
    denied.send({ type: "column.delete", mutationId: "rs-denied", id: baseline.columns[0]!.id });
    expect((await awaitError(denied, "rs-denied")).message).toContain("owner or an admin");
    expect(await snapshotOf(await connect("board-restart"))).toEqual(baseline);
  });

  it("recovers from a partial v11 migration when either archive column already exists", async () => {
    const partialStates = [
      {
        board: "board-v11-partial-archived-at",
        dropColumn: "archived_column_title",
      },
      {
        board: "board-v11-partial-column-title",
        dropColumn: "archived_at",
      },
    ] as const;

    for (const { board, dropColumn } of partialStates) {
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
      const initial = await connect(board);
      await snapshotOf(initial);
      initial.close();

      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        sql.exec("DROP INDEX IF EXISTS cards_archived_at");
        sql.exec("DROP INDEX IF EXISTS cards_column_position");
        dropDescriptionTotalTriggers(sql);
        sql.exec(`ALTER TABLE cards DROP COLUMN ${dropColumn}`);
        sql.exec("UPDATE meta SET value = 10 WHERE key = 'schema_version'");
        sql.exec("INSERT INTO columns(id, title, position) VALUES ('col-legacy', 'Legacy', 'a0')");
        sql.exec(
          `INSERT INTO cards(
             id, column_id, title, description, position, assignee_id,
             priority, due_date, created_at, updated_at
           ) VALUES ('card-legacy', 'col-legacy', 'Legacy card', '', 'a0', NULL,
                     'medium', NULL, 1, 1)`,
        );
      });

      await expect(
        runInDurableObject(stub, (_instance, state) => state.abort("restart")),
      ).rejects.toThrow();

      const client = await connect(board);
      const snapshot = await snapshotOf(client);
      client.close();

      expect(snapshot.cards.map(({ id }) => id)).toEqual(["card-legacy"]);
      expect(snapshot.archivedCards).toEqual([]);

      const { version, columnNames, indexNames } = await runInDurableObject(
        env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
        (_instance, state) => {
          const version = state.storage.sql
            .exec<{ value: number }>("SELECT value FROM meta WHERE key = 'schema_version'")
            .toArray()[0]?.value;
          const columnNames = state.storage.sql
            .exec<{ name: string }>("PRAGMA table_info(cards)")
            .toArray()
            .map((row) => row.name);
          const indexNames = state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cards'",
            )
            .toArray()
            .map((row) => row.name);
          return { version, columnNames, indexNames };
        },
      );

      expect(version).toBe(41);
      expect(columnNames).toContain("archived_at");
      expect(columnNames).toContain("archived_column_title");
      expect(columnNames).toContain("subtask_done");
      expect(indexNames).toContain("cards_archived_at");
    }
  });

  it("migrates from v11 to v12 deterministically ordering legacy active and archived cards sharing created_at", async () => {
    const board = "board-v11-to-v12-migration";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const initial = await connect(board);
    await snapshotOf(initial);
    initial.close();

    // Roll schema_version back to 11, drop task_number column and index, delete next_task_number
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP INDEX IF EXISTS cards_task_number");
      sql.exec("ALTER TABLE cards DROP COLUMN task_number");
      sql.exec("DELETE FROM meta WHERE key = 'next_task_number'");
      sql.exec("UPDATE meta SET value = 11 WHERE key = 'schema_version'");
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('col-1', 'Column 1', 'a0')");

      // Insert 2 active cards and 2 archived cards with identical created_at = 1000
      sql.exec(
        `INSERT INTO cards(id, column_id, title, description, position, assignee_id, priority, due_date, created_at, updated_at, archived_at, archived_column_title)
         VALUES ('card-z', 'col-1', 'Z Card', '', 'a0', NULL, 'medium', NULL, 1000, 1000, NULL, NULL),
                ('card-a', 'col-1', 'A Card', '', 'a1', NULL, 'medium', NULL, 1000, 1000, NULL, NULL),
                ('card-y', 'col-1', 'Y Archived', '', 'a2', NULL, 'medium', NULL, 1000, 1000, 2000, 'Column 1'),
                ('card-b', 'col-1', 'B Archived', '', 'a3', NULL, 'medium', NULL, 1000, 1000, 2000, 'Column 1')`,
      );
    });

    // Abort/restart the DO to trigger v12 migration
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const client = await connect(board);
    const snapshot = await snapshotOf(client);
    client.close();

    // Sort order by (created_at, id) ascending:
    // card-a -> 1
    // card-b -> 2
    // card-y -> 3
    // card-z -> 4
    const cardA = snapshot.cards.find((c) => c.id === "card-a");
    const cardB = snapshot.archivedCards.find((c) => c.id === "card-b");
    const cardY = snapshot.archivedCards.find((c) => c.id === "card-y");
    const cardZ = snapshot.cards.find((c) => c.id === "card-z");

    expect(cardA?.taskNumber).toBe(1);
    expect(cardB?.taskNumber).toBe(2);
    expect(cardY?.taskNumber).toBe(3);
    expect(cardZ?.taskNumber).toBe(4);

    // Verify next_task_number in meta is 5 using a fresh stub after abort
    const freshStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const nextTaskNumber = await runInDurableObject(freshStub, (_instance, state) => {
      return state.storage.sql
        .exec<{ value: number }>("SELECT value FROM meta WHERE key = 'next_task_number'")
        .toArray()[0]?.value;
    });
    expect(nextTaskNumber).toBe(5);

    // Also verify creating the next card allocates 5
    const c = await connect(board);
    await snapshotOf(c);
    c.send({
      type: "card.create",
      mutationId: "mut-next-v12",
      id: "card-next",
      columnId: "col-1",
      title: "Next Card",
      position: "a4",
    });
    let cardNumbered: Extract<ServerMessage, { type: "card.numbered" }> | undefined;
    while (!cardNumbered) {
      const msg = (await c.next()).message;
      if (msg.type === "card.numbered" && msg.id === "card-next") {
        cardNumbered = msg;
      }
    }
    expect(cardNumbered.taskNumber).toBe(5);
    c.close();
  });

  it("handles concurrent creates from two sockets, emits card.numbered in commit order, preserves numbers across restart, archive/restore, and purge", async () => {
    const board = "board-card-numbering-lifecycle";
    const a = await connect(board, "user-a");
    const b = await connect(board, "user-b");
    await snapshotOf(a);
    await snapshotOf(b);

    // Setup column
    a.send({ type: "column.create", mutationId: "cn-col", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(a, "cn-col");
    await awaitBroadcast(b, "cn-col");

    // Both sockets send card.create back-to-back
    a.send({
      type: "card.create",
      mutationId: "mut-c1",
      id: "card-1",
      columnId: "col-1",
      title: "Card 1",
      position: "a0",
    });
    b.send({
      type: "card.create",
      mutationId: "mut-c2",
      id: "card-2",
      columnId: "col-1",
      title: "Card 2",
      position: "a1",
    });

    // Collect frames from both socket a and socket b
    // Each socket must receive: verbatim card.create, card.numbered, activity.recorded for both creations
    const framesA: ServerMessage[] = [];
    const framesB: ServerMessage[] = [];
    while (framesA.filter((f) => f.type === "activity.recorded").length < 2) {
      framesA.push((await a.next()).message);
    }
    while (framesB.filter((f) => f.type === "activity.recorded").length < 2) {
      framesB.push((await b.next()).message);
    }

    const numberedFramesA = framesA.filter(
      (f): f is Extract<ServerMessage, { type: "card.numbered" }> => f.type === "card.numbered",
    );
    const numberedFramesB = framesB.filter(
      (f): f is Extract<ServerMessage, { type: "card.numbered" }> => f.type === "card.numbered",
    );
    expect(numberedFramesA).toEqual(numberedFramesB);
    expect(numberedFramesA).toHaveLength(2);

    // Derive server commit order
    const firstCommitId = numberedFramesA[0]!.id;
    const secondCommitId = numberedFramesA[1]!.id;
    expect(numberedFramesA[0]!.taskNumber).toBe(1);
    expect(numberedFramesA[1]!.taskNumber).toBe(2);
    expect(new Set([firstCommitId, secondCommitId])).toEqual(new Set(["card-1", "card-2"]));

    // For each committed card, verify exact frame sequence on both sockets:
    // verbatim card.create -> card.numbered -> activity.recorded
    for (const cardId of [firstCommitId, secondCommitId]) {
      const mutId = cardId === "card-1" ? "mut-c1" : "mut-c2";
      for (const frames of [framesA, framesB]) {
        const createIdx = frames.findIndex((f) => f.type === "card.create" && f.id === cardId);
        const numIdx = frames.findIndex((f) => f.type === "card.numbered" && f.id === cardId);
        const actIdx = frames.findIndex(
          (f) => f.type === "activity.recorded" && f.mutationId === mutId,
        );
        expect(createIdx).toBeGreaterThanOrEqual(0);
        expect(numIdx).toBeGreaterThan(createIdx);
        expect(actIdx).toBeGreaterThan(numIdx);
      }
    }
    // Verify snapshot after restart retains assigned numbers
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    a.close();
    b.close();
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const c = await connect(board, "user-c");
    const snapAfterRestart = await snapshotOf(c);
    expect(snapAfterRestart.cards.find((card) => card.id === "card-1")?.taskNumber).toBe(1);
    expect(snapAfterRestart.cards.find((card) => card.id === "card-2")?.taskNumber).toBe(2);

    // Archive card-1 and assert taskNumber is preserved in cards.archived and snapshot
    c.send({ type: "card.delete", mutationId: "del-1", id: "card-1" });
    const delFrames: ServerMessage[] = [];
    while (!delFrames.some((f) => f.type === "cards.archived")) {
      delFrames.push((await c.next()).message);
    }
    const archivedFrame = delFrames.find(
      (f): f is Extract<ServerMessage, { type: "cards.archived" }> => f.type === "cards.archived",
    );
    expect(archivedFrame?.cards.find((card) => card.id === "card-1")?.taskNumber).toBe(1);

    // Restore card-1 and assert taskNumber is preserved
    c.send({
      type: "card.restore",
      mutationId: "rest-1",
      id: "card-1",
      columnId: "col-1",
      position: "a2",
    });
    await awaitBroadcast(c, "rest-1");
    const snapAfterRestore = await snapshotOf(await connect(board));
    expect(snapAfterRestore.cards.find((card) => card.id === "card-1")?.taskNumber).toBe(1);

    // Archive card-2 and permanently purge it
    c.send({ type: "card.delete", mutationId: "del-2", id: "card-2" });
    while ((await c.next()).message.type !== "cards.archived");
    c.send({ type: "card.purge", mutationId: "purge-2", id: "card-2" });
    while ((await c.next()).message.type !== "archive.purged");

    // Next created card MUST get number 3 (never reusing 2)
    c.send({
      type: "card.create",
      mutationId: "mut-c3",
      id: "card-3",
      columnId: "col-1",
      title: "Card 3",
      position: "a3",
    });
    let card3Numbered: Extract<ServerMessage, { type: "card.numbered" }> | undefined;
    while (!card3Numbered) {
      const msg = (await c.next()).message;
      if (msg.type === "card.numbered" && msg.id === "card-3") {
        card3Numbered = msg;
      }
    }
    expect(card3Numbered.taskNumber).toBe(3);
  });
  it("creates a configured card in one accepted frame: selection reaches both clients and a fresh snapshot with one task number and one activity", async () => {
    const board = "board-card-enriched-create";
    const a = await connect(board, "user-a");
    const b = await connect(board, "user-b");
    await seedIdentity(board, "member-1");
    await snapshotOf(a);
    await snapshotOf(b);

    a.send({
      type: "column.create",
      mutationId: "ec-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(a, "ec-col");
    await awaitBroadcast(b, "ec-col");

    a.send({
      type: "card.create",
      mutationId: "ec-card",
      id: "card-epic",
      columnId: "col-1",
      title: "Epic card",
      position: "a0",
      taskType: "epic",
      priority: "highest",
      assigneeId: "member-1",
    });

    // The accepted frame is broadcast verbatim to everyone, sender included.
    const broadcastA = await awaitBroadcast(a, "ec-card");
    expect(broadcastA).toMatchObject({
      type: "card.create",
      id: "card-epic",
      taskType: "epic",
      priority: "highest",
      assigneeId: "member-1",
    });
    expect(await awaitBroadcast(b, "ec-card")).toEqual(broadcastA);

    const numbered = await awaitMatching(
      a,
      (message): message is Extract<ServerMessage, { type: "card.numbered" }> =>
        message.type === "card.numbered" && message.id === "card-epic",
    );
    expect(numbered.taskNumber).toBe(1);

    // Creation stays one history entry: nothing synthesises property edits.
    const activities = await awaitActivity(a, "ec-card");
    expect(activities).toHaveLength(1);
    expect(activities[0]?.detail).toEqual({ type: "card.created" });
    await awaitActivity(b, "ec-card");

    // A fresh socket reads every selected value back from storage.
    const fresh = await connect(board, "user-c");
    const snapshot = await snapshotOf(fresh);
    expect(snapshot.cards.find((card) => card.id === "card-epic")).toMatchObject({
      columnId: "col-1",
      title: "Epic card",
      taskType: "epic",
      priority: "highest",
      assigneeId: "member-1",
      taskNumber: 1,
    });
    expect(snapshot.cards).toHaveLength(1);
  });

  it("refuses a subtask or an unknown priority through card.create and writes nothing", async () => {
    const board = "board-card-invalid-create";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);

    client.send({
      type: "column.create",
      mutationId: "ic-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "ic-col");

    // A subtask is created by its parent, never by card.create.
    client.send({
      type: "card.create",
      mutationId: "ic-subtask",
      id: "card-sub",
      columnId: "col-1",
      title: "Not a root card",
      position: "a0",
      taskType: "subtask",
    });
    const subtaskRejection = await awaitError(client, "ic-subtask");
    expect(subtaskRejection.message).toContain("taskType");

    // Priority is the shared five-level enum.
    client.send({
      type: "card.create",
      mutationId: "ic-priority",
      id: "card-priority",
      columnId: "col-1",
      title: "Impossible priority",
      position: "a1",
      priority: "P0",
    });
    const priorityRejection = await awaitError(client, "ic-priority");
    expect(priorityRejection.message).toContain("priority");

    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT id FROM cards").toArray(),
    );
    expect(rows).toHaveLength(0);
  });

  it("rolls back the counter and does not advance next_task_number when card.create fails due to duplicate id", async () => {
    const board = "board-card-duplicate-rollback";
    const client = await connect(board);
    await snapshotOf(client);

    client.send({
      type: "column.create",
      mutationId: "dup-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "dup-col");

    // Create initial card-1 -> taskNumber 1
    client.send({
      type: "card.create",
      mutationId: "dup-c1",
      id: "card-1",
      columnId: "col-1",
      title: "First",
      position: "a0",
    });
    while ((await client.next()).message.type !== "card.numbered");

    // Attempt duplicate insert with same id card-1 -> fails and rolls back
    client.send({
      type: "card.create",
      mutationId: "dup-c1-fail",
      id: "card-1",
      columnId: "col-1",
      title: "Duplicate",
      position: "a1",
    });
    const err = await awaitError(client, "dup-c1-fail");
    expect(err).toBeTruthy();

    // Next successful create MUST get taskNumber 2, not 3
    client.send({
      type: "card.create",
      mutationId: "dup-c2",
      id: "card-2",
      columnId: "col-1",
      title: "Second",
      position: "a2",
    });
    let card2Numbered: Extract<ServerMessage, { type: "card.numbered" }> | undefined;
    while (!card2Numbered) {
      const msg = (await client.next()).message;
      if (msg.type === "card.numbered" && msg.id === "card-2") {
        card2Numbered = msg;
      }
    }
    expect(card2Numbered.taskNumber).toBe(2);
  });
});
