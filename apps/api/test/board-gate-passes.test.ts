import { ClientMessageSchema, type ClientMessage } from "@foxban/shared";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { attachmentObjectKey } from "../src/attachment-lifecycle";
import { runMutation } from "../src/board-mutations";
import {
  BOARD_ROW_LIMITS,
  MutationRefusal,
  ROW_LIMIT_REFUSALS,
  checkMutation,
  isCardActive,
  type MutationContext,
} from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * The socket's early gate pass leaves the size and row bounds to the transaction's pass,
 * activity drafts do not check a card that `apply` refuses anyway, and one read says whether a card is active.
 */
const context: MutationContext = { actorId: "a19-user", boardId: "a19-board", canManageColumns: true };
const count = (sql: SqlStorage, table: string) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;

describe("the gate without bounds", () => {
  it("passes a create past a row bound that the full gate refuses, and that refusal closes nothing", async () => {
    const result = await runInDurableObject(stub("a19-bounds"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO columns(id, title, position) SELECT 'col-' || i, 'C', 'a0' FROM n",
        BOARD_ROW_LIMITS.columns,
      );
      const create: ClientMessage = {
        type: "column.create",
        mutationId: "m",
        id: "col-new",
        title: "New",
        position: "z0",
      };
      checkMutation(sql, create, context, Date.now(), { bounds: false });
      try {
        checkMutation(sql, create, context);
        return null;
      } catch (err) {
        return {
          refusal: err instanceof MutationRefusal,
          message: (err as Error).message,
          closeCode: (err as MutationRefusal).closeCode,
        };
      }
    });
    expect(result).toEqual({ refusal: true, message: ROW_LIMIT_REFUSALS.columns, closeCode: undefined });
  });

  it("still applies the fences", async () => {
    const refused = await runInDurableObject(stub("a19-bounds-fences"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at, archived_at) VALUES ('old', 'todo', 'Old', 'a', 1, 0, 0, 1)",
      );
      try {
        checkMutation(sql, { type: "card.update", mutationId: "m", id: "old", title: "Edit" }, context, Date.now(), {
          bounds: false,
        });
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(refused).toBe("archived cards are read-only");
  });
});

describe("activity drafts for a card that is gone", () => {
  it("leave the refusal to apply: the same message, no row and no history", async () => {
    const outcome = await runInDurableObject(stub("a19-gone"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('todo', 'To do', 'a')");
      sql.exec(
        "INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES ('live', 'todo', 'Live', 'a', 1, 0, 0)",
      );
      // The label exists, so only the card is missing.
      sql.exec("INSERT INTO labels(id, name, color) VALUES ('label', 'Bug', 'red')");
      // A staged upload, so `attachment.create` gets as far as the card.
      sql.exec(
        "INSERT INTO attachment_cleanup(object_key, attachment_id, reason, delete_after, content_type, size) VALUES (?, 'upload', 'staged', ?, 'image/png', 3)",
        attachmentObjectKey("a19-board", "upload"),
        Date.now() + 60_000,
      );
      const run = (message: unknown) => {
        try {
          state.storage.transactionSync(() =>
            runMutation(sql, ClientMessageSchema.parse(message), context, Date.now()),
          );
          return "accepted";
        } catch (err) {
          return (err as Error).message;
        }
      };
      const refusals = [
        run({ type: "checklist.create", mutationId: "m1", id: "item", cardId: "gone", text: "Late", position: "a0" }),
        run({
          type: "attachment.create",
          mutationId: "m2",
          id: "upload",
          cardId: "gone",
          fileName: "late.png",
          contentType: "image/png",
          size: 3,
        }),
        run({ type: "label.assign", mutationId: "m3", id: "join", cardId: "gone", labelId: "label" }),
        run({
          type: "relation.create",
          mutationId: "m4",
          id: "rel-target",
          sourceCardId: "live",
          targetCardId: "gone",
          kind: "blocks",
        }),
        run({
          type: "relation.create",
          mutationId: "m5",
          id: "rel-source",
          sourceCardId: "gone",
          targetCardId: "live",
          kind: "relates",
        }),
        run({
          type: "subtask.create",
          mutationId: "m6",
          id: "child",
          parentCardId: "gone",
          relationId: "rel-child",
          title: "Child",
          position: "a1",
        }),
      ];
      return {
        refusals,
        rows: ["checklist_items", "attachments", "card_labels", "card_relations", "activities"].map((table) =>
          count(sql, table),
        ),
        cards: count(sql, "cards"),
      };
    });
    expect(outcome).toEqual({
      refusals: [
        "card is unavailable",
        "attachment card is unavailable",
        "card is unavailable",
        "card is unavailable",
        "card is unavailable",
        "Parent task is unavailable.",
      ],
      rows: [0, 0, 0, 0, 0],
      cards: 1,
    });
  });
});

describe("isCardActive", () => {
  it("is true for an active card only, not an archived or a missing one", async () => {
    const states = await runInDurableObject(stub("a19-active"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at, archived_at)
         VALUES ('live', 'todo', 'Live', 'a', 1, 0, 0, NULL), ('old', 'todo', 'Old', 'b', 2, 0, 0, 1)`,
      );
      return ["live", "old", "gone"].map((id) => isCardActive(sql, id));
    });
    expect(states).toEqual([true, false, false]);
  });
});
