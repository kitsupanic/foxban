import { TRANSFER_TERMINAL_CODE } from "@foxban/shared";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { INTERNAL_BOARD_ID_HEADER } from "../src/internal-headers";
import { boardDestination, boardSource, run as runCardTransfer } from "../src/card-transfer";
import { stub } from "./http-kit";

/**
 * A release settles the source lock only against the destination that lock names.
 * A request naming another board, whose receipt for a reused transfer id belongs to another operation, used
 * to fence that board instead and free the lock, while the named destination had already committed the card.
 */

/** Card Z on `source`, locked by `transferId` toward `destination`. */
async function lockedCard(source: string, cardId: string, transferId: string, destination: string) {
  const now = Date.now();
  await runInDurableObject(stub(source), (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO columns(id, title, position) VALUES ('todo', 'To do', 'a')");
    sql.exec(
      "INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES (?, 'todo', 'Z', 'a', 1, ?, ?)",
      cardId,
      now,
      now,
    );
    sql.exec(
      "INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at) VALUES (?, ?, ?, 'prepared', ?)",
      cardId,
      transferId,
      destination,
      now + 300_000,
    );
    sql.exec(
      "INSERT INTO card_transfer_operations(transfer_id, card_id, destination_board_id, state, created_at, updated_at) VALUES (?, ?, ?, 'prepared', ?, ?)",
      transferId,
      cardId,
      destination,
      now,
      now,
    );
  });
  return () =>
    runInDurableObject(stub(source), (_instance, state) => ({
      card: state.storage.sql.exec("SELECT 1 FROM cards WHERE id = ?", cardId).toArray().length === 1,
      lock:
        state.storage.sql
          .exec<{ destination: string }>(
            "SELECT destination_board_id AS destination FROM card_transfer_locks WHERE card_id = ? AND transfer_id = ?",
            cardId,
            transferId,
          )
          .toArray()[0]?.destination ?? null,
      op: state.storage.sql
        .exec<{ state: string }>("SELECT state FROM card_transfer_operations WHERE transfer_id = ?", transferId)
        .toArray()[0]?.state,
    }));
}

const receiptAt = (board: string, transferId: string, sourceBoardId: string, cardId: string, taskNumber: number) =>
  runInDurableObject(stub(board), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO card_transfer_receipts(transfer_id, source_board_id, card_id, task_number) VALUES (?, ?, ?, ?)",
      transferId,
      sourceBoardId,
      cardId,
      taskNumber,
    );
  });

describe("transfer release against a destination the lock does not name", () => {
  it("keeps the lock when a reused id's receipt elsewhere is terminal, and the original transfer still finishes", async () => {
    const source = "a23-source",
      committed = "a23-committed",
      other = "a23-other";
    const transferId = "a23-transfer",
      cardId = "a23-card";
    const facts = await lockedCard(source, cardId, transferId, committed);
    // B committed Z under T; C holds T's receipt for another card the same member moved there from X.
    await receiptAt(committed, transferId, source, cardId, 5);
    await receiptAt(other, transferId, "a23-x", "a23-other-card", 3);

    const ids = { transferId, sourceBoardId: source, cardId, destinationBoardId: other };
    const outcome = await runCardTransfer(
      ids,
      boardSource(env, ids, "a23-user"),
      boardDestination(env, ids, "a23-user"),
      "todo",
      new Set(),
    );

    // The lock stays on B, so the card is neither unlocked on S nor left on both boards.
    expect(outcome).toEqual({ kind: "refused", status: 500, error: "transfer compensation failed; retry required" });
    expect(await facts()).toEqual({ card: true, lock: committed, op: "prepared" });

    // The original transfer still finishes against B.
    const original = { ...ids, destinationBoardId: committed };
    const finished = await runCardTransfer(
      original,
      boardSource(env, original, "a23-user"),
      boardDestination(env, original, "a23-user"),
      "todo",
      new Set(),
    );
    expect(finished).toEqual({ kind: "moved", receipt: { transferId, sourceBoardId: source, cardId, taskNumber: 5 } });
    expect(await facts()).toEqual({ card: false, lock: null, op: "finalized" });
  });

  it("answers the release itself with a terminal 409 and fences no board", async () => {
    const source = "a23-release-source",
      named = "a23-release-named",
      other = "a23-release-other";
    const transferId = "a23-release",
      cardId = "a23-release-card";
    const facts = await lockedCard(source, cardId, transferId, named);

    const res = await stub(source).fetch("https://board.internal/internal/card-transfer/release", {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: source },
      body: JSON.stringify({ transferId, cardId, destinationBoardId: other }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "transfer destination board mismatch; lock retained",
      code: TRANSFER_TERMINAL_CODE,
    });
    expect(await facts()).toEqual({ card: true, lock: named, op: "prepared" });
    // Neither board was fenced: no abort tombstone was written anywhere.
    for (const board of [named, other]) {
      const receipts = await runInDurableObject(
        stub(board),
        (_instance, state) =>
          state.storage.sql.exec("SELECT 1 FROM card_transfer_receipts WHERE transfer_id = ?", transferId).toArray()
            .length,
      );
      expect(receipts).toBe(0);
    }
  });
});
