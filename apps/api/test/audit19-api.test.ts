import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { firstWorkspaceId } from "./first-workspace";
import { request, signup } from "./http-kit";

/** Audit 19, API side: a card transfer names its card by an id the boards could hold, or it is a 400. */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function createBoard(cookie: string, name: string): Promise<string> {
  const key = `T${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const board = await request("/boards", "POST", { name, key, workspaceId: await firstWorkspaceId(cookie) }, cookie);
  expect(board.status).toBe(200);
  return (await board.json<{ id: string }>()).id;
}

describe("the card transfer route", () => {
  it("answers 400 to a card id over 64 characters", async () => {
    const cookie = await signup(`a19-transfer-${crypto.randomUUID()}@foxban.test`);
    const source = await createBoard(cookie, "Source");
    const destination = await createBoard(cookie, "Destination");
    const response = await request(
      `/boards/${source}/cards/${"c".repeat(65)}/transfer`,
      "POST",
      { transferId: crypto.randomUUID(), destinationBoardId: destination, destinationColumnId: "col" },
      cookie,
    );
    expect(response.status).toBe(400);
  });
});
