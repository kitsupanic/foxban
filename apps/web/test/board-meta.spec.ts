import { expect, test } from "@playwright/test";
import { isAccessChangePending } from "../src/lib/access-attempt";
import { boardRequestError, loadBoardMetaByKey, rekeyTaskKey, type Board } from "../src/lib/boards";

// Service-free: the board route's metadata read, with a scripted fetch.
const board = { id: "board-1", key: "ABD", name: "Board" } as Board;
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

function scripted(responses: Record<string, Response>) {
  const paths: string[] = [];
  const fetchBoard = async (path: string) => {
    paths.push(path);
    const response = responses[path];
    if (!response) throw new Error(`unexpected ${path}`);
    return response;
  };
  return { paths, fetchBoard };
}

test("a readable key returns its board without a second read", async () => {
  const { paths, fetchBoard } = scripted({ "/boards/by-key/ABD": json(200, board) });
  expect(await loadBoardMetaByKey("ABD", "board-1", fetchBoard)).toEqual(board);
  expect(paths).toEqual(["/boards/by-key/ABD"]);
});

test("a renamed key resolves through the board this route last showed", async () => {
  for (const status of [403, 404]) {
    const { paths, fetchBoard } = scripted({ "/boards/by-key/ABC": json(status), "/boards/board-1": json(200, board) });
    expect(await loadBoardMetaByKey("ABC", "board-1", fetchBoard)).toEqual(board);
    expect(paths).toEqual(["/boards/by-key/ABC", "/boards/board-1"]);
  }
});

test("a key that never loaded, or a board that is gone by id too, is a denial", async () => {
  expect(await loadBoardMetaByKey("ABC", null, scripted({ "/boards/by-key/ABC": json(403) }).fetchBoard)).toBeNull();
  expect(
    await loadBoardMetaByKey(
      "ABC",
      "board-1",
      scripted({ "/boards/by-key/ABC": json(403), "/boards/board-1": json(403) }).fetchBoard,
    ),
  ).toBeNull();
  expect(
    await loadBoardMetaByKey(
      "ABC",
      "board-1",
      scripted({ "/boards/by-key/ABC": json(404), "/boards/board-1": json(404) }).fetchBoard,
    ),
  ).toBeNull();
});

test("a pending access change on either read stays a wait, not a denial", async () => {
  const byKey = loadBoardMetaByKey("ABC", "board-1", scripted({ "/boards/by-key/ABC": json(503) }).fetchBoard);
  expect(isAccessChangePending(await byKey.catch((error: unknown) => error))).toBe(true);
  const byId = loadBoardMetaByKey(
    "ABC",
    "board-1",
    scripted({ "/boards/by-key/ABC": json(403), "/boards/board-1": json(503) }).fetchBoard,
  );
  expect(isAccessChangePending(await byId.catch((error: unknown) => error))).toBe(true);
});

test("an open card's task key moves with a renamed board key", () => {
  expect(rekeyTaskKey("OLD-12", "OLD", "NEW")).toBe("NEW-12");
  expect(rekeyTaskKey("OLDER-3", "OLD", "NEW")).toBe("OLDER-3");
  expect(rekeyTaskKey("OTHER-12", "OLD", "NEW")).toBe("OTHER-12");
  expect(rekeyTaskKey("OLD-12", "OLD", "OLD2")).toBe("OLD2-12");
});

test("a 409 for an access change in progress is not called a taken key", async () => {
  const message = async (body: unknown) => (await boardRequestError(json(409, body), "fallback")).message;
  expect(await message({ error: "access change conflict", code: "access_change_conflict" })).toBe(
    "Access is changing. Try again in a moment.",
  );
  expect(await message({ error: "board key already exists" })).toBe("That board key is already in use.");
});

test("a coded 409 such as the board limit shows the server's message", async () => {
  const limit = {
    code: "board_limit",
    error: "You can create at most 100 boards. Delete one you no longer need first.",
  };
  expect((await boardRequestError(json(409, limit), "fallback")).message).toBe(limit.error);
  expect((await boardRequestError(json(409, limit), "fallback", { showServerError: true })).message).toBe(limit.error);
});

test("a throttled or failed board create or edit reads as words, not the API's internal text", async () => {
  const message = async (status: number, body: unknown, showServerError = false) =>
    (await boardRequestError(json(status, body), "Could not create the board.", { showServerError })).message;
  expect(await message(429, { error: "too many requests" }, true)).toBe("Too many attempts. Try again later.");
  expect(await message(429, { error: "too many requests" })).toBe("Too many attempts. Try again later.");
  expect(await message(500, { error: "internal error" }, true)).toBe("Could not create the board.");
});
