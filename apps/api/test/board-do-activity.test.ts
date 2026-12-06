import { type ClientMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  T0,
  closeOpenClients,
  seedIdentity,
  connect,
  stageAttachment,
  dropDescriptionTotalTriggers,
  snapshotOf,
  awaitBroadcast,
  awaitActivity,
  awaitError,
  seedCard,
  sendWithActivity,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO activity", () => {
  it("records card and compact-field changes with actor and before/after values", async () => {
    const board = "board-activity-card";
    const actorId = "actor-card";
    const a = await connect(board, actorId);
    await seedIdentity(board, "user-a");
    await seedIdentity(board, "user-b");
    await snapshotOf(a);

    a.send({
      type: "column.create",
      mutationId: "activity-column-1",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    a.send({
      type: "column.create",
      mutationId: "activity-column-2",
      id: "col-2",
      title: "Doing",
      position: "a1",
    });
    await awaitBroadcast(a, "activity-column-2");

    const [created] = await sendWithActivity(a, {
      type: "card.create",
      mutationId: "activity-card-create",
      id: "card-1",
      columnId: "col-1",
      title: "Start",
      position: "a0",
    });
    expect(created).toMatchObject({
      cardId: "card-1",
      actorId,
      detail: { type: "card.created" },
    });
    expect(created?.sequence).toBeGreaterThan(0);
    expect(typeof created?.createdAt).toBe("number");

    const updated = await sendWithActivity(a, {
      type: "card.update",
      mutationId: "activity-card-update",
      id: "card-1",
      title: "Renamed",
      description: "new body",
    });
    expect(updated.map(({ detail }) => detail)).toEqual([
      { type: "card.renamed", before: "Start", after: "Renamed" },
      { type: "description.updated" },
    ]);

    expect(
      (
        await sendWithActivity(a, {
          type: "card.move",
          mutationId: "activity-card-move",
          id: "card-1",
          columnId: "col-2",
          position: "a1",
        })
      )[0]?.detail,
    ).toEqual({ type: "card.moved", fromColumn: "Todo", toColumn: "Doing" });
    expect(
      (
        await sendWithActivity(a, {
          type: "card.move",
          mutationId: "activity-card-reorder",
          id: "card-1",
          columnId: "col-2",
          position: "a2",
        })
      )[0]?.detail,
    ).toEqual({ type: "card.reordered", column: "Doing" });

    expect(
      (
        await sendWithActivity(a, {
          type: "card.assign",
          mutationId: "activity-card-assign",
          id: "card-1",
          assigneeId: "user-a",
        })
      )[0]?.detail,
    ).toEqual({ type: "assignee.changed", beforeId: null, afterId: "user-a" });
    expect(
      (
        await sendWithActivity(a, {
          type: "card.assign",
          mutationId: "activity-card-reassign",
          id: "card-1",
          assigneeId: "user-b",
        })
      )[0]?.detail,
    ).toEqual({ type: "assignee.changed", beforeId: "user-a", afterId: "user-b" });
    expect(
      (
        await sendWithActivity(a, {
          type: "card.assign",
          mutationId: "activity-card-unassign",
          id: "card-1",
          assigneeId: null,
        })
      )[0]?.detail,
    ).toEqual({ type: "assignee.changed", beforeId: "user-b", afterId: null });

    expect(
      (
        await sendWithActivity(a, {
          type: "card.prioritize",
          mutationId: "activity-card-priority",
          id: "card-1",
          priority: "high",
        })
      )[0]?.detail,
    ).toEqual({ type: "priority.changed", before: "medium", after: "high" });

    expect(
      (
        await sendWithActivity(a, {
          type: "card.schedule",
          mutationId: "activity-card-date-set",
          id: "card-1",
          dueDate: "2099-01-01",
        })
      )[0]?.detail,
    ).toEqual({ type: "dueDate.changed", before: null, after: "2099-01-01" });
    expect(
      (
        await sendWithActivity(a, {
          type: "card.schedule",
          mutationId: "activity-card-date-change",
          id: "card-1",
          dueDate: "2099-02-02",
        })
      )[0]?.detail,
    ).toEqual({
      type: "dueDate.changed",
      before: "2099-01-01",
      after: "2099-02-02",
    });
    expect(
      (
        await sendWithActivity(a, {
          type: "card.schedule",
          mutationId: "activity-card-date-remove",
          id: "card-1",
          dueDate: null,
        })
      )[0]?.detail,
    ).toEqual({ type: "dueDate.changed", before: "2099-02-02", after: null });

    const persisted = (await snapshotOf(await connect(board))).activities.filter(
      (activity) => activity.cardId === "card-1",
    );
    const sequences = persisted.map(({ sequence }) => sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(persisted.every((activity) => activity.actorId === actorId)).toBe(true);
  });

  it("records checklist, attachment, and comment changes without duplicating comment creation", async () => {
    const board = "board-activity-children";
    const a = await connect(board, "actor-children");
    await snapshotOf(a);
    await seedCard(a, "activity-children");
    await awaitActivity(a, "activity-children-card");

    expect(
      (
        await sendWithActivity(a, {
          type: "checklist.create",
          mutationId: "activity-checklist-create",
          id: "item-1",
          cardId: "card-1",
          text: "Draft",
          position: "a0",
        })
      )[0]?.detail,
    ).toEqual({ type: "checklist.added", item: "Draft" });

    expect(
      (
        await sendWithActivity(a, {
          type: "checklist.update",
          mutationId: "activity-checklist-update",
          id: "item-1",
          text: "Final",
          done: true,
        })
      ).map(({ detail }) => detail),
    ).toEqual([
      { type: "checklist.renamed", before: "Draft", after: "Final" },
      { type: "checklist.completed", item: "Final" },
    ]);
    expect(
      (
        await sendWithActivity(a, {
          type: "checklist.update",
          mutationId: "activity-checklist-reopen",
          id: "item-1",
          done: false,
        })
      )[0]?.detail,
    ).toEqual({ type: "checklist.reopened", item: "Final" });
    expect(
      (
        await sendWithActivity(a, {
          type: "checklist.delete",
          mutationId: "activity-checklist-delete",
          id: "item-1",
        })
      )[0]?.detail,
    ).toEqual({ type: "checklist.deleted", item: "Final" });

    const actAttId = crypto.randomUUID();
    await stageAttachment(board, actAttId);
    expect(
      (
        await sendWithActivity(a, {
          type: "attachment.create",
          mutationId: "activity-attachment-create",
          id: actAttId,
          cardId: "card-1",
          fileName: "brief.pdf",
          contentType: "application/pdf",
          size: 42,
        })
      )[0]?.detail,
    ).toEqual({ type: "attachment.added", fileName: "brief.pdf" });
    expect(
      (
        await sendWithActivity(a, {
          type: "attachment.delete",
          mutationId: "activity-attachment-delete",
          id: actAttId,
        })
      )[0]?.detail,
    ).toEqual({ type: "attachment.deleted", fileName: "brief.pdf" });

    const commentCreate: ClientMessage = {
      type: "comment.create",
      mutationId: "activity-comment-create",
      id: "comment-1",
      cardId: "card-1",
      authorId: "actor-children",
      parentCommentId: null,
      body: "Original",
      createdAt: T0,
    };
    a.send(commentCreate);
    expect(await awaitBroadcast(a, commentCreate.mutationId)).toEqual(commentCreate);
    expect(
      (
        await sendWithActivity(a, {
          type: "comment.update",
          mutationId: "activity-comment-update",
          id: "comment-1",
          cardId: "card-1",
          body: "Edited",
          updatedAt: T0 + 1,
        })
      )[0]?.detail,
    ).toEqual({ type: "comment.edited" });
    expect(
      (
        await sendWithActivity(a, {
          type: "comment.delete",
          mutationId: "activity-comment-delete",
          id: "comment-1",
          cardId: "card-1",
        })
      )[0]?.detail,
    ).toEqual({ type: "comment.deleted" });

    const detailTypes = (await snapshotOf(await connect(board))).activities.map(
      ({ detail }) => detail.type,
    );
    expect(detailTypes).not.toContain("comment.created");
    expect(detailTypes).toContain("comment.edited");
    expect(detailTypes).toContain("comment.deleted");
  });
});

describe("BoardDO activity edge cases", () => {
  it("deduplicates label activity and fans definition deletion out per card", async () => {
    const board = "board-activity-labels";
    const a = await connect(board, "actor-labels");
    await snapshotOf(a);
    await seedCard(a, "activity-labels");
    await awaitActivity(a, "activity-labels-card");
    await sendWithActivity(a, {
      type: "card.create",
      mutationId: "activity-label-card-2",
      id: "card-2",
      columnId: "col-1",
      title: "Second",
      position: "a1",
    });

    const createLabel: ClientMessage = {
      type: "label.create",
      mutationId: "activity-label-create",
      id: "label-1",
      name: "Bug",
      color: "red",
    };
    a.send(createLabel);
    await awaitBroadcast(a, createLabel.mutationId);

    expect(
      (
        await sendWithActivity(a, {
          type: "label.assign",
          mutationId: "activity-label-assign-1",
          id: "join-1",
          cardId: "card-1",
          labelId: "label-1",
        })
      )[0]?.detail,
    ).toEqual({ type: "label.added", label: "Bug" });

    a.send({
      type: "label.assign",
      mutationId: "activity-label-duplicate",
      id: "join-2",
      cardId: "card-1",
      labelId: "label-1",
    });
    await awaitBroadcast(a, "activity-label-duplicate");
    a.send({ type: "label.unassign", mutationId: "activity-label-unassign-one", id: "join-1" });
    await awaitBroadcast(a, "activity-label-unassign-one");
    expect(
      (
        await sendWithActivity(a, {
          type: "label.unassign",
          mutationId: "activity-label-unassign-last",
          id: "join-2",
        })
      )[0]?.detail,
    ).toEqual({ type: "label.removed", label: "Bug" });

    await sendWithActivity(a, {
      type: "label.assign",
      mutationId: "activity-label-reassign",
      id: "join-3",
      cardId: "card-1",
      labelId: "label-1",
    });
    a.send({
      type: "label.assign",
      mutationId: "activity-label-reassign-duplicate",
      id: "join-4",
      cardId: "card-1",
      labelId: "label-1",
    });
    await awaitBroadcast(a, "activity-label-reassign-duplicate");
    await sendWithActivity(a, {
      type: "label.assign",
      mutationId: "activity-label-assign-card-2",
      id: "join-5",
      cardId: "card-2",
      labelId: "label-1",
    });

    const removed = await sendWithActivity(a, {
      type: "label.delete",
      mutationId: "activity-label-delete",
      id: "label-1",
    });
    expect(removed.map(({ cardId, detail }) => ({ cardId, detail }))).toEqual([
      { cardId: "card-1", detail: { type: "label.removed", label: "Bug" } },
      { cardId: "card-2", detail: { type: "label.removed", label: "Bug" } },
    ]);

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cardLabels).toEqual([]);
    const labelHistory = snapshot.activities.filter((activity) =>
      activity.detail.type.startsWith("label."),
    );
    expect(labelHistory).toHaveLength(6);
  });

  it("records both relation sides, every kind, and deleted-card placeholders", async () => {
    const board = "board-activity-relations";
    const a = await connect(board, "actor-relations");
    await snapshotOf(a);
    await seedCard(a, "activity-relations");
    await awaitActivity(a, "activity-relations-card");
    await sendWithActivity(a, {
      type: "card.create",
      mutationId: "activity-relation-card-2",
      id: "card-2",
      columnId: "col-1",
      title: "Other card",
      position: "a1",
    });

    for (const kind of ["relates", "blocks", "subtask"] as const) {
      const id = `relation-${kind}`;
      const added = await sendWithActivity(a, {
        type: "relation.create",
        mutationId: `activity-relation-add-${kind}`,
        id,
        sourceCardId: "card-1",
        targetCardId: "card-2",
        kind,
      });
      expect(added.map(({ cardId, detail }) => ({ cardId, detail }))).toEqual([
        {
          cardId: "card-1",
          detail: {
            type: "relation.added",
            relationKind: kind,
            side: "source",
            otherCardTitle: "Other card",
          },
        },
        {
          cardId: "card-2",
          detail: {
            type: "relation.added",
            relationKind: kind,
            side: "target",
            otherCardTitle: "Ship M7",
          },
        },
      ]);

      const removed = await sendWithActivity(a, {
        type: "relation.delete",
        mutationId: `activity-relation-remove-${kind}`,
        id,
      });
      expect(removed.map(({ cardId, detail }) => ({ cardId, detail }))).toEqual([
        {
          cardId: "card-1",
          detail: {
            type: "relation.removed",
            relationKind: kind,
            side: "source",
            otherCardTitle: "Other card",
          },
        },
        {
          cardId: "card-2",
          detail: {
            type: "relation.removed",
            relationKind: kind,
            side: "target",
            otherCardTitle: "Ship M7",
          },
        },
      ]);
    }

    // A relation to a card that is gone is refused, so it cannot be created; a board written
    // before that rule can still hold one, which the removal below reads as a placeholder.
    a.send({
      type: "relation.create",
      mutationId: "activity-relation-missing-add",
      id: "relation-missing",
      sourceCardId: "card-1",
      targetCardId: "deleted-card",
      kind: "blocks",
    });
    expect((await awaitError(a, "activity-relation-missing-add")).message).toBe("card is unavailable");
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('relation-missing', 'card-1', 'deleted-card', 'blocks')",
      );
    });
    expect(
      (
        await sendWithActivity(a, {
          type: "relation.delete",
          mutationId: "activity-relation-missing-remove",
          id: "relation-missing",
        })
      ).map(({ cardId, detail }) => ({ cardId, detail })),
    ).toEqual([
      {
        cardId: "card-1",
        detail: {
          type: "relation.removed",
          relationKind: "blocks",
          side: "source",
          otherCardTitle: "(deleted card)",
        },
      },
    ]);

    a.send({
      type: "relation.create",
      mutationId: "activity-relation-both-missing",
      id: "relation-orphan",
      sourceCardId: "missing-source",
      targetCardId: "missing-target",
      kind: "relates",
    });
    await awaitError(a, "activity-relation-both-missing");
    const relationHistory = (await snapshotOf(await connect(board))).activities.filter(
      (activity) => activity.detail.type.startsWith("relation."),
    );
    expect(relationHistory).toHaveLength(13);
  });

  it("suppresses same-value, missing-row, and board-definition history", async () => {
    const board = "board-activity-noops";
    const a = await connect(board, "actor-noops");
    await snapshotOf(a);
    await seedCard(a, "activity-noops");
    await awaitActivity(a, "activity-noops-card");
    const noHistory: ClientMessage[] = [
      {
        type: "card.update",
        mutationId: "noop-card-update",
        id: "card-1",
        title: "Ship M7",
        description: "",
      },
      {
        type: "card.move",
        mutationId: "noop-card-move",
        id: "card-1",
        columnId: "col-1",
        position: "a0",
      },
      {
        type: "card.assign",
        mutationId: "noop-card-assign",
        id: "card-1",
        assigneeId: null,
      },
      {
        type: "card.prioritize",
        mutationId: "noop-card-priority",
        id: "card-1",
        priority: "medium",
      },
      {
        type: "card.schedule",
        mutationId: "noop-card-date",
        id: "card-1",
        dueDate: null,
      },
      {
        type: "card.update",
        mutationId: "missing-card-update",
        id: "missing-card",
        title: "Missing",
      },
      {
        type: "card.move",
        mutationId: "missing-card-move",
        id: "missing-card",
        columnId: "missing-column",
        position: "a0",
      },
      {
        type: "checklist.update",
        mutationId: "missing-checklist-update",
        id: "missing-item",
        done: true,
      },
      {
        type: "checklist.delete",
        mutationId: "missing-checklist-delete",
        id: "other-missing-item",
      },
      {
        type: "attachment.delete",
        mutationId: "missing-attachment-delete",
        id: "missing-attachment",
      },
      {
        type: "comment.update",
        mutationId: "missing-comment-update",
        id: "missing-comment",
        cardId: "card-1",
        body: "Missing",
        updatedAt: T0,
      },
      {
        type: "column.create",
        mutationId: "definition-column-create",
        id: "definition-column",
        title: "Definition",
        position: "a9",
      },
      {
        type: "column.rename",
        mutationId: "definition-column-rename",
        id: "definition-column",
        title: "Renamed definition",
      },
      {
        type: "column.delete",
        mutationId: "definition-column-delete",
        id: "definition-column",
      },
      {
        type: "label.create",
        mutationId: "definition-label-create",
        id: "label-noop",
        name: "No history",
        color: "blue",
      },
      {
        type: "label.update",
        mutationId: "definition-label-update",
        id: "label-noop",
        name: "Still no history",
      },
      {
        type: "label.unassign",
        mutationId: "missing-label-unassign",
        id: "missing-join",
      },
      {
        type: "label.delete",
        mutationId: "definition-label-delete",
        id: "label-noop",
      },
      {
        type: "relation.delete",
        mutationId: "missing-relation-delete",
        id: "missing-relation",
      },
      {
        type: "card.delete",
        mutationId: "missing-card-delete",
        id: "other-missing-card",
      },
    ];
    for (const message of noHistory) {
      a.send(message);
      await awaitBroadcast(a, message.mutationId);
    }

    // Deleting a comment that is not there is refused, not broadcast (ADR 0078); it still logs nothing.
    a.send({ type: "comment.delete", mutationId: "missing-comment-delete", id: "other-missing-comment", cardId: "card-1" });
    expect((await awaitError(a, "missing-comment-delete")).message).toBe("Comment is already deleted.");

    // A child row for a card that is gone is refused outright, never accepted as an orphan.
    const orphans: ClientMessage[] = [
      { type: "checklist.create", mutationId: "missing-checklist-card", id: "orphan-item", cardId: "missing-card", text: "Orphan", position: "a0" },
      { type: "label.assign", mutationId: "missing-label-card", id: "orphan-join", cardId: "missing-card", labelId: "label-noop" },
      { type: "relation.create", mutationId: "missing-relation-cards", id: "orphan-relation", sourceCardId: "missing-source", targetCardId: "missing-target", kind: "relates" },
    ];
    for (const message of orphans) {
      a.send(message);
      expect((await awaitError(a, message.mutationId)).message).toBe("card is unavailable");
    }

    a.send({
      type: "card.create",
      mutationId: "duplicate-card-create",
      id: "card-1",
      columnId: "col-1",
      title: "Duplicate",
      position: "a1",
    });
    await awaitError(a, "duplicate-card-create");

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.activities.map(({ detail }) => detail)).toEqual([{ type: "card.created" }]);
    expect(snapshot.cards.find((card) => card.id === "card-1")?.title).toBe("Ship M7");
    expect([snapshot.checklistItems, snapshot.cardLabels, snapshot.relations]).toEqual([[], [], []]);
  });

  it("preserves activity when card or column deletion archives a card", async () => {
    const board = "board-activity-cascade";
    const a = await connect(board, "actor-cascade");
    await snapshotOf(a);
    for (const [id, position] of [
      ["col-1", "a0"],
      ["col-2", "a1"],
      ["col-3", "a2"],
    ] as const) {
      a.send({
        type: "column.create",
        mutationId: `activity-cascade-${id}`,
        id,
        title: id,
        position,
      });
      await awaitBroadcast(a, `activity-cascade-${id}`);
    }

    for (const [id, columnId, position] of [
      ["card-1", "col-1", "a0"],
      ["card-2", "col-2", "a0"],
      ["card-3", "col-3", "a0"],
    ] as const) {
      await sendWithActivity(a, {
        type: "card.create",
        mutationId: `activity-cascade-create-${id}`,
        id,
        columnId,
        title: id,
        position,
      });
      await sendWithActivity(a, {
        type: "card.prioritize",
        mutationId: `activity-cascade-priority-${id}`,
        id,
        priority: "high",
      });
    }

    a.send({ type: "card.delete", mutationId: "activity-cascade-card-delete", id: "card-1" });
    await awaitBroadcast(a, "activity-cascade-card-delete");
    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map(({ id }) => id)).toEqual(["card-2", "card-3"]);
    expect(snapshot.archivedCards.map(({ id }) => id)).toEqual(["card-1"]);
    expect(snapshot.activities.map(({ cardId }) => cardId)).toEqual([
      "card-1",
      "card-1",
      "card-2",
      "card-2",
      "card-3",
      "card-3",
    ]);
    a.send({ type: "column.delete", mutationId: "activity-cascade-column-delete", id: "col-2" });
    await awaitBroadcast(a, "activity-cascade-column-delete");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map(({ id }) => id)).toEqual(["card-3"]);
    expect(snapshot.archivedCards.map(({ id }) => id).sort()).toEqual(["card-1", "card-2"]);
    expect(snapshot.activities.map(({ cardId }) => cardId)).toEqual([
      "card-1",
      "card-1",
      "card-2",
      "card-2",
      "card-3",
      "card-3",
    ]);
  });

  it("migrates v9 boards without synthesizing legacy activity", async () => {
    const board = "board-activity-v9";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const initial = await connect(board);
    await snapshotOf(initial);
    initial.close();

    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE activities");
      sql.exec("DROP INDEX IF EXISTS cards_archived_at");
      sql.exec("DROP INDEX IF EXISTS cards_column_position");
      dropDescriptionTotalTriggers(sql);
      sql.exec("ALTER TABLE cards DROP COLUMN archived_at");
      sql.exec("ALTER TABLE cards DROP COLUMN archived_column_title");
      sql.exec("UPDATE meta SET value = 9 WHERE key = 'schema_version'");
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('legacy-column', 'Legacy', 'a0')");
      sql.exec(
        `INSERT INTO cards(
           id, column_id, title, description, position, assignee_id,
           priority, due_date, created_at, updated_at
         ) VALUES ('legacy-card', 'legacy-column', 'Legacy card', '', 'a0', NULL,
                   'medium', NULL, 1, 1)`,
      );
    });
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map(({ id }) => id)).toEqual(["legacy-card"]);
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.activities).toEqual([]);
    const version = await runInDurableObject(
      env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
      (_instance, state) =>
      state.storage.sql
        .exec<{ value: number }>("SELECT value FROM meta WHERE key = 'schema_version'")
          .toArray()[0]?.value,
    );
    expect(version).toBe(41);
  });

  it("reads one column's cards in order from an index, not every card on the board (schema v39)", async () => {
    const plan = await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(crypto.randomUUID())), (_instance, state) =>
      state.storage.sql
        .exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id, position FROM cards WHERE archived_at IS NULL AND column_id = ? ORDER BY position, id", "col")
        .toArray()
        .map((row) => row.detail)
        .join("\n"),
    );
    expect(plan).toContain("cards_column_position");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});
