import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { attachmentObjectKey, attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import { CARD_TRANSFER_IMPORT_PATH, STAGE_ATTACHMENT_PATH } from "../src/board-api";
import {
  closeOpenClients,
  transferHeaders,
  connect,
  stageAttachment,
  expectObjectDeleted,
  snapshotOf,
  awaitBroadcast,
  awaitError,
  seedCard,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("F4/F6: explicit imported object keys and deletion queueing", () => {
  it("preserves explicit imported objectKey and queues it on deletion", async () => {
    const board = "board-f6-explicit";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const client = await connect(board);
    await snapshotOf(client);

    client.send({ type: "column.create", mutationId: "f6-c", id: "f6-col", title: "Col", position: "a0" });
    await awaitBroadcast(client, "f6-c");

    const attachmentId = "00000000-0000-4000-8000-0000000000f6";
    const explicitObjectKey = attachmentTransferObjectKey(board, "xfer-f6-import", attachmentId);
    const bundle = {
      card: {
        id: "card-f6-att",
        columnId: "source-col",
        title: "Card with Imported Att",
        description: "",
        position: "a0",
        taskNumber: 1,
        assigneeId: null,
        priority: "medium" as const,
        taskType: "task" as const,
        dueDate: null,
        subtaskDone: false,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      },
      checklistItems: [],
      comments: [],
      attachments: [
        {
          id: attachmentId,
          cardId: "card-f6-att",
          fileName: "photo.png",
          contentType: "image/png",
          size: 2048,
          objectKey: explicitObjectKey,
        },
      ],
      labels: [],
      activities: [],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
    };

    for (const att of bundle.attachments) {
      const stageRes = await stub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: board,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          id: att.id,
          objectKey: att.objectKey,
          contentType: att.contentType,
          size: att.size,
        }),
      });
      expect(stageRes.status).toBe(204);
      await env.ATTACHMENTS.put(att.objectKey, Uint8Array.of(1, 2, 3));
    }

    const importRes = await stub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({
        transferId: "xfer-f6-import",
        sourceBoardId: "source-f6-board",
        destinationColumnId: "f6-col",
        assigneeId: null,
        bundle,
      }),
    });
    expect(importRes.status).toBe(200);

    // F6 assertion: explicit imported object key is NOT overwritten with NULL
    const attRow = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ object_key: string | null }>("SELECT object_key FROM attachments WHERE id = ?", attachmentId)
          .toArray()[0],
    );
    expect(attRow?.object_key).toBe(explicitObjectKey);

    // Deletion queues the exact explicit key in attachment_cleanup
    await runInDurableObject(stub, (instance) => {
      const testInstance = instance as unknown as { attachmentBucket: R2Bucket };
      const originalBucket = testInstance.attachmentBucket;
      testInstance.attachmentBucket = new Proxy(originalBucket, {
        get(target, prop, receiver) {
          if (prop === "delete") {
            return async () => {
              throw new Error("simulated R2 failure");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });
    client.send({
      type: "attachment.delete",
      mutationId: "mut-f6-del-att",
      id: attachmentId,
    });
    await awaitBroadcast(client, "mut-f6-del-att");

    const cleanupRow = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ object_key: string; reason: string }>(
            "SELECT object_key, reason FROM attachment_cleanup WHERE attachment_id = ?",
            attachmentId,
          )
          .toArray()[0],
    );
    expect(cleanupRow?.object_key).toBe(explicitObjectKey);
    expect(cleanupRow?.reason).toBe("deleted");

    client.close();
  });
});

describe("BoardDO orphan attachments", () => {
  it("refuses a late publish for a purged card and collects its staged object", async () => {
    const board = "board-orphan-late-publish";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "olp");
    const attId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attId);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM cards WHERE id = 'card-1'");
    });

    a.send({
      type: "attachment.create",
      mutationId: "olp-create",
      id: attId,
      cardId: "card-1",
      fileName: "late.png",
      contentType: "image/png",
      size: 3,
    });
    expect((await awaitError(a, "olp-create")).message).toBe("attachment card is unavailable");

    const state = await runInDurableObject(stub, (_instance, s) => ({
      attachments: s.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachments WHERE id = ?", attId)
        .toArray()[0]!.count,
      lease: s.storage.sql
        .exec<{ reason: string }>("SELECT reason FROM attachment_cleanup WHERE object_key = ?", objectKey)
        .toArray()[0]?.reason,
    }));
    expect(state).toEqual({ attachments: 0, lease: "staged" });

    await runInDurableObject(stub, async (instance, s) => {
      await s.storage.deleteAlarm();
      s.storage.sql.exec("UPDATE attachment_cleanup SET delete_after = 0 WHERE object_key = ?", objectKey);
      await instance.alarm();
    });
    await expectObjectDeleted(objectKey);
  });

  it("reclaims orphan metadata and its object while an archived card keeps its attachment", async () => {
    const board = "board-orphan-reclaim";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const a = await connect(board);
    await snapshotOf(a);
    await seedCard(a, "orc");
    const keptId = crypto.randomUUID();
    const keptKey = await stageAttachment(board, keptId);
    a.send({
      type: "attachment.create",
      mutationId: "orc-kept",
      id: keptId,
      cardId: "card-1",
      fileName: "kept.png",
      contentType: "image/png",
      size: 3,
    });
    await awaitBroadcast(a, "orc-kept");
    const orphanId = crypto.randomUUID();
    const orphanKey = attachmentObjectKey(board, orphanId);
    await env.ATTACHMENTS.put(orphanKey, Uint8Array.of(1, 2, 3));

    await runInDurableObject(stub, async (instance, s) => {
      s.storage.sql.exec("UPDATE cards SET archived_at = ? WHERE id = 'card-1'", Date.now());
      s.storage.sql.exec(
        `INSERT INTO attachments(id, card_id, file_name, content_type, size, object_key)
         VALUES (?, 'purged-card', 'orphan.png', 'image/png', 3, ?)`,
        orphanId,
        orphanKey,
      );
      await s.storage.deleteAlarm();
      await instance.alarm();
    });

    await expectObjectDeleted(orphanKey);
    const remaining = await runInDurableObject(stub, (_instance, s) =>
      s.storage.sql
        .exec<{ id: string }>("SELECT id FROM attachments ORDER BY id")
        .toArray()
        .map((row) => row.id),
    );
    expect(remaining).toEqual([keptId]);
    expect(await env.ATTACHMENTS.head(keptKey)).not.toBeNull();
  });
});
