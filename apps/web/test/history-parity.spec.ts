import { expect, test } from "@playwright/test";
import { createDemoServer } from "../src/demo/server";
import { saveDemoBoard } from "../src/demo/storage";
import { demoBoardFrom, memoryStorage, openDemoBoard } from "./demo-helpers";
import { ActivityDetailSchema } from "../../../packages/shared/src/protocol";
import { HISTORY_BOARD, HISTORY_CASES, HISTORY_NOW } from "../../../packages/shared/test/history-parity";

// Service-free (ADR 0049): the shared card-history table the BoardDO records too (apps/api/test/history-parity.test.ts),
// sent to the demo server (ADR 0132) over its board socket, whose `historyDrafts` must record what `activityDrafts` does.

for (const { name, message, records } of HISTORY_CASES) {
  test(name, async () => {
    const storage = memoryStorage();
    saveDemoBoard(storage, demoBoardFrom(HISTORY_BOARD));
    const board = await openDemoBoard(createDemoServer({ storage, now: () => HISTORY_NOW }));
    // The stored board loaded as given, not replaced by the sample board.
    expect(board.frames[0]).toMatchObject({ type: "snapshot", columns: HISTORY_BOARD.columns });
    const frames = board.send(message);
    expect(frames[0]?.type).toBe(message.type);
    const recorded = frames.flatMap((frame) => (frame.type === "activity.recorded" ? frame.activities.map((activity) => [activity.cardId, activity.detail]) : []));
    expect(recorded).toEqual(records);
  });
}

test("the cases cover every kind the demo can record: all but attachments, which it refuses, and subtask completion, which nothing records", () => {
  const covered = new Set(HISTORY_CASES.flatMap(({ records }) => records.map(([, detail]) => detail.type)));
  // Every shared kind: a new one fails here until a case records it.
  const recordable = ActivityDetailSchema.options.map((option) => option.shape.type.value).filter((kind) => !kind.startsWith("attachment.") && !kind.startsWith("subtask."));
  expect([...covered].sort()).toEqual(recordable.sort());
});
