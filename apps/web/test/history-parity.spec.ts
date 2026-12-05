import { expect, test } from "@playwright/test";
import { RECORDED_BY } from "../src/demo/card-history";
import { createDemoServer } from "../src/demo/server";
import { sampleDemoBoard, saveDemoBoard, type DemoBoard } from "../src/demo/storage";
import { memoryStorage, openDemoBoard } from "./demo-helpers";
import { HISTORY_BOARD, HISTORY_CASES, HISTORY_NOW } from "../../../packages/shared/test/history-parity";

// Service-free (ADR 0049): the shared card-history table the BoardDO records too (apps/api/test/history-parity.test.ts),
// sent to the demo server (ADR 0132) over its board socket, whose `historyDrafts` must record what `activityDrafts` does.

/** `HISTORY_BOARD` as a stored demo board, its rows shaped like the sample board's. */
function historyBoard(): DemoBoard {
  const sample = sampleDemoBoard(HISTORY_NOW);
  const { cards: [cardShape], comments: [commentShape] } = sample.state;
  const columns = HISTORY_BOARD.columns.map((column) => ({ ...column }));
  const card = ({ archived: _archived, ...row }: (typeof HISTORY_BOARD.cards)[number]) => ({ ...cardShape!, ...row, subtaskDone: false });
  return {
    state: {
      ...sample.state,
      workflowRolesExplicit: true,
      columns,
      cards: HISTORY_BOARD.cards.filter((row) => !row.archived).map(card),
      archivedCards: HISTORY_BOARD.cards
        .filter((row) => row.archived)
        .map((row) => ({ ...card(row), archivedAt: 1, archivedColumnTitle: columns.find((column) => column.id === row.columnId)!.title })),
      checklistItems: HISTORY_BOARD.checklistItems.map((item) => ({ ...item })),
      attachments: [],
      relations: HISTORY_BOARD.relations.map((relation) => ({ ...relation })),
      labels: HISTORY_BOARD.labels.map((label) => ({ ...label })),
      cardLabels: HISTORY_BOARD.cardLabels.map((join) => ({ ...join })),
      comments: HISTORY_BOARD.comments.map((comment) => ({ ...commentShape!, ...comment, parentCommentId: null, deleted: false })),
      commentCounts: Object.fromEntries(
        HISTORY_BOARD.cards.map((row) => [row.id, HISTORY_BOARD.comments.filter((comment) => comment.cardId === row.id).length]).filter(([, count]) => count),
      ),
    },
    nextTaskNumber: HISTORY_BOARD.nextTaskNumber,
    history: [],
  };
}

for (const { name, message, records } of HISTORY_CASES) {
  test(name, async () => {
    const storage = memoryStorage();
    saveDemoBoard(storage, historyBoard());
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
  const recordable = Object.entries(RECORDED_BY)
    .filter(([kind, by]) => by.length > 0 && !kind.startsWith("attachment."))
    .map(([kind]) => kind);
  expect([...covered].sort()).toEqual(recordable.sort());
});
