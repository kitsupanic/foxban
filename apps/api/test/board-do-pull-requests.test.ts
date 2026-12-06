import { type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { INTERNAL_BOARD_ID_HEADER } from "../src/internal-headers";
import { CARD_TRANSFER_FINALIZE_PATH, CARD_TRANSFER_IMPORT_PATH, CARD_TRANSFER_PREPARE_PATH } from "../src/board-api";
import { PreparedCardTransferBundleSchema } from "../src/board-do";
import {
  type Client,
  closeOpenClients,
  transferHeaders,
  connect,
  countDurableRows,
  snapshotOf,
  awaitMatching,
  awaitBroadcast,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO pull request links from the per-board integration", () => {
  // ADR 0064 removed the per-board integration and its writer. Its stored rows stay readable: the
  // Worker adopts them into development info the first time their card is read, and until then
  // they must go wherever the card goes.
  async function seedBoard(board: string): Promise<{ client: Client }> {
    const client = await connect(board);
    await snapshotOf(client);
    client.send({ type: "column.create", mutationId: "col-seed", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(client, "col-seed");
    const numbered = awaitMatching(
      client,
      (message): message is Extract<ServerMessage, { type: "card.numbered" }> => message.type === "card.numbered" && message.id === "card-1",
    );
    client.send({ type: "card.create", mutationId: "create-card-1", id: "card-1", columnId: "col-1", title: "Linked card", position: "a0" });
    await numbered;
    return { client };
  }

  it("carries a link nobody has adopted yet through a transfer, and drops it from the source on finalize", async () => {
    const source = "board-old-pr-link-transfer-source";
    const destination = "board-old-pr-link-transfer-dest";
    const { client: sourceClient } = await seedBoard(source);
    const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(source));
    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
    await runInDurableObject(sourceStub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO card_github_pull_requests(card_id, repository_id, pull_number, revision) VALUES ('card-1', 4242, 105, ?)",
        crypto.randomUUID(),
      );
    });

    const destClient = await connect(destination);
    await snapshotOf(destClient);
    destClient.send({ type: "column.create", mutationId: "dest-col", id: "col-dest", title: "Done", position: "a0" });
    await awaitBroadcast(destClient, "dest-col");

    const transferId = "xfer-old-pr-link-1";
    const prepareRes = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(source),
      body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destination }),
    });
    expect(prepareRes.status).toBe(200);
    const parsedBundle = PreparedCardTransferBundleSchema.parse((await prepareRes.json<{ bundle: unknown }>()).bundle);
    expect(parsedBundle.pullRequestAssociation).toMatchObject({ repositoryId: 4242, number: 105 });

    const importRes = await destStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(destination),
      body: JSON.stringify({ transferId, sourceBoardId: source, destinationColumnId: "col-dest", assigneeId: null, bundle: parsedBundle }),
    });
    expect(importRes.status).toBe(200);
    expect(await countDurableRows(destination, "SELECT COUNT(*) AS n FROM card_github_pull_requests WHERE pull_number = ?", 105)).toBe(1);

    const finalizeRes = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: source },
      body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destination }),
    });
    expect(finalizeRes.status).toBe(200);
    expect(await countDurableRows(source, "SELECT COUNT(*) AS n FROM card_github_pull_requests")).toBe(0);

    sourceClient.close();
    destClient.close();
  });
});
