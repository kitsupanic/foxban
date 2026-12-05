import { expect, test } from "@playwright/test";
import { createDemoServer } from "../src/demo/server";
import { sampleDemoBoard, saveDemoBoard, type DemoBoard } from "../src/demo/storage";
import { memoryStorage, openDemoBoard } from "./demo-helpers";
import { PARITY_BOARD, PARITY_CASES, PARITY_NOW } from "../../../packages/shared/test/mutation-parity";

// Service-free (ADR 0049): the shared accept/refuse table the BoardDO answers too (apps/api/test/mutation-parity.test.ts),
// sent to the demo server (ADR 0132) over its board socket. A server rule the demo's copy does not follow fails here.

/** `PARITY_BOARD` as a stored demo board, its rows shaped like the sample board's. */
function parityBoard(): DemoBoard {
  const sample = sampleDemoBoard(PARITY_NOW);
  const { cards: [cardShape], comments: [commentShape] } = sample.state;
  const columns = PARITY_BOARD.columns.map((column) => ({ ...column }));
  const card = ({ id, columnId, title, position, taskNumber, taskType }: (typeof PARITY_BOARD.cards)[number]) => ({
    ...cardShape!, id, columnId, title, position, taskNumber, taskType, description: "", assigneeId: null, dueDate: null, subtaskDone: false,
  });
  return {
    state: {
      ...sample.state,
      workflowRolesExplicit: PARITY_BOARD.workflowRolesExplicit,
      columns,
      cards: PARITY_BOARD.cards.filter((row) => !row.archived).map(card),
      archivedCards: PARITY_BOARD.cards
        .filter((row) => row.archived)
        .map((row) => ({ ...card(row), archivedAt: 1, archivedColumnTitle: columns.find((column) => column.id === row.columnId)!.title })),
      checklistItems: PARITY_BOARD.checklistItems.map((item) => ({ ...item })),
      attachments: [],
      relations: PARITY_BOARD.relations.map((relation) => ({ ...relation })),
      labels: PARITY_BOARD.labels.map((label) => ({ ...label })),
      cardLabels: [],
      comments: PARITY_BOARD.comments.map(({ id, cardId, authorId }) => ({ ...commentShape!, id, cardId, authorId, parentCommentId: null, deleted: false, body: "Hello" })),
      commentCounts: Object.fromEntries(
        PARITY_BOARD.cards.map((row) => [row.id, PARITY_BOARD.comments.filter((comment) => comment.cardId === row.id).length]).filter(([, count]) => count),
      ),
    },
    nextTaskNumber: PARITY_BOARD.nextTaskNumber,
    history: [],
  };
}

for (const { name, message, accepted: rule, knownMismatch } of PARITY_CASES) {
  // A known mismatch asserts the demo's current, wrong answer, so its fix shows up here as a failure.
  const accepted = knownMismatch === undefined ? rule : !rule;
  test(`${name}: ${accepted ? "accepted" : "refused"}${knownMismatch === undefined ? "" : ` (known mismatch: ${knownMismatch})`}`, async () => {
    const storage = memoryStorage();
    saveDemoBoard(storage, parityBoard());
    const board = await openDemoBoard(createDemoServer({ storage, now: () => PARITY_NOW }));
    // The stored board loaded as given, not replaced by the sample board.
    expect(board.frames[0]).toMatchObject({ type: "snapshot", columns: PARITY_BOARD.columns });
    const [first] = board.send(message);
    expect(first?.type).toBe(accepted ? message.type : "error");
  });
}
