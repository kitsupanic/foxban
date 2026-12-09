import { CardSchema, ClientMessageSchema, type ClientMessage } from "@foxban/shared";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  BOARD_DESCRIPTION_MAX_BYTES,
  BOARD_ROW_LIMITS,
  MutationRefusal,
  checkMutation,
  descriptionWireBytes,
} from "../src/mutation-gate";
import { runMutation } from "../src/board-mutations";
import { McpCommandSchema } from "../src/mcp-contract";
import { stub } from "./http-kit";

/**
 * The board's description bound counts each description as the JSON the snapshot carries,
 * inbound text holds no control characters, and columns are row-bounded.
 */

const insertCard = (sql: SqlStorage, id: string, taskNumber: number, description = "") =>
  sql.exec(
    "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at) VALUES (?, 'col', 'Card', ?, 'a0', ?, 1, 1)",
    id,
    description,
    taskNumber,
  );

/** Fills a table with `count` rows the statement inserts, one per counter value `i`. */
function fill(sql: SqlStorage, count: number, insert: string): void {
  sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ${insert}`, count);
}

function refusal(sql: SqlStorage, message: ClientMessage): string | null {
  try {
    checkMutation(sql, message, { actorId: "a15-user", boardId: "test-board", canManageColumns: true });
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(MutationRefusal);
    return (err as MutationRefusal).message;
  }
}

describe("board description bound by escaped size", () => {
  it("measures a stored description the way it measures a sent one", async () => {
    const samples = ["plain", 'say "hi"', "back\\slash", "line\nbreak\ttab\r", "é中🦊", "bell\u0007"];
    const measured = await runInDurableObject(stub("a15-measure"), (_instance, state) =>
      samples.map(
        (sample) =>
          state.storage.sql.exec<{ bytes: number }>("SELECT octet_length(json_quote(?)) AS bytes", sample).one().bytes,
      ),
    );
    expect(measured).toEqual(samples.map(descriptionWireBytes));
  });

  it("refuses an edit whose escaped size takes the board past its bound though its raw size would not", async () => {
    // Four fillers of quotes: about 4 MiB raw, but 56 bytes short of the 8 MiB bound once escaped.
    const fillers = 4;
    const fillerChars = 1024 * 1024 - 8;
    const slack = BOARD_DESCRIPTION_MAX_BYTES - fillers * (2 * fillerChars + 2);
    expect(slack).toBe(56);
    const result = await runInDurableObject(stub("a15-escaped-bound"), (_instance, state) => {
      const sql = state.storage.sql;
      insertCard(sql, "k", 1);
      for (let i = 0; i < fillers; i++) {
        sql.exec(
          "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at) VALUES (?, 'col', 'Filler', replace(hex(zeroblob(?)), '0', '\"'), 'b0', ?, 1, 1)",
          `filler-${i}`,
          fillerChars / 2,
          10 + i,
        );
      }
      const quotes = '"'.repeat(30);
      const plain = "a".repeat(50);
      return {
        quotes: refusal(sql, { type: "card.update", mutationId: "m1", id: "k", description: quotes }),
        quotesRawFits: fillers * fillerChars + quotes.length <= BOARD_DESCRIPTION_MAX_BYTES,
        plain: refusal(sql, { type: "card.update", mutationId: "m2", id: "k", description: plain }),
      };
    });
    expect(result).toEqual({ quotes: expect.stringMatching(/size limit/), quotesRawFits: true, plain: null });
  });
});

describe("control characters in inbound text", () => {
  const base = { mutationId: "m", id: "k" };

  it("refuses them in titles, descriptions, checklist text, label names and comment bodies", () => {
    const refused: unknown[] = [
      { ...base, type: "card.create", columnId: "c", title: "a\u0001b", position: "a0" },
      { ...base, type: "card.update", description: "bell\u0007" },
      { ...base, type: "card.update", title: "\u001f" },
      { ...base, type: "column.create", title: "\u0000", position: "a0" },
      { ...base, type: "checklist.create", cardId: "c", text: "item\u000b", position: "a0" },
      { ...base, type: "label.create", name: "\u000c", color: "red" },
      { ...base, type: "subtask.create", parentCardId: "p", relationId: "r", title: "child\u0002", position: "a0" },
      {
        ...base,
        type: "comment.create",
        cardId: "c",
        authorId: "u",
        parentCommentId: null,
        body: "hi\u001b",
        createdAt: 1,
      },
    ];
    expect(refused.map((message) => ClientMessageSchema.safeParse(message).success)).toEqual(refused.map(() => false));
  });

  it("accepts tab, newline and carriage return, and a stored card holding a control character still parses", () => {
    expect(
      ClientMessageSchema.safeParse({ ...base, type: "card.update", title: "a\tb", description: "line\r\nnext\ttab" })
        .success,
    ).toBe(true);
    const stored = {
      id: "k",
      columnId: "c",
      title: "old\u0001",
      description: "old\u0007",
      position: "a0",
      taskNumber: 1,
      assigneeId: null,
      priority: "medium",
      taskType: "task",
      dueDate: null,
      subtaskDone: false,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(CardSchema.safeParse(stored).success).toBe(true);
  });

  it("refuses them in MCP task, comment and label input", () => {
    const key = crypto.randomUUID();
    const task = { key: "AB-1" };
    const commands: unknown[] = [
      {
        operation: "create_task",
        operationKey: key,
        columnId: "c",
        title: "a\u0001",
        taskType: "task",
        priority: "medium",
        assigneeId: null,
      },
      { operation: "update_task", operationKey: key, task, description: "bell\u0007" },
      { operation: "add_comment", operationKey: key, task, body: "\u001b" },
      { operation: "create_label", operationKey: key, name: "\u0002", color: "red" },
    ];
    expect(commands.map((command) => McpCommandSchema.safeParse(command).success)).toEqual(commands.map(() => false));
    expect(
      McpCommandSchema.safeParse({ operation: "update_task", operationKey: key, task, description: "a\n\tb" }).success,
    ).toBe(true);
  });
});

describe("inbound ids", () => {
  it("refuses an id holding a control or escaping character, in messages and MCP commands", () => {
    const create = { type: "card.create", mutationId: "m", columnId: "col", title: "T", position: "a0" };
    for (const id of ["\u0001".repeat(64), 'a"b', "a\\b", "caf\u00e9", "a b"]) {
      expect(ClientMessageSchema.safeParse({ ...create, id }).success).toBe(false);
      expect(ClientMessageSchema.safeParse({ ...create, id: "card-1", mutationId: id }).success).toBe(false);
    }
    const key = crypto.randomUUID();
    expect(
      McpCommandSchema.safeParse({
        operation: "move_task",
        operationKey: key,
        task: { key: "AB-1" },
        columnId: "c\u0001",
      }).success,
    ).toBe(false);
  });

  it("accepts UUIDs and the ids tests and older clients use", () => {
    for (const id of [crypto.randomUUID(), "card-1", "c1", "col:1", "seed.card_2", "A".repeat(64)]) {
      expect(
        ClientMessageSchema.safeParse({
          type: "card.create",
          mutationId: id,
          id,
          columnId: id,
          title: "T",
          position: "a0",
        }).success,
      ).toBe(true);
    }
  });

  it("converts a legacy checklist item holding a control character, sent with the character stripped", async () => {
    const result = await runInDurableObject(stub("a15-legacy-item"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR IGNORE INTO columns(id, title, position) VALUES ('col', 'Col', 'a0')");
      insertCard(sql, "parent", 9_001);
      sql.exec(
        "INSERT INTO checklist_items(id, card_id, text, done, position) VALUES ('item', 'parent', ?, 0, 'a0')",
        "Page\u000cbreak",
      );
      const message: ClientMessage = {
        type: "subtask.create",
        mutationId: "convert",
        id: "child",
        parentCardId: "parent",
        relationId: "link",
        title: "Pagebreak",
        position: "a0",
        checklistItemId: "item",
      };
      state.storage.transactionSync(() =>
        runMutation(sql, message, { actorId: "a15-user", boardId: "test-board", canManageColumns: true }, Date.now()),
      );
      return sql.exec<{ title: string }>("SELECT title FROM cards WHERE id = 'child'").one().title;
    });
    expect(result).toBe("Pagebreak");
  });
});

describe("column row bound", () => {
  it("refuses a column past the bound; a retry of an existing id passes", async () => {
    const result = await runInDurableObject(stub("a15-column-bound"), (_instance, state) => {
      const sql = state.storage.sql;
      const create: ClientMessage = {
        type: "column.create",
        mutationId: "m",
        id: "col-new",
        title: "New",
        position: "z0",
      };
      const before = refusal(sql, create);
      const existing = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM columns").one().count;
      fill(
        sql,
        BOARD_ROW_LIMITS.columns - existing,
        "INSERT INTO columns(id, title, position) SELECT 'col-' || i, 'C', 'a0' FROM n",
      );
      return { before, after: refusal(sql, create), retry: refusal(sql, { ...create, id: "col-1" }) };
    });
    expect(result).toEqual({ before: null, after: expect.stringMatching(/most columns it can \(200\)/), retry: null });
  });
});
