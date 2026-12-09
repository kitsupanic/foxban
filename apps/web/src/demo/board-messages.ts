import type { ClientMessage, ServerMessage } from "@foxban/shared";
import type { BoardState } from "../lib/apply-mutation";
import { BoardReconciler } from "../lib/reconciliation";
import { rebalanceLongKeys, ruleOn } from "./board-mutations";
import { historyDrafts, recordHistory } from "./card-history";
import type { DemoBoard } from "./storage";

/**
 * What the demo does with one validated client message, as the BoardDO would: either the change is
 * applied and `frames` go to every board socket (the message's own echo first, which the client
 * confirms and applies with its own `applyMutation`, then any server-only frames, its card history among
 * them), or it is refused and only the sender hears an `error` with the mutation id.
 */
export type MessageOutcome =
  { kind: "applied"; board: DemoBoard; frames: ServerMessage[] } | { kind: "refused"; message: string };

/** The demo board's id: the one board there is. */
export const DEMO_BOARD_ID = "demo-board";

/**
 * The entry point for every board-socket message, at `now`: `ruleOn` refuses it or says what it sends besides
 * its echo, and the stored board becomes what every client's board becomes on those frames.
 */
export function handleClientMessage(board: DemoBoard, msg: ClientMessage, now: number): MessageOutcome {
  const ruling = ruleOn(board, msg, now);
  if ("refused" in ruling) return { kind: "refused", message: ruling.refused };
  const { purgedCardIds = [], archivedCards = [], numberedCard, restoredCard } = ruling;
  // The BoardDO's order (`fanOutMutation`): the echo, then its lifecycle frames.
  const frames: ServerMessage[] = [
    msg,
    ...(purgedCardIds.length ? [{ type: "archive.purged" as const, cardIds: purgedCardIds }] : []),
    ...(archivedCards.length
      ? [{ type: "cards.archived" as const, mutationId: msg.mutationId, cards: archivedCards }]
      : []),
    ...(numberedCard ? [{ type: "card.numbered" as const, mutationId: msg.mutationId, ...numberedCard }] : []),
    ...(restoredCard ? [{ type: "card.restored" as const, ...restoredCard }] : []),
  ];
  let state = applyFrames(board.state, frames);
  // The BoardDO derives history from the board before the change and records none for a replay. Its
  // `activity.recorded` follows the lifecycle frames and comes before a rebalance.
  const { history, recorded } = recordHistory(board.history, ruling.replay ? [] : historyDrafts(board.state, msg), now);
  if (recorded.length) frames.push({ type: "activity.recorded", mutationId: msg.mutationId, activities: recorded });
  // A replay wrote no key either.
  const rebalanced = ruling.replay ? null : rebalanceLongKeys(state, msg);
  if (rebalanced) {
    frames.push(rebalanced);
    state = applyFrames(state, [rebalanced]);
  }
  return {
    kind: "applied",
    board: {
      ...board,
      state,
      // A purged card's history goes with it: nothing reads it again.
      history: purgedCardIds.length ? history.filter((activity) => !purgedCardIds.includes(activity.cardId)) : history,
      // Past every number handed out, so a retried creation that kept its number takes no new one.
      nextTaskNumber: Math.max(board.nextTaskNumber, (numberedCard?.taskNumber ?? 0) + 1),
    },
    frames,
  };
}

/** The board after `frames`, applied as a client applies them to its confirmed state: the stored board and every tab agree. */
function applyFrames(state: BoardState, frames: readonly ServerMessage[]): BoardState {
  const reconciler = new BoardReconciler(DEMO_BOARD_ID, state);
  for (const frame of frames) reconciler.applyServerMessage(frame);
  return reconciler.getBaseState()!;
}
