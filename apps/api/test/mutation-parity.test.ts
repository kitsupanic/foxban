import { env, runInDurableObject } from "cloudflare:test";
import { ClientMessageSchema } from "@foxban/shared";
import { describe, expect, it } from "vitest";
import { socketRefusalMessage } from "../src/board-do";
import { runMutation } from "../src/board-mutations";
import {
  PARITY_BOARD,
  PARITY_CASES,
  PARITY_NOW,
  PARITY_YOU,
  parityFacts,
  type ParityRows,
} from "../../../packages/shared/test/mutation-parity";
import { seed } from "./parity-board";

/**
 * The shared accept/refuse table the demo's copy of these rules answers too (apps/web/test/mutation-parity.spec.ts,
 * ADR 0021), run through the mutation pipeline on a fresh BoardDO's SQLite. A change here that the demo does not
 * follow fails there.
 */
let boardCount = 0;

/** The board's rows a case's `after` reads. */
function readRows(sql: SqlStorage): ParityRows {
  return {
    cards: sql
      .exec<{ id: string; columnId: string; taskType: string; archived: number }>(
        "SELECT id, column_id AS columnId, task_type AS taskType, archived_at IS NOT NULL AS archived FROM cards",
      )
      .toArray()
      .map((card) => ({ ...card, archived: card.archived === 1 })),
    columns: sql
      .exec<{ id: string; starting: number; completed: number }>("SELECT id, starting, completed FROM columns")
      .toArray()
      .map((column) => ({ id: column.id, starting: column.starting === 1, completed: column.completed === 1 })),
    relationIds: sql
      .exec<{ id: string }>("SELECT id FROM card_relations")
      .toArray()
      .map((row) => row.id),
  };
}

describe("mutation rules the demo shares", () => {
  for (const {
    name,
    message,
    accepted,
    refusal,
    after,
    workflowRolesExplicit = PARITY_BOARD.workflowRolesExplicit,
  } of PARITY_CASES) {
    it(`${name}: ${accepted ? "accepted" : "refused"}`, async () => {
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(`mutation-parity-${++boardCount}`));
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        seed(sql, { ...PARITY_BOARD, workflowRolesExplicit });
        // A message the protocol schema rejects never reaches the pipeline: the socket refuses it the same way.
        const run = () =>
          state.storage.transactionSync(() =>
            runMutation(
              sql,
              ClientMessageSchema.parse(message),
              { actorId: PARITY_YOU, boardId: "test-board", canManageColumns: true },
              PARITY_NOW,
            ),
          );
        if (accepted) {
          expect(run).not.toThrow();
          if (after) expect(parityFacts(readRows(sql), after)).toEqual(after);
          return;
        }
        let detail: string | undefined;
        try {
          run();
        } catch (error) {
          // What the socket sends for it (`webSocketMessage` in board-do.ts).
          detail = socketRefusalMessage(error instanceof Error ? error.message : String(error));
        }
        expect(detail, "refused").toBeDefined();
        if (refusal !== undefined) expect(detail).toBe(refusal);
      });
    });
  }
});
