import { describe, expect, it } from "vitest";
import { BoardRetryError, boardClient } from "../src/board-client";

/** A board that answers every call with `status` (and the board's retry body on a 503). */
function boardAnswering(status: number): Env {
  const body = status === 503 ? { error: "Board access is changing. Please retry.", code: "access_change_pending" } : {};
  const stub = { fetch: async () => Response.json(body, { status }) };
  return { BOARD_DO: { idFromName: () => ({}), get: () => stub } } as unknown as Env;
}

describe("boardClient.writeBackCard", () => {
  it("passes the board's 503 through as a retry, not an unreadable card", async () => {
    const read = boardClient(boardAnswering(503), "b1").writeBackCard("c1");
    await expect(read).rejects.toBeInstanceOf(BoardRetryError);
    await expect(read).rejects.toMatchObject({ body: { code: "access_change_pending" } });
  });

  it("answers a deleted board (410) as no card", async () => {
    expect(await boardClient(boardAnswering(410), "b1").writeBackCard("c1")).toBeNull();
  });

  it("keeps any other failure unreadable", async () => {
    expect(await boardClient(boardAnswering(500), "b1").writeBackCard("c1")).toBe("unreadable");
  });
});

describe("boardClient.cardDevelopment", () => {
  it("answers a deleted board (410) as nothing to read, so a transfer's late links can finish", async () => {
    expect(await boardClient(boardAnswering(410), "b1").cardDevelopment("c1")).toBeNull();
  });
});
