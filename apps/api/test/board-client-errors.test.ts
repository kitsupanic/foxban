import { describe, expect, it } from "vitest";
import { BoardRetryError, boardClient } from "../src/board-client";

/** A board that answers every call with `status` (and the board's retry body on a 503). */
function boardAnswering(status: number): Env {
  const body =
    status === 503 ? { error: "Board access is changing. Please retry.", code: "access_change_pending" } : {};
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

describe("boardClient.changeCardLink", () => {
  it("passes the board's 503 through as a retry, not a 502", async () => {
    const result = await boardClient(boardAnswering(503), "b1").changeCardLink("u1", "c1", {
      unlink: { repositoryId: 1, number: 5 },
    });
    expect(result).toMatchObject({ ok: false, status: 503, code: "access_change_pending" });
  });

  it("still answers any other server failure as a 502", async () => {
    expect(
      await boardClient(boardAnswering(500), "b1").changeCardLink("u1", "c1", {
        unlink: { repositoryId: 1, number: 5 },
      }),
    ).toMatchObject({ ok: false, status: 502 });
  });
});

describe("boardClient reads of a board being deleted", () => {
  it("answer its 410 as the 404 of a board that is gone, not a 500", async () => {
    const read = boardClient(boardAnswering(410), "b1").cardComments("c1");
    await expect(read).rejects.toMatchObject({ status: 404 });
  });
});
