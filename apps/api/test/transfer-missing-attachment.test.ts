import { REALTIME_PROTOCOL_VERSION, TRANSFER_TERMINAL_CODE } from "@foxban/shared";
import { SELF, applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { attachmentObjectKey } from "../src/attachment-lifecycle";
import { MISSING_ATTACHMENT_FILE } from "../src/card-transfer";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, get, post, signup, stub } from "./http-kit";

/**
 * An attachment whose file is gone from R2 can never be copied, so a transfer of its card is refused for good (409,
 * terminal) rather than as a 500 the user retries forever; the compensation still frees the source card.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function createBoard(cookie: string, name: string): Promise<string> {
  const key = `M${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  const response = await post("/boards", { name, key, workspaceId: await firstWorkspaceId(cookie) }, cookie);
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

async function openSocket(board: string, cookie: string) {
  const socket = (
    await get(`/boards/${board}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, cookie, { Upgrade: "websocket" })
  ).webSocket!;
  socket.accept();
  /** Sends one mutation and waits for the message that answers it. */
  const send = (message: { type: string; mutationId: string } & Record<string, unknown>) =>
    new Promise<{ type: string }>((resolve) => {
      const listener = (event: MessageEvent) => {
        const data = JSON.parse(event.data as string) as { type: string; mutationId?: string };
        if (data.mutationId !== message.mutationId) return;
        socket.removeEventListener("message", listener);
        resolve(data);
      };
      socket.addEventListener("message", listener);
      socket.send(JSON.stringify(message));
    });
  return { socket, send };
}

describe("a transfer whose attachment file is missing", () => {
  it("is refused with a final 409, and the source card stays unlocked and can move once the attachment is deleted", async () => {
    const cookie = await signup("xfer-missing-file@foxban.test");
    const source = await createBoard(cookie, "Missing src");
    const destination = await createBoard(cookie, "Missing dst");
    const src = await openSocket(source, cookie);
    const dst = await openSocket(destination, cookie);
    expect(
      (await src.send({ type: "column.create", mutationId: "m-col", id: "col-m", title: "Todo", position: "a0" })).type,
    ).toBe("column.create");
    expect(
      (
        await src.send({
          type: "card.create",
          mutationId: "m-card",
          id: "card-m",
          columnId: "col-m",
          title: "Missing file",
          position: "a0",
        })
      ).type,
    ).toBe("card.create");
    expect(
      (await dst.send({ type: "column.create", mutationId: "m-dcol", id: "col-md", title: "Done", position: "a0" }))
        .type,
    ).toBe("column.create");

    const bytes = new Uint8Array([1, 2, 3]);
    const uploaded = await SELF.fetch(`${ORIGIN}/boards/${source}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", cookie },
      body: bytes,
    });
    expect(uploaded.status).toBe(201);
    const { id: attachmentId } = await uploaded.json<{ id: string }>();
    const attached = await src.send({
      type: "attachment.create",
      mutationId: "m-att",
      id: attachmentId,
      cardId: "card-m",
      fileName: "gone.bin",
      contentType: "application/octet-stream",
      size: bytes.byteLength,
    });
    expect(attached.type).toBe("attachment.create");
    // The file vanishes from R2 while its row stays.
    await env.ATTACHMENTS.delete(attachmentObjectKey(source, attachmentId));

    const refused = await post(
      `/boards/${source}/cards/card-m/transfer`,
      { transferId: crypto.randomUUID(), destinationBoardId: destination, destinationColumnId: "col-md" },
      cookie,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: MISSING_ATTACHMENT_FILE, code: TRANSFER_TERMINAL_CODE });

    // Compensated: the lock is released and the card is still on the source board.
    const state = await runInDurableObject(stub(source), (_instance, ctx) => ({
      locks: ctx.storage.sql.exec("SELECT 1 FROM card_transfer_locks WHERE card_id = 'card-m'").toArray().length,
      cards: ctx.storage.sql.exec("SELECT 1 FROM cards WHERE id = 'card-m'").toArray().length,
    }));
    expect(state).toEqual({ locks: 0, cards: 1 });

    // Usable: an edit lands, and once the attachment is deleted the card moves.
    expect(
      (await src.send({ type: "card.update", mutationId: "m-edit", id: "card-m", title: "Still here" })).type,
    ).toBe("card.update");
    expect((await src.send({ type: "attachment.delete", mutationId: "m-del", id: attachmentId })).type).toBe(
      "attachment.delete",
    );
    const moved = await post(
      `/boards/${source}/cards/card-m/transfer`,
      { transferId: crypto.randomUUID(), destinationBoardId: destination, destinationColumnId: "col-md" },
      cookie,
    );
    expect(moved.status).toBe(200);

    src.socket.close(1000);
    dst.socket.close(1000);
  });
});
