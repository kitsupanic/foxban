import type { ClientMessage } from "@foxban/shared";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runMutation } from "../src/board-mutations";
import type { MutationContext } from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * A child stays a subtask while any subtask link still targets it. A board can hold two
 * identical P→C rows (the resolver treats them as one parent), or two parents' rows on one archived child.
 */
const context: MutationContext = { actorId: "a25-user", boardId: "a25-board", canManageColumns: true };

const taskType = (sql: SqlStorage, id: string) =>
  sql.exec<{ taskType: string }>("SELECT task_type AS taskType FROM cards WHERE id = ?", id).one().taskType;
const legacyLink = (sql: SqlStorage, id: string, parent: string, child: string) =>
  sql.exec(
    "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES (?, ?, ?, 'subtask')",
    id,
    parent,
    child,
  );

describe("removing one of several subtask links", () => {
  it("keeps the child a subtask until the last link targeting it goes", async () => {
    const types = await runInDurableObject(stub("a25-duplicate"), (_instance, state) => {
      const sql = state.storage.sql;
      const run = (message: ClientMessage) => runMutation(sql, message, context, Date.now());
      run({ type: "column.create", mutationId: "m1", id: "c1", title: "One", position: "a0" });
      run({ type: "card.create", mutationId: "m2", id: "P", columnId: "c1", title: "P", position: "a0" });
      run({ type: "card.create", mutationId: "m3", id: "C", columnId: "c1", title: "C", position: "a1" });
      run({
        type: "relation.create",
        mutationId: "m4",
        id: "r1",
        sourceCardId: "P",
        targetCardId: "C",
        kind: "subtask",
      });
      legacyLink(sql, "r2", "P", "C");
      run({ type: "relation.delete", mutationId: "m5", id: "r1" });
      const afterFirst = taskType(sql, "C");
      run({ type: "relation.delete", mutationId: "m6", id: "r2" });
      return { afterFirst, afterSecond: taskType(sql, "C") };
    });
    expect(types).toEqual({ afterFirst: "subtask", afterSecond: "task" });
  });

  it("purging one parent of an archived child another parent still links keeps it a subtask", async () => {
    const types = await runInDurableObject(stub("a25-purge"), (_instance, state) => {
      const sql = state.storage.sql;
      const run = (message: ClientMessage) => runMutation(sql, message, context, Date.now());
      run({ type: "column.create", mutationId: "m1", id: "c1", title: "One", position: "a0" });
      run({ type: "card.create", mutationId: "m2", id: "P1", columnId: "c1", title: "P1", position: "a0" });
      run({ type: "card.create", mutationId: "m3", id: "P2", columnId: "c1", title: "P2", position: "a1" });
      run({ type: "card.create", mutationId: "m4", id: "C", columnId: "c1", title: "C", position: "a2" });
      run({
        type: "relation.create",
        mutationId: "m5",
        id: "r1",
        sourceCardId: "P1",
        targetCardId: "C",
        kind: "subtask",
      });
      legacyLink(sql, "r2", "P2", "C");
      run({ type: "card.delete", mutationId: "m6", id: "C" });
      run({ type: "card.delete", mutationId: "m7", id: "P1" });
      run({ type: "card.purge", mutationId: "m8", id: "P1" });
      const afterFirst = taskType(sql, "C");
      run({ type: "card.delete", mutationId: "m9", id: "P2" });
      run({ type: "card.purge", mutationId: "m10", id: "P2" });
      return { afterFirst, afterSecond: taskType(sql, "C") };
    });
    expect(types).toEqual({ afterFirst: "subtask", afterSecond: "task" });
  });
  it("purges a parent with more subtasks than one statement may bind, promoting every child", async () => {
    const types = await runInDurableObject(stub("a25-wide"), (_instance, state) => {
      const sql = state.storage.sql;
      const run = (message: ClientMessage) => runMutation(sql, message, context, Date.now());
      run({ type: "column.create", mutationId: "m1", id: "c1", title: "One", position: "a0" });
      run({ type: "card.create", mutationId: "m2", id: "P", columnId: "c1", title: "P", position: "a0" });
      let position = "a1";
      for (let i = 0; i < 120; i++) {
        run({
          type: "card.create",
          mutationId: `c${i}`,
          id: `C${i}`,
          columnId: "c1",
          title: `C${i}`,
          position: (position = `${position}V`),
        });
        legacyLink(sql, `r${i}`, "P", `C${i}`);
        sql.exec("UPDATE cards SET task_type = 'subtask' WHERE id = ?", `C${i}`);
      }
      run({ type: "card.delete", mutationId: "m3", id: "P" });
      run({ type: "card.purge", mutationId: "m4", id: "P" });
      return [
        ...new Set(
          sql
            .exec<{ taskType: string }>("SELECT task_type AS taskType FROM cards")
            .toArray()
            .map((row) => row.taskType),
        ),
      ];
    });
    expect(types).toEqual(["task"]);
  });
});
