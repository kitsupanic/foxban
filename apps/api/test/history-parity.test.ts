import { env, runInDurableObject } from "cloudflare:test";
import { ClientMessageSchema } from "@foxban/shared";
import { describe, expect, it } from "vitest";
import { runMutation } from "../src/board-mutations";
import { HISTORY_BOARD, HISTORY_CASES, HISTORY_NOW, HISTORY_YOU } from "../../../packages/shared/test/history-parity";
import { seed } from "./parity-board";

/**
 * The shared card-history table the demo's port of `activityDrafts` records too (apps/web/test/history-parity.spec.ts,
 * ADR 0021), run through the mutation pipeline on a fresh BoardDO's SQLite. A change here that the demo does not follow
 * fails there.
 */
let boardCount = 0;

describe("card history the demo records alike", () => {
  for (const { name, message, records } of HISTORY_CASES) {
    it(name, async () => {
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(`history-parity-${++boardCount}`));
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        seed(sql, HISTORY_BOARD);
        const { activities } = state.storage.transactionSync(() =>
          runMutation(
            sql,
            ClientMessageSchema.parse(message),
            { actorId: HISTORY_YOU, boardId: "test-board", canManageColumns: true },
            HISTORY_NOW,
          ),
        );
        expect(activities.map((activity) => [activity.cardId, activity.detail])).toEqual(records);
      });
    });
  }
});
