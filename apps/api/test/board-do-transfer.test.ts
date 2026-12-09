import { type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { attachmentObjectKey, attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import {
  CARD_TRANSFER_ABORT_PATH,
  CARD_TRANSFER_FINALIZE_PATH,
  CARD_TRANSFER_IMPORT_PATH,
  CARD_TRANSFER_PREPARE_PATH,
  CARD_TRANSFER_RECEIPT_PATH,
  DELETE_BOARD_PATH,
  RECONCILE_ATTACHMENTS_PATH,
  STAGE_ATTACHMENT_PATH,
} from "../src/board-api";
import { PreparedCardTransferBundleSchema } from "../src/board-do";
import type { z } from "zod";
import {
  T0,
  closeOpenClients,
  seedIdentity,
  transferHeaders,
  connect,
  stageAttachment,
  expectObjectDeleted,
  asBoardDOWithBucket,
  snapshotOf,
  commentsOf,
  awaitMatching,
  framesThrough,
  awaitBroadcast,
  awaitError,
  seedCard,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO internal card transfer endpoints", () => {
  it("options returns live columns in position order", async () => {
    const board = "board-transfer-options";
    const client = await connect(board);
    await snapshotOf(client);

    client.send({
      type: "column.create",
      mutationId: "opt-c2",
      id: "col-2",
      title: "Doing",
      position: "a1",
    });
    await awaitBroadcast(client, "opt-c2");

    client.send({
      type: "column.create",
      mutationId: "opt-c1",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "opt-c1");

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const res = await stub.fetch("https://board.internal/internal/card-transfer/options", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = await res.json<{ columns: Array<{ id: string; title: string; position: string }> }>();
    expect(data.columns.map((c) => c.id)).toEqual(["col-1", "col-2"]);
  });

  it("prepare exports complete immutable bundle, sets lock, rejects relation conflict or concurrent transfer", async () => {
    const board = "board-transfer-prepare";
    const client = await connect(board);
    await snapshotOf(client);

    client.send({
      type: "column.create",
      mutationId: "prep-col",
      id: "col-1",
      title: "Col 1",
      position: "a0",
    });
    await awaitBroadcast(client, "prep-col");

    client.send({
      type: "card.create",
      mutationId: "prep-card1",
      id: "card-1",
      columnId: "col-1",
      title: "Card 1",
      position: "a0",
    });
    await awaitBroadcast(client, "prep-card1");

    client.send({
      type: "card.update",
      mutationId: "prep-up",
      id: "card-1",
      description: "A full description",
    });
    await awaitBroadcast(client, "prep-up");

    client.send({
      type: "card.prioritize",
      mutationId: "prep-prio",
      id: "card-1",
      priority: "high",
    });
    await awaitBroadcast(client, "prep-prio");

    client.send({
      type: "card.retype",
      mutationId: "prep-type",
      id: "card-1",
      taskType: "epic",
    });
    await awaitBroadcast(client, "prep-type");
    client.send({
      type: "card.schedule",
      mutationId: "prep-sched",
      id: "card-1",
      dueDate: "2026-12-31",
    });
    await awaitBroadcast(client, "prep-sched");

    client.send({
      type: "checklist.create",
      mutationId: "prep-chk",
      id: "chk-1",
      cardId: "card-1",
      text: "Check 1",
      position: "a0",
    });
    await awaitBroadcast(client, "prep-chk");

    client.send({
      type: "comment.create",
      mutationId: "prep-cmt-root",
      id: "cmt-root-1",
      cardId: "card-1",
      authorId: "test-user",
      parentCommentId: null,
      body: "Thread root",
      createdAt: T0 + 2_000,
    });
    await awaitBroadcast(client, "prep-cmt-root");

    // Replies by a second member, so the bundle must keep each comment's own author.
    const replier = await connect(board, "user-2");
    await snapshotOf(replier);
    replier.send({
      type: "comment.create",
      mutationId: "prep-cmt-rep1",
      id: "cmt-rep-1",
      cardId: "card-1",
      authorId: "user-2",
      parentCommentId: "cmt-root-1",
      body: "Reply one",
      createdAt: T0 + 3_000,
    });
    await awaitBroadcast(replier, "prep-cmt-rep1");

    replier.send({
      type: "comment.create",
      mutationId: "prep-cmt-rep2",
      id: "cmt-rep-2",
      cardId: "card-1",
      authorId: "user-2",
      parentCommentId: "cmt-root-1",
      body: "Reply two",
      createdAt: T0 + 4_000,
    });
    await awaitBroadcast(replier, "prep-cmt-rep2");

    // Tombstone the root while replies remain
    client.send({
      type: "comment.delete",
      mutationId: "prep-cmt-del-root",
      id: "cmt-root-1",
      cardId: "card-1",
    });
    await awaitBroadcast(client, "prep-cmt-del-root");
    client.send({
      type: "label.create",
      mutationId: "prep-lbl",
      id: "lbl-1",
      name: "Bug",
      color: "red",
    });
    await awaitBroadcast(client, "prep-lbl");

    client.send({
      type: "label.assign",
      mutationId: "prep-lassign",
      id: "cl-1",
      cardId: "card-1",
      labelId: "lbl-1",
    });
    await awaitBroadcast(client, "prep-lassign");

    const attachmentId = crypto.randomUUID();
    const objectKey = await stageAttachment(board, attachmentId, { contentType: "text/plain" });
    client.send({
      type: "attachment.create",
      mutationId: "prep-att",
      id: attachmentId,
      cardId: "card-1",
      fileName: "test.txt",
      contentType: "text/plain",
      size: 3,
    });
    await awaitBroadcast(client, "prep-att");
    // The board rewrites the moved texts' attachment URLs to the destination's.
    client.send({
      type: "card.update",
      mutationId: "prep-desc",
      id: "card-1",
      description: `![shot](/boards/${board}/attachments/${attachmentId})`,
    });
    await awaitBroadcast(client, "prep-desc");

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));

    // Prepare returns the complete bundle
    const transferId = "xfer-prep-1";
    const destBoard = "board-transfer-dest";
    const prepRes = await stub.fetch("https://board.internal/internal/card-transfer/prepare", {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destBoard }),
    });
    expect(prepRes.status).toBe(200);
    const prepData = await prepRes.json<{
      bundle: {
        card: {
          id: string;
          title: string;
          description: string;
          priority: string;
          taskType: string;
          dueDate: string | null;
        };
        checklistItems: Array<{ id: string; text: string }>;
        comments: Array<{
          id: string;
          authorId: string;
          parentCommentId: string | null;
          deleted: boolean;
          body: string;
          createdAt: number;
          updatedAt: number;
        }>;
        attachments: Array<{ id: string; fileName: string; objectKey: string }>;
        labels: Array<{ id: string; name: string; color: string; joinId: string }>;
        activities: Array<{ id: string }>;
      };
    }>();
    const bundle = prepData.bundle;

    expect(bundle.card.id).toBe("card-1");
    expect(bundle.card.title).toBe("Card 1");
    expect(bundle.card.description).toBe(`![shot](/boards/${destBoard}/attachments/${attachmentId})`);
    expect(bundle.card.priority).toBe("high");
    expect(bundle.card.taskType).toBe("epic");
    expect(bundle.card.dueDate).toBe("2026-12-31");
    expect(bundle.checklistItems).toHaveLength(1);
    expect(bundle.checklistItems[0].id).toBe("chk-1");
    expect(bundle.checklistItems[0].text).toBe("Check 1");
    expect(bundle.comments).toHaveLength(3);
    expect(bundle.comments).toEqual([
      {
        id: "cmt-root-1",
        cardId: "card-1",
        authorId: "test-user",
        parentCommentId: null,
        deleted: true,
        body: "",
        createdAt: T0 + 2_000,
        updatedAt: T0 + 2_000,
      },
      {
        id: "cmt-rep-1",
        cardId: "card-1",
        authorId: "user-2",
        parentCommentId: "cmt-root-1",
        deleted: false,
        body: "Reply one",
        createdAt: T0 + 3_000,
        updatedAt: T0 + 3_000,
      },
      {
        id: "cmt-rep-2",
        cardId: "card-1",
        authorId: "user-2",
        parentCommentId: "cmt-root-1",
        deleted: false,
        body: "Reply two",
        createdAt: T0 + 4_000,
        updatedAt: T0 + 4_000,
      },
    ]);
    expect(bundle.attachments).toHaveLength(1);
    expect(bundle.attachments[0].id).toBe(attachmentId);
    expect(bundle.attachments[0].objectKey).toBe(objectKey);
    expect(bundle.labels).toHaveLength(1);
    expect(bundle.labels[0].name).toBe("Bug");
    expect(bundle.activities.length).toBeGreaterThan(0);

    // Concurrent transfer with another transferId is rejected with 409
    const conflictRes = await stub.fetch("https://board.internal/internal/card-transfer/prepare", {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({ transferId: "xfer-prep-2", cardId: "card-1", destinationBoardId: destBoard }),
    });
    expect(conflictRes.status).toBe(409);

    // Mutations on the locked card are rejected by WebSocket
    client.send({
      type: "card.update",
      mutationId: "lock-mut-fail",
      id: "card-1",
      title: "New Title While Locked",
    });
    const err = await awaitError(client, "lock-mut-fail");
    expect(err.message).toBe("card transfer in progress");

    // Child and relation mutations on locked card are also rejected
    client.send({
      type: "card.prioritize",
      mutationId: "lock-prio-fail",
      id: "card-1",
      priority: "low",
    });
    const prioErr = await awaitError(client, "lock-prio-fail");
    expect(prioErr.message).toBe("card transfer in progress");

    // column.delete targeting column containing a locked card is rejected
    client.send({
      type: "column.delete",
      mutationId: "lock-col-del-fail",
      id: "col-1",
    });
    const colErr = await awaitError(client, "lock-col-del-fail");
    expect(colErr.message).toBe("card transfer in progress");

    // label.update and label.delete for label assigned to locked card are rejected
    client.send({
      type: "label.update",
      mutationId: "lock-lbl-up-fail",
      id: "lbl-1",
      name: "Renamed Bug",
    });
    const lblUpErr = await awaitError(client, "lock-lbl-up-fail");
    expect(lblUpErr.message).toBe("card transfer in progress");

    client.send({
      type: "label.delete",
      mutationId: "lock-lbl-del-fail",
      id: "lbl-1",
    });
    const lblDelErr = await awaitError(client, "lock-lbl-del-fail");
    expect(lblDelErr.message).toBe("card transfer in progress");
    // Releasing the lock allows mutation again
    const relRes = await stub.fetch("https://board.internal/internal/card-transfer/release", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
      },
      body: JSON.stringify({ transferId, cardId: "card-1" }),
    });
    expect(relRes.status).toBe(200);

    client.send({
      type: "card.update",
      mutationId: "after-rel-up",
      id: "card-1",
      title: "New Title After Release",
    });
    await awaitBroadcast(client, "after-rel-up");

    // Now create a second card and relate it -> prepare must reject with 409 relation conflict
    client.send({
      type: "card.create",
      mutationId: "prep-card2",
      id: "card-2",
      columnId: "col-1",
      title: "Card 2",
      position: "a1",
    });
    await awaitBroadcast(client, "prep-card2");

    client.send({
      type: "relation.create",
      mutationId: "prep-rel",
      id: "rel-1",
      sourceCardId: "card-1",
      targetCardId: "card-2",
      kind: "blocks",
    });
    await awaitBroadcast(client, "prep-rel");

    const relConflictRes = await stub.fetch("https://board.internal/internal/card-transfer/prepare", {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({ transferId: "xfer-prep-3", cardId: "card-1", destinationBoardId: destBoard }),
    });
    expect(relConflictRes.status).toBe(409);
  });

  it("import preserves card UUID, allocates next task number, places at tail, handles exact label reuse and null assignee", async () => {
    const destBoard = "board-transfer-import-dest";
    const destClient = await connect(destBoard);
    await snapshotOf(destClient);

    // Destination board has one column and existing card-dest-1 (taskNumber 1, position a0)
    destClient.send({
      type: "column.create",
      mutationId: "dst-col",
      id: "col-dest",
      title: "Done",
      position: "a0",
    });
    await awaitBroadcast(destClient, "dst-col");

    destClient.send({
      type: "card.create",
      mutationId: "dst-c1",
      id: "card-dest-1",
      columnId: "col-dest",
      title: "Existing Dest Card",
      position: "a0",
    });
    await awaitBroadcast(destClient, "dst-c1");

    // Pre-create an identical label definition: "Bug" with "red"
    destClient.send({
      type: "label.create",
      mutationId: "dst-lbl-exact",
      id: "lbl-dest-bug",
      name: "Bug",
      color: "red",
    });
    await awaitBroadcast(destClient, "dst-lbl-exact");

    // Prepare bundle to import
    const bundle = {
      card: {
        id: "transferred-card-uuid",
        columnId: "col-src",
        title: "Transferred Card",
        description: "Transferred description",
        position: "a0",
        taskNumber: 99,
        assigneeId: null,
        priority: "medium",
        taskType: "epic",
        dueDate: null,
        subtaskDone: false,
        createdAt: 1700000000000,
        updatedAt: 1700000010000,
      },
      checklistItems: [
        {
          id: "chk-transferred-1",
          cardId: "transferred-card-uuid",
          text: "Sub-item 1",
          done: false,
          position: "a0",
        },
      ],
      comments: [
        {
          id: "cmt-transferred-root",
          cardId: "transferred-card-uuid",
          authorId: "user-1",
          parentCommentId: null,
          deleted: true,
          body: "",
          createdAt: 1700000002000,
          updatedAt: 1700000002000,
        },
        {
          id: "cmt-transferred-rep1",
          cardId: "transferred-card-uuid",
          authorId: "user-2",
          parentCommentId: "cmt-transferred-root",
          deleted: false,
          body: "First transferred reply",
          createdAt: 1700000003000,
          updatedAt: 1700000003000,
        },
        {
          id: "cmt-transferred-rep2",
          cardId: "transferred-card-uuid",
          authorId: "user-1",
          parentCommentId: "cmt-transferred-root",
          deleted: false,
          body: "Second transferred reply",
          createdAt: 1700000004000,
          updatedAt: 1700000004000,
        },
      ],
      attachments: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          cardId: "transferred-card-uuid",
          fileName: "doc.pdf",
          contentType: "application/pdf",
          size: 1024,
          objectKey: `${destBoard}/00000000-0000-4000-8000-000000000001`,
        },
      ],
      labels: [
        { id: "src-lbl-1", name: "Bug", color: "red", joinId: "src-cl-1" },
        { id: "src-lbl-2", name: "Backend", color: "blue", joinId: "src-cl-2" },
      ],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
      activities: [
        {
          id: "act-transferred-1",
          cardId: "transferred-card-uuid",
          actorId: "user-1",
          sequence: 1,
          detail: { type: "card.created" },
          createdAt: 1700000000000,
        },
      ],
    };

    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destBoard));
    const transferId = "xfer-import-1";
    const importPayload = {
      transferId,
      sourceBoardId: "source-board-123",
      destinationColumnId: "col-dest",
      assigneeId: null,
      bundle,
    };

    for (const att of bundle.attachments) {
      const stageRes = await destStub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_BOARD_ID_HEADER]: destBoard,
          [INTERNAL_USER_ID_HEADER]: "test-user",
        },
        body: JSON.stringify({
          id: att.id,
          objectKey: attachmentTransferObjectKey(destBoard, transferId, att.id),
          contentType: att.contentType,
          size: att.size,
        }),
      });
      expect(stageRes.status).toBe(204);
      await env.ATTACHMENTS.put(attachmentTransferObjectKey(destBoard, transferId, att.id), Uint8Array.of(1, 2, 3));
    }

    const importRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify(importPayload),
    });
    expect(importRes.status).toBe(200);
    const importData = await importRes.json<{
      receipt: { taskNumber: number; cardId: string; sourceBoardId: string; transferId: string };
      existingReceipt?: boolean;
    }>();
    expect(importData.receipt.taskNumber).toBe(2);
    expect(importData.existingReceipt).toBe(false);
    // WebSocket client receives the imported card, not a whole-board snapshot
    const received = await awaitMatching(
      destClient,
      (m): m is Extract<ServerMessage, { type: "card.imported" }> => m.type === "card.imported",
    );

    const importedCard = received.card;
    expect(importedCard.id).toBe("transferred-card-uuid");
    expect(importedCard.taskNumber).toBe(2);
    expect(importedCard.columnId).toBe("col-dest");
    expect(importedCard.taskType).toBe("epic");
    expect(importedCard.assigneeId).toBeNull();

    // Verify label handling: exact match "Bug" reused "lbl-dest-bug", non-matching "Backend" got new id
    const bugLabel = received.labels.find((l) => l.name === "Bug" && l.color === "red");
    expect(bugLabel?.id).toBe("lbl-dest-bug");

    const backendLabel = received.labels.find((l) => l.name === "Backend");
    expect(backendLabel).toBeDefined();
    expect(backendLabel?.id).not.toBe("src-lbl-2");

    // Verify imported comments: root tombstone and replies preserved exactly with correct relationships and order
    expect(received).not.toHaveProperty("comments");
    expect(received.commentCount).toBe(2);
    const cardComments = (await commentsOf(destBoard, "transferred-card-uuid")).sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    expect(cardComments).toHaveLength(3);
    expect(cardComments).toEqual([
      {
        id: "cmt-transferred-root",
        cardId: "transferred-card-uuid",
        authorId: "user-1",
        parentCommentId: null,
        deleted: true,
        body: "",
        createdAt: 1700000002000,
        updatedAt: 1700000002000,
      },
      {
        id: "cmt-transferred-rep1",
        cardId: "transferred-card-uuid",
        authorId: "user-2",
        parentCommentId: "cmt-transferred-root",
        deleted: false,
        body: "First transferred reply",
        createdAt: 1700000003000,
        updatedAt: 1700000003000,
      },
      {
        id: "cmt-transferred-rep2",
        cardId: "transferred-card-uuid",
        authorId: "user-1",
        parentCommentId: "cmt-transferred-root",
        deleted: false,
        body: "Second transferred reply",
        createdAt: 1700000004000,
        updatedAt: 1700000004000,
      },
    ]);
    const retryRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify(importPayload),
    });
    expect(retryRes.status).toBe(200);
    const retryData = await retryRes.json<{
      receipt: { taskNumber: number; cardId: string };
      existingReceipt?: boolean;
    }>();
    expect(retryData.receipt.taskNumber).toBe(2);
    expect(retryData.existingReceipt).toBe(true);

    // Receipt-first check ensures retry succeeds even if destination column is deleted/archived
    destClient.send({
      type: "column.delete",
      mutationId: "dst-col-del-after-import",
      id: "col-dest",
    });
    await awaitBroadcast(destClient, "dst-col-del-after-import");

    const retryAfterColDeleteRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify(importPayload),
    });
    expect(retryAfterColDeleteRes.status).toBe(200);
    const retryAfterColDeleteData = await retryAfterColDeleteRes.json<{
      receipt: { taskNumber: number };
      existingReceipt?: boolean;
    }>();
    expect(retryAfterColDeleteData.receipt.taskNumber).toBe(2);
    expect(retryAfterColDeleteData.existingReceipt).toBe(true);

    // Strict validation rejects malformed internal payloads
    const invalidPayloadRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify({
        transferId: "xfer-invalid",
        sourceBoardId: "source-board-123",
        destinationColumnId: "col-dest",
        assigneeId: null,
        bundle: {
          ...bundle,
          checklistItems: [
            {
              id: "chk-wrong-card",
              cardId: "mismatched-card-id",
              text: "Invalid owner",
              completed: 0,
              position: "a0",
              createdAt: 1700000001000,
            },
          ],
        },
      }),
    });
    expect(invalidPayloadRes.status).toBe(400);
  });
  it("finalize cascades card aggregate, enqueues source R2 attachment cleanup, treats missing card as idempotent", async () => {
    const sourceBoard = "board-transfer-finalize";
    const client = await connect(sourceBoard);
    await snapshotOf(client);

    client.send({
      type: "column.create",
      mutationId: "fin-col",
      id: "col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(client, "fin-col");

    client.send({
      type: "card.create",
      mutationId: "fin-c1",
      id: "card-fin",
      columnId: "col-1",
      title: "Fin Card",
      position: "a0",
    });
    await awaitBroadcast(client, "fin-c1");

    const attachmentId = crypto.randomUUID();
    await stageAttachment(sourceBoard, attachmentId, { contentType: "application/octet-stream" });
    client.send({
      type: "attachment.create",
      mutationId: "fin-att",
      id: attachmentId,
      cardId: "card-fin",
      fileName: "file.bin",
      contentType: "application/octet-stream",
      size: 3,
    });
    await awaitBroadcast(client, "fin-att");

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(sourceBoard));
    const transferId = "xfer-fin-1";
    const destBoard = "board-transfer-finalize-dest";

    // Prepare to lock
    const prepRes = await stub.fetch("https://board.internal/internal/card-transfer/prepare", {
      method: "POST",
      headers: await transferHeaders(sourceBoard),
      body: JSON.stringify({ transferId, cardId: "card-fin", destinationBoardId: destBoard }),
    });
    expect(prepRes.status).toBe(200);

    // Finalize
    const finRes = await stub.fetch("https://board.internal/internal/card-transfer/finalize", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: sourceBoard,
      },
      body: JSON.stringify({ transferId, cardId: "card-fin" }),
    });
    expect(finRes.status).toBe(200);

    // A live socket is told the card is gone with archive.purged: a snapshot would read to it as a reconnect.
    const afterFin = await framesThrough(client, (m) => m.type === "archive.purged" || m.type === "snapshot");
    expect(afterFin.at(-1)).toEqual({ type: "archive.purged", cardIds: ["card-fin"] });

    // Attachment cleanup drains source R2 object
    const sourceObjectKey = attachmentObjectKey(sourceBoard, attachmentId);
    await expectObjectDeleted(sourceObjectKey);
    // Idempotent retry of finalize succeeds with 200
    const finRetryRes = await stub.fetch("https://board.internal/internal/card-transfer/finalize", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: sourceBoard,
      },
      body: JSON.stringify({ transferId, cardId: "card-fin" }),
    });
    expect(finRetryRes.status).toBe(200);
    // The replay found the card already gone, so it sent nothing: the next frame is the next mutation's.
    client.send({ type: "column.create", mutationId: "fin-after", id: "col-after", title: "After", position: "a1" });
    const afterReplay = await framesThrough(client, (m) => "mutationId" in m && m.mutationId === "fin-after");
    expect(afterReplay.map((m) => m.type)).not.toContain("archive.purged");
    expect(afterReplay.map((m) => m.type)).not.toContain("snapshot");
  });
  it("end-to-end card transfer preserves non-default taskType from source prepare through destination import", async () => {
    const sourceBoard = "board-xfer-e2e-source";
    const destBoard = "board-xfer-e2e-dest";
    const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(sourceBoard));
    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destBoard));

    // Setup source board with column and non-default taskType card
    const sourceClient = await connect(sourceBoard);
    await snapshotOf(sourceClient);
    sourceClient.send({ type: "column.create", mutationId: "s-col", id: "col-src", title: "Backlog", position: "a0" });
    await awaitBroadcast(sourceClient, "s-col");

    sourceClient.send({
      type: "card.create",
      mutationId: "s-card",
      id: "card-e2e-xfer",
      columnId: "col-src",
      title: "E2E Spike Card",
      position: "a0",
    });
    await awaitBroadcast(sourceClient, "s-card");

    sourceClient.send({ type: "card.retype", mutationId: "s-retype", id: "card-e2e-xfer", taskType: "spike" });
    await awaitBroadcast(sourceClient, "s-retype");

    // Setup destination board with column
    const destClient = await connect(destBoard);
    await snapshotOf(destClient);
    destClient.send({ type: "column.create", mutationId: "d-col", id: "col-dst", title: "Todo", position: "a0" });
    await awaitBroadcast(destClient, "d-col");

    // 1. Prepare on source board: extracts bundle directly from source DO storage
    const transferId = "xfer-e2e-spike-1";
    const prepRes = await sourceStub.fetch("https://board.internal/internal/card-transfer/prepare", {
      method: "POST",
      headers: await transferHeaders(sourceBoard),
      body: JSON.stringify({ transferId, cardId: "card-e2e-xfer", destinationBoardId: destBoard }),
    });
    expect(prepRes.status).toBe(200);
    const { bundle } = await prepRes.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();
    expect(bundle.card.taskType).toBe("spike");

    // 2. Import into destination board: passes the exact prepared bundle from source
    const importRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify({
        transferId,
        sourceBoardId: sourceBoard,
        destinationColumnId: "col-dst",
        assigneeId: null,
        bundle,
      }),
    });
    expect(importRes.status).toBe(200);

    // 3. Verify destination snapshot contains the imported card with preserved non-default taskType
    const destSnapshot = await snapshotOf(await connect(destBoard));
    const importedCard = destSnapshot.cards.find((c) => c.id === "card-e2e-xfer");
    expect(importedCard).toBeDefined();
    expect(importedCard?.taskType).toBe("spike");
    expect(importedCard?.title).toBe("E2E Spike Card");
    expect(importedCard?.columnId).toBe("col-dst");

    sourceClient.close();
    destClient.close();
  });
  it("expired lease import returns 409 and leaves card/checklist/attachment rows absent and task counter unchanged", async () => {
    const destBoard = "board-import-expired-lease";
    const destClient = await connect(destBoard);
    await snapshotOf(destClient);

    destClient.send({
      type: "column.create",
      mutationId: "c-dst",
      id: "col-dst",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(destClient, "c-dst");

    destClient.send({
      type: "card.create",
      mutationId: "card-init",
      id: "card-dest-existing",
      columnId: "col-dst",
      title: "Existing Card",
      position: "a0",
    });
    await awaitBroadcast(destClient, "card-init");

    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destBoard));
    const initialTaskNumber = await runInDurableObject(
      destStub,
      (_instance, state) =>
        state.storage.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'next_task_number'").toArray()[0]
          ?.value,
    );
    expect(initialTaskNumber).toBe(2);

    const cardId = "transferred-expired-card";
    const attachmentId = "00000000-0000-4000-8000-0000000000ee";
    const checkId = "chk-expired-1";
    const transferId = "xfer-expired-lease-1";
    const transferKey = attachmentTransferObjectKey(destBoard, transferId, attachmentId);

    const bundle = {
      card: {
        id: cardId,
        columnId: "col-dst",
        title: "Card with expired attachment lease",
        description: "Must be completely rolled back",
        position: "a0",
        taskNumber: 1,
        priority: "high" as const,
        taskType: "task" as const,
        dueDate: null,
        subtaskDone: false,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        assigneeId: null,
      },
      checklistItems: [
        {
          id: checkId,
          cardId,
          text: "Checklist item that must not persist",
          done: false,
          position: "a0",
        },
      ],
      comments: [],
      attachments: [
        {
          id: attachmentId,
          cardId,
          fileName: "expired.pdf",
          contentType: "application/pdf",
          size: 2048,
          objectKey: transferKey,
        },
      ],
      labels: [],
      activities: [],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
    };

    // Stage the attachment, but expire its lease immediately in SQLite
    const stageRes = await destStub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: destBoard,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attachmentId,
        contentType: "application/pdf",
        size: 2048,
        objectKey: transferKey,
      }),
    });
    expect(stageRes.status).toBe(204);

    // Expire the staging lease
    await runInDurableObject(destStub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ? WHERE object_key = ?",
        Date.now() - 5000,
        transferKey,
      );
    });

    // Attempt import with expired lease
    const importRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify({
        transferId,
        sourceBoardId: "source-board-123",
        destinationColumnId: "col-dst",
        assigneeId: null,
        bundle,
      }),
    });
    expect(importRes.status).toBe(409);
    const errData = await importRes.json<{ error: string }>();
    expect(errData.error).toBe("attachment staging lease expired before import");

    // Assert atomic rollback in SQLite storage: card, checklist, attachment rows are completely absent
    const storageState = await runInDurableObject(destStub, (_instance, state) => {
      const sql = state.storage.sql;
      return {
        cardCount: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM cards WHERE id = ?", cardId).toArray()[0]
          ?.count,
        checklistCount: sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM checklist_items WHERE id = ?", checkId)
          .toArray()[0]?.count,
        attachmentCount: sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM attachments WHERE id = ?", attachmentId)
          .toArray()[0]?.count,
        receiptCount: sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM card_transfer_receipts WHERE transfer_id = ?",
            transferId,
          )
          .toArray()[0]?.count,
        nextTaskNumber: sql
          .exec<{ value: number }>("SELECT value FROM meta WHERE key = 'next_task_number'")
          .toArray()[0]?.value,
      };
    });

    expect(storageState.cardCount).toBe(0);
    expect(storageState.checklistCount).toBe(0);
    expect(storageState.attachmentCount).toBe(0);
    expect(storageState.receiptCount).toBe(0);
    expect(storageState.nextTaskNumber).toBe(2);

    destClient.close();
  });
  it("fresh transfer U import consumes only U's scoped lease and aborted T's exact scoped key remains for eventual cleanup/deletion", async () => {
    const destBoard = "board-transfer-u-consumes-only-u";
    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destBoard));
    const destClient = await connect(destBoard);
    await snapshotOf(destClient);

    destClient.send({
      type: "column.create",
      mutationId: "dst-col",
      id: "col-dst",
      title: "Dest Column",
      position: "a0",
    });
    await awaitBroadcast(destClient, "dst-col");

    const attId = "00000000-0000-4000-8000-0000000000c7";
    const transferIdT = "00000000-0000-4000-8000-000000000001";
    const transferIdU = "00000000-0000-4000-8000-000000000002";

    const keyT = attachmentTransferObjectKey(destBoard, transferIdT, attId);
    const keyU = attachmentTransferObjectKey(destBoard, transferIdU, attId);

    // Stage both T and U in destination board
    const stageResT = await destStub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: destBoard,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "image/png",
        size: 10,
        objectKey: keyT,
      }),
    });
    expect(stageResT.status).toBe(204);
    await env.ATTACHMENTS.put(keyT, Uint8Array.of(10, 20, 30));

    const stageResU = await destStub.fetch(`https://board.internal${STAGE_ATTACHMENT_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: destBoard,
        [INTERNAL_USER_ID_HEADER]: "test-user",
      },
      body: JSON.stringify({
        id: attId,
        contentType: "image/png",
        size: 10,
        objectKey: keyU,
      }),
    });
    expect(stageResU.status).toBe(204);
    await env.ATTACHMENTS.put(keyU, Uint8Array.of(40, 50, 60));

    // Prepare import bundle for transfer U
    const bundle = {
      card: {
        id: "transferred-card-u",
        columnId: "col-dst",
        title: "Card U",
        description: "Transferred card",
        position: "a0",
        taskNumber: 1,
        priority: "medium" as const,
        taskType: "task" as const,
        dueDate: null,
        subtaskDone: false,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        assigneeId: null,
      },
      checklistItems: [],
      comments: [],
      attachments: [
        {
          id: attId,
          cardId: "transferred-card-u",
          fileName: "file.png",
          contentType: "image/png",
          size: 10,
          objectKey: `source-board-u/${attId}`,
        },
      ],
      labels: [],
      activities: [],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
    };

    // Import transfer U
    const importRes = await destStub.fetch("https://board.internal/internal/card-transfer/import", {
      method: "POST",
      headers: await transferHeaders(destBoard),
      body: JSON.stringify({
        transferId: transferIdU,
        sourceBoardId: "source-board-u",
        destinationColumnId: "col-dst",
        assigneeId: null,
        bundle,
      }),
    });
    expect(importRes.status).toBe(200);

    // Verify destination storage:
    // 1. attachments table has the card's attachment pointing to keyU
    // 2. attachment_cleanup NO LONGER has keyU (it was consumed)
    // 3. attachment_cleanup STILL HAS keyT (it was preserved and not purged by U's import)
    const cleanupState = await runInDurableObject(destStub, (_instance, state) => {
      const sql = state.storage.sql;
      return {
        attObjectKey: sql
          .exec<{ object_key: string }>("SELECT object_key FROM attachments WHERE id = ?", attId)
          .toArray()[0]?.object_key,
        cleanupRows: sql
          .exec<{ objectKey: string; reason: string }>(
            "SELECT object_key AS objectKey, reason FROM attachment_cleanup ORDER BY object_key",
          )
          .toArray(),
      };
    });

    expect(cleanupState.attObjectKey).toBe(keyU);
    expect(cleanupState.cleanupRows).toEqual([{ objectKey: keyT, reason: "staged" }]);

    // Both R2 objects are still present in storage
    expect(await env.ATTACHMENTS.head(keyT)).not.toBeNull();
    expect(await env.ATTACHMENTS.head(keyU)).not.toBeNull();

    // Now simulate T's staging lease expiring
    await runInDurableObject(destStub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE attachment_cleanup SET delete_after = ? WHERE object_key = ?",
        Date.now() - 1,
        keyT,
      );
    });

    // Run alarm to drain expired cleanup
    await runInDurableObject(destStub, async (instance) => {
      const testInstance = asBoardDOWithBucket(instance);
      await testInstance.alarm();
    });

    // T's exact transfer-scoped key is deleted from R2 and cleanup queue
    await expectObjectDeleted(keyT);
    const finalCleanup = await runInDurableObject(
      destStub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ objectKey: string; reason: string; deletedAt: number | null }>(
            "SELECT object_key AS objectKey, reason, deleted_at AS deletedAt FROM attachment_cleanup WHERE object_key = ?",
            keyT,
          )
          .toArray()[0],
    );
    expect(finalCleanup).toEqual({
      objectKey: keyT,
      reason: "deleted",
      deletedAt: expect.any(Number),
    });
    expect(finalCleanup?.deletedAt).not.toBeNull();

    // U's transfer-scoped key is completely intact in R2 and attachments table
    expect(await env.ATTACHMENTS.head(keyU)).not.toBeNull();
    const finalAtt = await runInDurableObject(
      destStub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ object_key: string }>("SELECT object_key FROM attachments WHERE id = ?", attId)
          .toArray()[0]?.object_key,
    );
    expect(finalAtt).toBe(keyU);

    await env.ATTACHMENTS.delete(keyU);
    destClient.close();
  });

  it("establishing board identity via HTTP wakes recovery of an expired lock", async () => {
    const sourceBoard = "board-lock-rec-src";
    const destBoard = "board-lock-rec-dst";

    // Ensure both boards and their owner exist in D1 so the destination answers,
    // and the ownership trigger succeeds.
    await seedIdentity(sourceBoard, "owner-1");
    await seedIdentity(destBoard, "owner-1");
    const destClient = await connect(destBoard);
    await snapshotOf(destClient);
    destClient.send({ type: "column.create", mutationId: "c-dst", id: "col-dst", title: "Dst Col", position: "a0" });
    await awaitBroadcast(destClient, "c-dst");

    const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(sourceBoard));
    const sourceClient = await connect(sourceBoard);
    await snapshotOf(sourceClient);
    sourceClient.send({ type: "column.create", mutationId: "c-src", id: "col-src", title: "Src Col", position: "a0" });
    await awaitBroadcast(sourceClient, "c-src");
    sourceClient.send({
      type: "card.create",
      mutationId: "c-card",
      id: "card-rec-1",
      columnId: "col-src",
      title: "Rec Card",
      position: "a0",
    });
    await awaitBroadcast(sourceClient, "c-card");

    const transferId = "xfer-lock-rec-1";
    const now = Date.now();

    // Setup an expired lock and clear meta.board_id
    await runInDurableObject(sourceStub, (_instance, state) => {
      // Remove board_id from meta to simulate a DO that hasn't established its board identity
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'board_id'");
      // Insert an expired lock whose destination never imported the card
      state.storage.sql.exec(
        `INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at)
         VALUES ('card-rec-1', ?, ?, 'prepared', ?)`,
        transferId,
        destBoard,
        now - 10_000,
      );
      // Delete any pre-existing alarm
      state.storage.deleteAlarm();
    });

    // Verify initial preconditions: board_id missing, lock is present
    const preCheck = await runInDurableObject(sourceStub, (_instance, state) => ({
      boardId: state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'board_id'").toArray()[0]
        ?.value,
      lockCount: state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM card_transfer_locks WHERE card_id = 'card-rec-1'")
        .toArray()[0]?.count,
    }));
    expect(preCheck.boardId).toBeUndefined();
    expect(preCheck.lockCount).toBe(1);

    // Send HTTP request that sets INTERNAL_BOARD_ID_HEADER, establishing board identity
    const reqRes = await sourceStub.fetch(
      "https://board.internal/internal/attachments/key/00000000-0000-4000-8000-000000000000",
      {
        headers: {
          [INTERNAL_BOARD_ID_HEADER]: sourceBoard,
        },
      },
    );
    expect(reqRes.status).toBe(404);

    // The HTTP request establishes meta.board_id, schedules alarm at Date.now(), and executes recoverExpiredTransferLocks
    // Verify meta.board_id was populated
    const postBoardId = await runInDurableObject(
      sourceStub,
      (_instance, state) =>
        state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'board_id'").toArray()[0]?.value,
    );
    expect(postBoardId).toBe(sourceBoard);

    // The HTTP request establishes meta.board_id and immediately wakes recovery for the expired lock
    // If not already settled by waitUntil, running alarm ensures completion
    await runInDurableObject(sourceStub, async (instance) => {
      await instance.alarm();
    });

    const postLockCount = await runInDurableObject(
      sourceStub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM card_transfer_locks WHERE card_id = 'card-rec-1'")
          .toArray()[0]?.count,
    );
    expect(postLockCount).toBe(0);
    // Card is unfenced: mutations now succeed
    sourceClient.send({
      type: "card.update",
      mutationId: "mut-unfenced",
      id: "card-rec-1",
      title: "Successfully unfenced after recovery",
    });
    await awaitBroadcast(sourceClient, "mut-unfenced");

    sourceClient.close();
    destClient.close();
  });
});

describe("F2/F7: card transfer lock and receipt lifecycle regression", () => {
  it("blocks writes while any transfer lock exists, even if expired", async () => {
    const board = "board-f2-expired-lock";
    const client = await connect(board);
    await snapshotOf(client);

    client.send({ type: "column.create", mutationId: "f2-c1", id: "col-1", title: "Col", position: "a0" });
    await awaitBroadcast(client, "f2-c1");
    client.send({
      type: "card.create",
      mutationId: "f2-card1",
      id: "card-f2-1",
      columnId: "col-1",
      title: "Initial Title",
      position: "a0",
    });
    await awaitBroadcast(client, "f2-card1");

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const prepRes = await stub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(board),
      body: JSON.stringify({ transferId: "xfer-f2-test", cardId: "card-f2-1", destinationBoardId: "dest-board" }),
    });
    expect(prepRes.status).toBe(200);

    // Force the lock to be expired in storage
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE card_transfer_locks SET expires_at = ? WHERE card_id = 'card-f2-1'",
        Date.now() - 100_000,
      );
    });

    // Writes must remain blocked while any lock row exists
    client.send({
      type: "card.update",
      mutationId: "mut-f2-up-fail",
      id: "card-f2-1",
      title: "New Title While Lock Expired",
    });
    const upErr = await awaitError(client, "mut-f2-up-fail");
    expect(upErr.message).toBe("card transfer in progress");

    client.send({
      type: "card.move",
      mutationId: "mut-f2-mv-fail",
      id: "card-f2-1",
      columnId: "col-1",
      position: "a99",
    });
    const mvErr = await awaitError(client, "mut-f2-mv-fail");
    expect(mvErr.message).toBe("card transfer in progress");

    client.close();
  });

  it("recovers expired transfer for committed destination by deleting source aggregate", async () => {
    const srcBoard = "board-f2-comm-src";
    const dstBoard = "board-f2-comm-dst";
    const srcStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(srcBoard));
    const dstStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(dstBoard));

    const srcClient = await connect(srcBoard);
    await snapshotOf(srcClient);
    srcClient.send({ type: "column.create", mutationId: "s-c", id: "sc-1", title: "Backlog", position: "a0" });
    await awaitBroadcast(srcClient, "s-c");
    srcClient.send({
      type: "card.create",
      mutationId: "s-k",
      id: "card-comm-1",
      columnId: "sc-1",
      title: "Committed Card",
      position: "a0",
    });
    await awaitBroadcast(srcClient, "s-k");

    const dstClient = await connect(dstBoard);
    await snapshotOf(dstClient);
    dstClient.send({ type: "column.create", mutationId: "d-c", id: "dc-1", title: "Todo", position: "a0" });
    await awaitBroadcast(dstClient, "d-c");

    const transferId = "xfer-comm-exp-1";
    const prepRes = await srcStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(srcBoard),
      body: JSON.stringify({ transferId, cardId: "card-comm-1", destinationBoardId: dstBoard }),
    });
    const { bundle } = await prepRes.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();

    const importRes = await dstStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(dstBoard),
      body: JSON.stringify({
        transferId,
        sourceBoardId: srcBoard,
        destinationColumnId: "dc-1",
        assigneeId: null,
        bundle,
      }),
    });
    expect(importRes.status).toBe(200);

    // Advance source lock timestamp to the past
    await runInDurableObject(srcStub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE card_transfer_locks SET expires_at = ? WHERE card_id = 'card-comm-1'",
        Date.now() - 100_000,
      );
    });

    // Trigger alarm on source DO to run recoverExpiredTransferLocks
    await runInDurableObject(srcStub, async (instance) => {
      await instance.alarm();
    });

    // Source aggregate and lock are cleaned up
    const srcCards = await runInDurableObject(srcStub, (_instance, state) =>
      state.storage.sql.exec("SELECT id FROM cards WHERE id = 'card-comm-1'").toArray(),
    );
    expect(srcCards).toHaveLength(0);
    const srcLocks = await runInDurableObject(srcStub, (_instance, state) =>
      state.storage.sql.exec("SELECT card_id FROM card_transfer_locks WHERE card_id = 'card-comm-1'").toArray(),
    );
    expect(srcLocks).toHaveLength(0);

    // Destination card survives intact
    const dstCards = await runInDurableObject(dstStub, (_instance, state) =>
      state.storage.sql.exec<{ id: string }>("SELECT id FROM cards WHERE id = 'card-comm-1'").toArray(),
    );
    expect(dstCards).toHaveLength(1);

    srcClient.close();
    dstClient.close();
  });

  it("recovers expired transfer for uncommitted destination by clearing lock and keeping source card intact", async () => {
    const srcBoard = "board-f2-uncomm-src";
    const dstBoard = "board-f2-uncomm-dst";
    const srcStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(srcBoard));

    const srcClient = await connect(srcBoard);
    await snapshotOf(srcClient);
    srcClient.send({ type: "column.create", mutationId: "su-c", id: "suc-1", title: "Backlog", position: "a0" });
    await awaitBroadcast(srcClient, "su-c");
    srcClient.send({
      type: "card.create",
      mutationId: "su-k",
      id: "card-uncomm-1",
      columnId: "suc-1",
      title: "Safe Source Card",
      position: "a0",
    });
    await awaitBroadcast(srcClient, "su-k");

    const dstClient = await connect(dstBoard);
    await snapshotOf(dstClient);
    dstClient.send({ type: "column.create", mutationId: "du-c", id: "duc-1", title: "Todo", position: "a0" });
    await awaitBroadcast(dstClient, "du-c");

    // Prepare transfer but NEVER call import on destination
    const transferId = "xfer-uncomm-exp-1";
    await srcStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(srcBoard),
      body: JSON.stringify({ transferId, cardId: "card-uncomm-1", destinationBoardId: dstBoard }),
    });

    // Advance source lock timestamp to the past
    await runInDurableObject(srcStub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE card_transfer_locks SET expires_at = ? WHERE card_id = 'card-uncomm-1'",
        Date.now() - 100_000,
      );
    });

    // Trigger alarm on source DO
    await runInDurableObject(srcStub, async (instance) => {
      await instance.alarm();
    });

    // Source lock is cleared, but source card is PRESERVED
    const srcLocks = await runInDurableObject(srcStub, (_instance, state) =>
      state.storage.sql.exec("SELECT card_id FROM card_transfer_locks WHERE card_id = 'card-uncomm-1'").toArray(),
    );
    expect(srcLocks).toHaveLength(0);

    const srcCards = await runInDurableObject(srcStub, (_instance, state) =>
      state.storage.sql
        .exec<{ id: string; title: string }>("SELECT id, title FROM cards WHERE id = 'card-uncomm-1'")
        .toArray(),
    );
    expect(srcCards).toHaveLength(1);
    expect(srcCards[0]?.title).toBe("Safe Source Card");

    // Card can now be edited again
    srcClient.send({
      type: "card.update",
      mutationId: "mut-after-uncomm-recover",
      id: "card-uncomm-1",
      title: "Updated After Uncommitted Recovery",
    });
    await awaitBroadcast(srcClient, "mut-after-uncomm-recover");

    srcClient.close();
    dstClient.close();
  });

  it("supports same transfer retry across prepare, import, and finalize idempotently", async () => {
    const srcBoard = "board-f2-retry-src";
    const dstBoard = "board-f2-retry-dst";
    const srcStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(srcBoard));
    const dstStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(dstBoard));

    const srcClient = await connect(srcBoard);
    await snapshotOf(srcClient);
    srcClient.send({ type: "column.create", mutationId: "sr-c", id: "src-1", title: "Backlog", position: "a0" });
    await awaitBroadcast(srcClient, "sr-c");
    srcClient.send({
      type: "card.create",
      mutationId: "sr-k",
      id: "card-retry-1",
      columnId: "src-1",
      title: "Retry Card",
      position: "a0",
    });
    await awaitBroadcast(srcClient, "sr-k");

    const dstClient = await connect(dstBoard);
    await snapshotOf(dstClient);
    dstClient.send({ type: "column.create", mutationId: "dr-c", id: "drc-1", title: "Todo", position: "a0" });
    await awaitBroadcast(dstClient, "dr-c");

    const transferId = "xfer-retry-idempotent-1";
    const prepRes1 = await srcStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(srcBoard),
      body: JSON.stringify({ transferId, cardId: "card-retry-1", destinationBoardId: dstBoard }),
    });
    expect(prepRes1.status).toBe(200);
    const { bundle } = await prepRes1.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();

    // Retry prepare with same transferId
    const prepRes2 = await srcStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(srcBoard),
      body: JSON.stringify({ transferId, cardId: "card-retry-1", destinationBoardId: dstBoard }),
    });
    expect(prepRes2.status).toBe(200);

    // Import into destination
    const importPayload = {
      transferId,
      sourceBoardId: srcBoard,
      destinationColumnId: "drc-1",
      assigneeId: null,
      bundle,
    };
    const importRes1 = await dstStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(dstBoard),
      body: JSON.stringify(importPayload),
    });
    expect(importRes1.status).toBe(200);
    // A first import tells the destination's live sockets with the card, not a snapshot.
    await framesThrough(dstClient, (m) => m.type === "card.imported");

    // Retry import with same transferId
    const importRes2 = await dstStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(dstBoard),
      body: JSON.stringify(importPayload),
    });
    expect(importRes2.status).toBe(200);
    const importBody2 = await importRes2.json<{ existingReceipt?: boolean }>();
    expect(importBody2.existingReceipt).toBe(true);
    // The replay changed nothing, so it sent nothing: the next frame is the next mutation's.
    dstClient.send({ type: "column.create", mutationId: "dr-after", id: "drc-2", title: "After", position: "a1" });
    const afterImportReplay = await framesThrough(dstClient, (m) => "mutationId" in m && m.mutationId === "dr-after");
    expect(afterImportReplay.map((m) => m.type)).not.toContain("snapshot");

    // Finalize on source
    const finRes1 = await srcStub.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: srcBoard },
      body: JSON.stringify({ transferId, cardId: "card-retry-1" }),
    });
    expect(finRes1.status).toBe(200);

    // Retry finalize on source
    const finRes2 = await srcStub.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: srcBoard },
      body: JSON.stringify({ transferId, cardId: "card-retry-1" }),
    });
    expect(finRes2.status).toBe(200);

    srcClient.close();
    dstClient.close();
  });

  it("allows cyclic transfers A→B→A→B with distinct transfer IDs without receipt conflict", async () => {
    const boardA = "board-f7-cycle-a";
    const boardB = "board-f7-cycle-b";
    const stubA = env.BOARD_DO.get(env.BOARD_DO.idFromName(boardA));
    const stubB = env.BOARD_DO.get(env.BOARD_DO.idFromName(boardB));

    const clientA = await connect(boardA);
    await snapshotOf(clientA);
    clientA.send({ type: "column.create", mutationId: "ca-1", id: "col-a", title: "A Col", position: "a0" });
    await awaitBroadcast(clientA, "ca-1");
    clientA.send({
      type: "card.create",
      mutationId: "ca-card",
      id: "card-cycle",
      columnId: "col-a",
      title: "Cyclic Card",
      position: "a0",
    });
    await awaitBroadcast(clientA, "ca-card");

    const clientB = await connect(boardB);
    await snapshotOf(clientB);
    clientB.send({ type: "column.create", mutationId: "cb-1", id: "col-b", title: "B Col", position: "a0" });
    await awaitBroadcast(clientB, "cb-1");

    // Transfer 1: A -> B with transferId "cycle-xfer-1"
    const p1 = await stubA.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardA),
      body: JSON.stringify({ transferId: "cycle-xfer-1", cardId: "card-cycle", destinationBoardId: boardB }),
    });
    const { bundle: b1 } = await p1.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();
    const i1 = await stubB.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardB),
      body: JSON.stringify({
        transferId: "cycle-xfer-1",
        sourceBoardId: boardA,
        destinationColumnId: "col-b",
        assigneeId: null,
        bundle: b1,
      }),
    });
    expect(i1.status).toBe(200);
    const f1 = await stubA.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: boardA },
      body: JSON.stringify({ transferId: "cycle-xfer-1", cardId: "card-cycle" }),
    });
    expect(f1.status).toBe(200);

    // Transfer 2: B -> A with transferId "cycle-xfer-2"
    const p2 = await stubB.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardB),
      body: JSON.stringify({ transferId: "cycle-xfer-2", cardId: "card-cycle", destinationBoardId: boardA }),
    });
    const { bundle: b2 } = await p2.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();
    const i2 = await stubA.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardA),
      body: JSON.stringify({
        transferId: "cycle-xfer-2",
        sourceBoardId: boardB,
        destinationColumnId: "col-a",
        assigneeId: null,
        bundle: b2,
      }),
    });
    expect(i2.status).toBe(200);
    const f2 = await stubB.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: boardB },
      body: JSON.stringify({ transferId: "cycle-xfer-2", cardId: "card-cycle" }),
    });
    expect(f2.status).toBe(200);

    // Transfer 3: A -> B again with transferId "cycle-xfer-3"
    // Under the F7 defect, B would reject this with 409 because of historical receipt for (boardA, card-cycle).
    const p3 = await stubA.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardA),
      body: JSON.stringify({ transferId: "cycle-xfer-3", cardId: "card-cycle", destinationBoardId: boardB }),
    });
    const { bundle: b3 } = await p3.json<{ bundle: z.infer<typeof PreparedCardTransferBundleSchema> }>();
    const i3 = await stubB.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(boardB),
      body: JSON.stringify({
        transferId: "cycle-xfer-3",
        sourceBoardId: boardA,
        destinationColumnId: "col-b",
        assigneeId: null,
        bundle: b3,
      }),
    });
    expect(i3.status).toBe(200);
    const f3 = await stubA.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: boardA },
      body: JSON.stringify({ transferId: "cycle-xfer-3", cardId: "card-cycle" }),
    });
    expect(f3.status).toBe(200);

    // Verify card is on Board B and not on Board A
    const bCards = await runInDurableObject(stubB, (_instance, state) =>
      state.storage.sql.exec<{ id: string }>("SELECT id FROM cards WHERE id = 'card-cycle'").toArray(),
    );
    expect(bCards).toHaveLength(1);

    const aCards = await runInDurableObject(stubA, (_instance, state) =>
      state.storage.sql.exec<{ id: string }>("SELECT id FROM cards WHERE id = 'card-cycle'").toArray(),
    );
    expect(aCards).toHaveLength(0);

    clientA.close();
    clientB.close();
  });
});

describe("transfer regressions", () => {
  for (const committed of [false, true]) {
    for (const restart of [false, true]) {
      it(`settles ${committed ? "committed" : "uncommitted"} transfers after destination deletion${restart ? " and restart" : ""}`, async () => {
        const suffix = `${committed}-${restart}`;
        const source = `regression-delete-source-${suffix}`,
          destination = `regression-delete-destination-${suffix}`;
        const a = await connect(source);
        await snapshotOf(a);
        await seedCard(a, "regression-delete");
        const b = await connect(destination);
        await snapshotOf(b);
        b.send({ type: "column.create", mutationId: "destination-column", id: "col-1", title: "Todo", position: "a0" });
        await awaitBroadcast(b, "destination-column");
        const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(source));
        let destinationStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
        const transferId = "regression-delete-transfer";
        const prepared = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
          method: "POST",
          headers: await transferHeaders(source),
          body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destination }),
        });
        expect(prepared.status).toBe(200);
        const { bundle } = await prepared.json<{ bundle: unknown }>();
        if (committed) {
          const imported = await destinationStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
            method: "POST",
            headers: await transferHeaders(destination),
            body: JSON.stringify({ transferId, sourceBoardId: source, destinationColumnId: "col-1", bundle }),
          });
          expect(imported.status).toBe(200);
        }
        expect(
          (
            await destinationStub.fetch(`https://board.internal${DELETE_BOARD_PATH}`, {
              method: "POST",
              headers: { [INTERNAL_BOARD_ID_HEADER]: destination },
            })
          ).status,
        ).toBe(204);
        if (restart) {
          await expect(
            runInDurableObject(destinationStub, (_instance, state) => state.abort("restart")),
          ).rejects.toThrow();
          destinationStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
        }
        expect(
          (
            await destinationStub.fetch("https://board.internal/ws", {
              headers: {
                Upgrade: "websocket",
                [INTERNAL_BOARD_ID_HEADER]: destination,
                [INTERNAL_USER_ID_HEADER]: "test-user",
              },
            })
          ).status,
        ).toBe(410);
        const settled = await destinationStub.fetch(`https://board.internal${CARD_TRANSFER_ABORT_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: destination },
          body: JSON.stringify({ transferId, sourceBoardId: source, cardId: "card-1" }),
        });
        expect(settled.status).toBe(200);
        expect(await settled.json()).toMatchObject({ committed, receipt: { taskNumber: committed ? 1 : -1 } });
        await runInDurableObject(sourceStub, async (instance, state) => {
          state.storage.sql.exec("UPDATE card_transfer_locks SET expires_at = 0");
          await instance.alarm();
        });
        const outcome = await runInDurableObject(sourceStub, (_instance, state) => ({
          cards: state.storage.sql.exec("SELECT id FROM cards").toArray(),
          locks: state.storage.sql.exec("SELECT card_id FROM card_transfer_locks").toArray(),
          operations: state.storage.sql.exec("SELECT state FROM card_transfer_operations").toArray(),
        }));
        expect(outcome).toEqual({
          cards: committed ? [] : [{ id: "card-1" }],
          locks: [],
          operations: [{ state: committed ? "finalized" : "aborted" }],
        });
        const receipt = await destinationStub.fetch(`https://board.internal${CARD_TRANSFER_RECEIPT_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: destination },
          body: JSON.stringify({ transferId, sourceBoardId: source, cardId: "card-1" }),
        });
        expect(receipt.status).toBe(committed ? 200 : 410);
        const lateId = crypto.randomUUID();
        const lateKey = attachmentObjectKey(destination, lateId);
        await env.ATTACHMENTS.put(lateKey, "late upload");
        const reconciled = await destinationStub.fetch(`https://board.internal${RECONCILE_ATTACHMENTS_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: destination },
          body: JSON.stringify({ objects: [{ key: lateKey, attachmentId: lateId }] }),
        });
        expect(reconciled.status).toBe(200);
        await expectObjectDeleted(lateKey);
      });
    }
  }

  it("transfers every checklist item after ordinary editing exceeds 500 items", async () => {
    const source = "regression-large-source",
      destination = "regression-large-destination";
    const a = await connect(source);
    await snapshotOf(a);
    await seedCard(a, "large");
    const b = await connect(destination);
    await snapshotOf(b);
    b.send({ type: "column.create", mutationId: "large-col", id: "col-1", title: "Todo", position: "a0" });
    await awaitBroadcast(b, "large-col");
    const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(source));
    const destinationStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
    await runInDurableObject(sourceStub, (_instance, state) => {
      for (let i = 0; i < 500; i++)
        state.storage.sql.exec(
          "INSERT INTO checklist_items(id,card_id,text,done,position) VALUES(?, 'card-1', ?, 0, 'a0')",
          `item-${i}`,
          `Item ${i}`,
        );
    });
    a.send({
      type: "checklist.create",
      mutationId: "item-501",
      id: "item-500",
      cardId: "card-1",
      text: "Last item",
      position: "a1",
    });
    await awaitBroadcast(a, "item-501");
    const transferId = "large-transfer";
    const prepared = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(source),
      body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destination }),
    });
    expect(prepared.status).toBe(200);
    const { bundle } = await prepared.json<{ bundle: unknown }>();
    const imported = await destinationStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(destination),
      body: JSON.stringify({ transferId, sourceBoardId: source, destinationColumnId: "col-1", bundle }),
    });
    expect(imported.status).toBe(200);
    const snapshot = await snapshotOf(await connect(destination));
    expect(snapshot.checklistItems).toHaveLength(501);
    expect(snapshot.checklistItems.find((item) => item.id === "item-500")?.text).toBe("Last item");
    const finalized = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_FINALIZE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: source },
      body: JSON.stringify({ transferId, cardId: "card-1", destinationBoardId: destination }),
    });
    expect(finalized.status).toBe(200);
    expect((await snapshotOf(await connect(source))).cards).toHaveLength(0);
  });
});

describe("transfer collection validation", () => {
  it("accepts supported card collections above the former transfer-only limits and still validates each row", async () => {
    const client = await connect("regression-transfer-collections");
    await snapshotOf(client);
    await seedCard(client, "collections");
    const card = (await snapshotOf(await connect("regression-transfer-collections"))).cards[0]!;
    const bundle = {
      card,
      checklistItems: Array.from({ length: 501 }, (_, i) => ({
        id: `item-${i}`,
        cardId: card.id,
        text: "Item",
        done: false,
        position: "a0",
      })),
      attachments: Array.from({ length: 101 }, (_, i) => ({
        id: `attachment-${i}`,
        cardId: card.id,
        fileName: "file.txt",
        contentType: "text/plain",
        size: 1,
        objectKey: `board/attachment-${i}`,
      })),
      comments: Array.from({ length: 1001 }, (_, i) => ({
        id: `comment-${i}`,
        cardId: card.id,
        authorId: "test-user",
        parentCommentId: null,
        deleted: false,
        body: "Comment",
        createdAt: 1,
        updatedAt: 1,
      })),
      activities: Array.from({ length: 5001 }, (_, i) => ({
        id: `activity-${i}`,
        cardId: card.id,
        actorId: "test-user",
        sequence: i + 1,
        createdAt: 1,
        detail: { type: "card.created" },
      })),
      labels: Array.from({ length: 101 }, (_, i) => ({
        id: `label-${i}`,
        name: "Label",
        color: "red",
        joinId: `join-${i}`,
      })),
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
    };
    expect(PreparedCardTransferBundleSchema.safeParse(bundle).success).toBe(true);
    expect(
      PreparedCardTransferBundleSchema.safeParse({ ...bundle, attachments: [{ ...bundle.attachments[0], size: -1 }] })
        .success,
    ).toBe(false);
    expect(
      PreparedCardTransferBundleSchema.safeParse({
        ...bundle,
        checklistItems: [{ ...bundle.checklistItems[0], cardId: "another-card" }],
      }).success,
    ).toBe(false);
  });
});

describe("transfer settlement on the source board", () => {
  type LocalSource = { finalize(): Promise<{ status: number }>; release(): Promise<{ status: number }> };
  type WithLocalSource = {
    localTransferSource(
      cardId: string,
      transferId: string,
      destinationBoardId: string | null,
      broadcast: boolean,
    ): LocalSource;
  };

  /** A source board with one card held by `transferId` toward `destination`. */
  async function lockedCard(board: string, transferId: string, destination: string) {
    const client = await connect(board);
    await snapshotOf(client);
    client.send({ type: "column.create", mutationId: "settle-col", id: `${board}-col`, title: "Col", position: "a0" });
    await awaitBroadcast(client, "settle-col");
    client.send({
      type: "card.create",
      mutationId: "settle-card",
      id: `${board}-card`,
      columnId: `${board}-col`,
      title: "Card",
      position: "a0",
    });
    await awaitBroadcast(client, "settle-card");
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at) VALUES (?, ?, ?, 'prepared', ?)`,
        `${board}-card`,
        transferId,
        destination,
        now + 300_000,
      );
      state.storage.sql.exec(
        `INSERT INTO card_transfer_operations(transfer_id, card_id, destination_board_id, state, created_at, updated_at) VALUES (?, ?, ?, 'prepared', ?, ?)`,
        transferId,
        `${board}-card`,
        destination,
        now,
        now,
      );
    });
    const facts = () =>
      runInDurableObject(stub, (_instance, state) => ({
        card: state.storage.sql.exec("SELECT 1 FROM cards WHERE id = ?", `${board}-card`).toArray().length === 1,
        lock:
          state.storage.sql.exec("SELECT 1 FROM card_transfer_locks WHERE card_id = ?", `${board}-card`).toArray()
            .length === 1,
        op: state.storage.sql
          .exec<{ state: string }>("SELECT state FROM card_transfer_operations WHERE transfer_id = ?", transferId)
          .toArray()[0]?.state,
      }));
    const release = () =>
      stub.fetch("https://board.internal/internal/card-transfer/release", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: board },
        body: JSON.stringify({ transferId, cardId: `${board}-card`, destinationBoardId: destination }),
      });
    return { client, stub, cardId: `${board}-card`, facts, release };
  }

  const receiptAt = (
    destination: string,
    transferId: string,
    sourceBoardId: string,
    cardId: string,
    taskNumber: number,
  ) =>
    runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(destination)), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO card_transfer_receipts(transfer_id, source_board_id, card_id, task_number) VALUES (?, ?, ?, ?)`,
        transferId,
        sourceBoardId,
        cardId,
        taskNumber,
      );
    });

  it("release: an uncommitted destination is fenced and the lock is released", async () => {
    const s = await lockedCard("settle-rel-abort", "x-rel-abort", "settle-rel-abort-dst");
    const res = await s.release();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await s.facts()).toEqual({ card: true, lock: false, op: "aborted" });
    s.client.close();
  });

  it("release: a committed destination finalizes the source instead", async () => {
    const s = await lockedCard("settle-rel-commit", "x-rel-commit", "settle-rel-commit-dst");
    await receiptAt("settle-rel-commit-dst", "x-rel-commit", "settle-rel-commit", s.cardId, 5);
    const res = await s.release();
    expect(await res.json()).toEqual({ ok: true, committed: true });
    expect(await s.facts()).toEqual({ card: false, lock: false, op: "finalized" });
    s.client.close();
  });

  it("release: a destination whose receipt names another operation frees the lock", async () => {
    const s = await lockedCard("settle-rel-refused", "x-rel-refused", "settle-rel-refused-dst");
    // The same transfer id already committed another card there, so this operation can never commit.
    await receiptAt("settle-rel-refused-dst", "x-rel-refused", "some-other-board", "other-card", 3);
    const res = await s.release();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await s.facts()).toEqual({ card: true, lock: false, op: "aborted" });
    s.client.close();
  });

  it("local source acts only while the same operation and destination hold the lock", async () => {
    const s = await lockedCard("settle-local", "x-local", "settle-local-dst");
    const answer = (transferId: string, destination: string | null, step: "finalize" | "release") =>
      runInDurableObject(s.stub, (instance) =>
        (instance as unknown as WithLocalSource).localTransferSource(s.cardId, transferId, destination, false)[step](),
      );
    expect((await answer("x-local", "another-dst", "finalize")).status).toBe(409);
    expect((await answer("x-other", null, "release")).status).toBe(409);
    expect(await s.facts()).toEqual({ card: true, lock: true, op: "prepared" });
    expect((await answer("x-local", "settle-local-dst", "finalize")).status).toBe(200);
    expect(await s.facts()).toEqual({ card: false, lock: false, op: "finalized" });
    expect((await answer("x-local", null, "release")).status).toBe(409);
    s.client.close();
  });

  it("local source finalize tells live sockets the card is gone, without a snapshot, and a stale one tells nothing", async () => {
    const s = await lockedCard("settle-local-frame", "x-frame", "settle-local-frame-dst");
    const finalize = () =>
      runInDurableObject(s.stub, (instance) =>
        (instance as unknown as WithLocalSource)
          .localTransferSource(s.cardId, "x-frame", "settle-local-frame-dst", true)
          .finalize(),
      );
    expect((await finalize()).status).toBe(200);
    const told = await framesThrough(s.client, (m) => m.type === "archive.purged" || m.type === "snapshot");
    expect(told.at(-1)).toEqual({ type: "archive.purged", cardIds: [s.cardId] });

    // The lock is gone, so this one acts on nothing and sends nothing: the next frame is the next mutation's.
    expect((await finalize()).status).toBe(409);
    s.client.send({
      type: "column.create",
      mutationId: "frame-after",
      id: "frame-after-col",
      title: "After",
      position: "a1",
    });
    const after = await framesThrough(s.client, (m) => "mutationId" in m && m.mutationId === "frame-after");
    expect(after.map((m) => m.type)).not.toContain("archive.purged");
    expect(after.map((m) => m.type)).not.toContain("snapshot");
    s.client.close();
  });

  it("the access fence answers 503 while a transfer cannot settle, keeps the board frozen, and prepares once it does", async () => {
    const board = "settle-fence";
    const destination = "settle-fence-dst";
    const s = await lockedCard(board, "x-fence", destination);
    const operationId = "fence-settle-op";
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO access_change_operations(id,actor_id,kind,payload_json,payload_hash,phase,created_at,updated_at)
         VALUES(?,'test-user','board-member-remove','{}','hash','preparing',?,?)`,
      ).bind(operationId, now, now),
      env.DB.prepare(
        `INSERT INTO access_change_boards(operation_id,board_id,expected_version,next_version,prepared,released) VALUES(?,?,0,1,0,0)`,
      ).bind(operationId, board),
    ]);
    const prepare = () =>
      s.stub.fetch("https://board.internal/internal/access/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: board },
        body: JSON.stringify({ operationId, generation: 1 }),
      });
    const accessState = () =>
      runInDurableObject(
        s.stub,
        (_instance, state) =>
          state.storage.sql
            .exec<{ generation: number; pendingOperationId: string | null; frozen: number }>(
              "SELECT generation, pending_operation_id AS pendingOperationId, frozen FROM board_access_state WHERE id = 1",
            )
            .toArray()[0],
      );
    // The destination is unreachable, so the source's abort call throws: the fence cannot learn the transfer's outcome.
    // The source's own binding fails the call, not the destination's storage: an exception thrown inside the
    // destination would reach the source the same way, but workerd would also log it as uncaught.
    type WithEnv = { env: typeof env };
    const destinationId = env.BOARD_DO.idFromName(destination).toString();
    const realEnv = await runInDurableObject(s.stub, (instance) => {
      const target = instance as unknown as WithEnv;
      const real = target.env;
      const namespace = new Proxy(real.BOARD_DO, {
        get(inner, property) {
          if (property === "get") {
            return (...args: Parameters<typeof inner.get>) =>
              args[0].toString() === destinationId
                ? { fetch: () => Promise.reject(new Error("destination unreachable")) }
                : inner.get(...args);
          }
          const value = Reflect.get(inner, property);
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
      target.env = { ...real, BOARD_DO: namespace };
      return real;
    });

    const pending = await prepare();
    expect(pending.status).toBe(503);
    expect(await pending.text()).toBe("transfer settlement pending");
    expect(await accessState()).toEqual({ generation: 1, pendingOperationId: operationId, frozen: 1 });
    expect(await s.facts()).toEqual({ card: true, lock: true, op: "prepared" });

    // The destination answers again: the retried prepare settles the lock and the board is prepared.
    await runInDurableObject(s.stub, (instance) => {
      (instance as unknown as WithEnv).env = realEnv;
    });
    const prepared = await prepare();
    expect(prepared.status).toBe(200);
    expect(await prepared.json()).toEqual({ prepared: true });
    expect(await accessState()).toEqual({ generation: 1, pendingOperationId: operationId, frozen: 1 });
    expect(await s.facts()).toEqual({ card: true, lock: false, op: "aborted" });
  });
});
