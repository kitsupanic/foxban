import { expect, test } from "@playwright/test";
import { ClientMessageSchema } from "@foxban/shared";
import { createDemoServer } from "../src/demo/server";
import { demoBoardStore, sampleDemoBoard, saveDemoBoard, type DemoBoard } from "../src/demo/storage";
import { memoryStorage, openDemoBoard } from "./demo-helpers";
import {
  PARITY_BOARD,
  PARITY_CASES,
  PARITY_NOW,
  UNCOVERED_MESSAGE_TYPES,
  parityFacts,
  type ParityRows,
} from "../../../packages/shared/test/mutation-parity";

// Service-free (ADR 0049): the shared accept/refuse table the BoardDO answers too (apps/api/test/mutation-parity.test.ts),
// sent to the demo server (ADR 0132) over its board socket. A server rule the demo's copy does not follow fails here.

/** `PARITY_BOARD` as a stored demo board, its rows shaped like the sample board's. */
function parityBoard(workflowRolesExplicit: boolean): DemoBoard {
  const sample = sampleDemoBoard(PARITY_NOW);
  const { cards: [cardShape], comments: [commentShape] } = sample.state;
  const columns = PARITY_BOARD.columns.map((column) => ({ ...column }));
  const card = ({ id, columnId, title, position, taskNumber, taskType }: (typeof PARITY_BOARD.cards)[number]) => ({
    ...cardShape!, id, columnId, title, position, taskNumber, taskType, description: "", assigneeId: null, dueDate: null, subtaskDone: false,
  });
  return {
    state: {
      ...sample.state,
      workflowRolesExplicit,
      columns,
      cards: PARITY_BOARD.cards.filter((row) => !row.archived).map(card),
      archivedCards: PARITY_BOARD.cards
        .filter((row) => row.archived)
        .map((row) => ({ ...card(row), archivedAt: 1, archivedColumnTitle: columns.find((column) => column.id === row.columnId)!.title })),
      checklistItems: PARITY_BOARD.checklistItems.map((item) => ({ ...item })),
      attachments: [],
      relations: PARITY_BOARD.relations.map((relation) => ({ ...relation })),
      labels: PARITY_BOARD.labels.map((label) => ({ ...label })),
      cardLabels: PARITY_BOARD.cardLabels.map((join) => ({ ...join })),
      comments: PARITY_BOARD.comments.map(({ id, cardId, authorId, parentCommentId, deleted }) => ({
        ...commentShape!, id, cardId, authorId, parentCommentId, deleted, body: deleted ? "" : "Hello",
      })),
      commentCounts: Object.fromEntries(
        PARITY_BOARD.cards
          .map((row) => [row.id, PARITY_BOARD.comments.filter((comment) => comment.cardId === row.id && !comment.deleted).length] as const)
          .filter(([, count]) => count),
      ),
    },
    nextTaskNumber: PARITY_BOARD.nextTaskNumber,
    history: [],
  };
}

/** The saved board's rows a case's `after` reads. */
function readRows({ state }: DemoBoard): ParityRows {
  return {
    cards: [
      ...state.cards.map((card) => ({ id: card.id, columnId: card.columnId, taskType: card.taskType, archived: false })),
      ...state.archivedCards.map((card) => ({ id: card.id, columnId: card.columnId, taskType: card.taskType, archived: true })),
    ],
    columns: state.columns.map(({ id, starting, completed }) => ({ id, starting: starting === true, completed: completed === true })),
    relationIds: state.relations.map((relation) => relation.id),
  };
}

test("every client message type has a parity case", () => {
  const types: string[] = ClientMessageSchema.options.map((option) => option.shape.type.value);
  const covered = new Set(PARITY_CASES.map((parityCase) => parityCase.message.type));
  expect(types.filter((type) => !covered.has(type) && !(type in UNCOVERED_MESSAGE_TYPES))).toEqual([]);
  // A type listed as uncovered that has gained a case, or left the protocol, is no longer an exception.
  expect(Object.keys(UNCOVERED_MESSAGE_TYPES).filter((type) => covered.has(type) || !types.includes(type))).toEqual([]);
});

for (const { name, message, accepted: rule, refusal, after, workflowRolesExplicit = PARITY_BOARD.workflowRolesExplicit, knownMismatch } of PARITY_CASES) {
  // A known mismatch asserts the demo's current, wrong answer, so its fix shows up here as a failure.
  const accepted = knownMismatch === undefined ? rule : !rule;
  test(`${name}: ${accepted ? "accepted" : "refused"}${knownMismatch === undefined ? "" : ` (known mismatch: ${knownMismatch})`}`, async () => {
    const storage = memoryStorage();
    saveDemoBoard(storage, parityBoard(workflowRolesExplicit));
    const board = await openDemoBoard(createDemoServer({ storage, now: () => PARITY_NOW }));
    // The stored board loaded as given, not replaced by the sample board.
    expect(board.frames[0]).toMatchObject({ type: "snapshot", columns: PARITY_BOARD.columns });
    const [first] = board.send(message);
    expect(first?.type).toBe(accepted ? message.type : "error");
    if (knownMismatch !== undefined) return;
    if (!accepted && refusal !== undefined) expect(first).toMatchObject({ message: refusal });
    // The board as the demo saved it: the client's own reducers over the frames it sent.
    if (accepted && after) expect(parityFacts(readRows(demoBoardStore(storage).read()!.board), after)).toEqual(after);
  });
}
