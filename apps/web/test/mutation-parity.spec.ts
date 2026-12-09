import { expect, test } from "@playwright/test";
import { ClientMessageSchema } from "@foxban/shared";
import { createDemoServer } from "../src/demo/server";
import { demoBoardStore, type DemoBoard } from "../src/demo/storage";
import { demoBoardFrom, memoryStorage, openDemoBoard, saveDemoBoard } from "./demo-helpers";
import {
  PARITY_BOARD,
  PARITY_CASES,
  PARITY_NOW,
  UNCOVERED_MESSAGE_TYPES,
  parityFacts,
  type ParityRows,
} from "../../../packages/shared/test/mutation-parity";

// Service-free: the shared accept/refuse table the BoardDO answers too (apps/api/test/mutation-parity.test.ts),
// sent to the demo server (ADR 0021) over its board socket. A server rule the demo's copy does not follow fails here.

/** The saved board's rows a case's `after` reads. */
function readRows({ state }: DemoBoard): ParityRows {
  return {
    cards: [
      ...state.cards.map((card) => ({
        id: card.id,
        columnId: card.columnId,
        taskType: card.taskType,
        archived: false,
      })),
      ...state.archivedCards.map((card) => ({
        id: card.id,
        columnId: card.columnId,
        taskType: card.taskType,
        archived: true,
      })),
    ],
    columns: state.columns.map(({ id, starting, completed }) => ({
      id,
      starting: starting === true,
      completed: completed === true,
    })),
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

for (const {
  name,
  message,
  accepted: rule,
  refusal,
  after,
  workflowRolesExplicit = PARITY_BOARD.workflowRolesExplicit,
  knownMismatch,
} of PARITY_CASES) {
  // A known mismatch asserts the demo's current, wrong answer, so its fix shows up here as a failure.
  const accepted = knownMismatch === undefined ? rule : !rule;
  test(`${name}: ${accepted ? "accepted" : "refused"}${knownMismatch === undefined ? "" : ` (known mismatch: ${knownMismatch})`}`, async () => {
    const storage = memoryStorage();
    saveDemoBoard(storage, demoBoardFrom({ ...PARITY_BOARD, workflowRolesExplicit }));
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
