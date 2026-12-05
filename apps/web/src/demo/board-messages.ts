import type { ClientMessage, ServerMessage } from "@foxban/shared";
import { applyMutation } from "../lib/apply-mutation";
import type { DemoBoard } from "./storage";

/**
 * What the demo does with one validated client message, as the BoardDO would: either the change is
 * applied and `frames` go to every board socket (the message's own echo first, which the client
 * confirms and applies with its own `applyMutation`, then any server-only frames), or it is refused
 * and only the sender hears an `error` with the mutation id.
 */
export type MessageOutcome =
  | { kind: "applied"; board: DemoBoard; frames: ServerMessage[] }
  | { kind: "refused"; message: string };

/** The demo board's id: the one board there is. */
export const DEMO_BOARD_ID = "demo-board";

/** The entry point for every board-socket message. */
export function handleClientMessage(board: DemoBoard, msg: ClientMessage): MessageOutcome {
  switch (msg.type) {
    case "card.move":
      return applied(board, msg);
    default:
      return { kind: "refused", message: "That isn't available in the demo yet." };
  }
}

/** Applies `msg` the way the client will on its echo, so the stored board and every tab agree. */
function applied(board: DemoBoard, msg: ClientMessage, extraFrames: ServerMessage[] = []): MessageOutcome {
  return {
    kind: "applied",
    board: { ...board, state: applyMutation(board.state, msg, DEMO_BOARD_ID) },
    frames: [msg, ...extraFrames],
  };
}
