import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CARD_TRANSFER_IMPORT_PATH, MCP_COMMAND_PATH } from "../src/board-api";
import { boardClient } from "../src/board-client";
import { boardDestination, boardSource, run, type SourceParticipant } from "../src/card-transfer";
import {
  INTERNAL_BOARD_ID_HEADER,
  INTERNAL_CAN_MANAGE_COLUMNS_HEADER,
  INTERNAL_USER_ID_HEADER,
} from "../src/internal-headers";
import { BOARD_ROW_LIMITS, MutationRefusal, checkMutation } from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * A link a webhook makes while its card is in transfer reaches the
 * destination, a card with many links still moves (one D1 batch for its pointers), and a
 * board refuses rows past the bounds that keep its snapshot under the WebSocket frame cap.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const USER = "a10-user";
const REPO_ID = 1010;

/** A board the user manages, in D1 (admission reads it), with one column in its own storage. */
async function seedBoard(board: string, column = "col"): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`).bind(
      USER,
      `${USER}@case10.test`,
      USER,
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,workspace_id,access_mode,created_at) VALUES(?1,?2,?3,'square-kanban','amber','personal_' || ?3,'restricted',?4)`,
    ).bind(board, board, USER, now),
    env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'manager')`).bind(
      board,
      USER,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
       SELECT workspace_id,?,'member',?,? FROM boards WHERE id=?`,
    ).bind(USER, now, now, board),
  ]);
  await runInDurableObject(stub(board), (_instance, state) => {
    state.storage.sql.exec("INSERT OR IGNORE INTO columns(id, title, position) VALUES (?, 'Todo', 'a0')", column);
  });
}

const pullRequest = (number: number) => ({
  repositoryId: REPO_ID,
  repository: "acme/web",
  number,
  title: `Work ${number}`,
  state: "open" as const,
  url: `https://github.example/acme/web/pull/${number}`,
  updatedAt: 1_700_000_000_000,
});

async function routedBoards(
  table: "github_pr_routes" | "github_branch_routes",
  column: string,
  ref: number | string,
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT board_id AS boardId FROM ${table} WHERE repo_id = ? AND ${column} = ? ORDER BY board_id`,
  )
    .bind(REPO_ID, ref)
    .all<{ boardId: string }>();
  return results.map((row) => row.boardId);
}

describe("a link made while the card is in transfer", () => {
  it("lands on the destination card when a webhook links the locked source card between prepare and finalize", async () => {
    const source = "a10-transfer-source",
      destination = "a10-transfer-destination";
    await seedBoard(source);
    await seedBoard(destination);
    const cardId = "a10-moving-card";
    await runInDurableObject(stub(source), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
         VALUES (?, 'col', 'Fix login', '', 'a0', 5, 1, 1)`,
        cardId,
      );
    });

    const ids = { transferId: crypto.randomUUID(), sourceBoardId: source, cardId, destinationBoardId: destination };
    const real = boardSource(env, ids, USER);
    const branchName = "fox-5-fix";
    const head = {
      url: `https://github.example/acme/web/tree/${branchName}`,
      sha: "b".repeat(40),
      message: "fix login",
      committedAt: 2,
    };
    // The bundle is taken; the saga is still copying when a push and a PR name the card's old key.
    const sourceWithLateWebhooks: SourceParticipant = {
      ...real,
      async prepare() {
        const prepared = await real.prepare();
        const board = boardClient(env, source);
        expect(
          await board.writeBranch({
            repositoryId: REPO_ID,
            repository: "acme/web",
            name: branchName,
            head,
            observedAt: 10,
            taskNumbers: [5],
          }),
        ).toBe(true);
        expect(await board.writePullRequest({ pullRequest: pullRequest(51), taskNumbers: [5] })).toBe(true);
        return prepared;
      },
    };

    const outcome = await run(ids, sourceWithLateWebhooks, boardDestination(env, ids, USER), "col", new Set());
    expect(outcome.kind).toBe("moved");

    const landed = await boardClient(env, destination).cardDevelopment(cardId);
    expect(landed?.pullRequests).toEqual([pullRequest(51)]);
    expect(landed?.branches).toEqual([{ repositoryId: REPO_ID, repository: "acme/web", name: branchName, ...head }]);
    expect(await boardClient(env, source).cardDevelopment(cardId)).toBeNull();
    // Later events route to the destination, not to the board the card left.
    await expect.poll(() => routedBoards("github_pr_routes", "pr_number", 51)).toEqual([destination]);
    await expect.poll(() => routedBoards("github_branch_routes", "branch_name", branchName)).toEqual([destination]);
  });
});

function importBody(cardId: string, extra: Record<string, unknown> = {}) {
  return {
    transferId: crypto.randomUUID(),
    sourceBoardId: "a10-elsewhere",
    destinationColumnId: "col",
    assigneeId: null,
    bundle: {
      card: {
        id: cardId,
        columnId: "src-col",
        title: "Moved",
        description: "",
        position: "a0",
        taskNumber: 1,
        assigneeId: null,
        priority: "medium",
        taskType: "task",
        dueDate: null,
        subtaskDone: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      checklistItems: [],
      attachments: [],
      comments: [],
      activities: [],
      labels: [],
      developmentPullRequests: [],
      developmentBranches: [],
      developmentUnlinks: [],
      ...extra,
    },
  };
}

const importRequest = (board: string, body: unknown) =>
  new Request(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: board, [INTERNAL_USER_ID_HEADER]: USER },
    body: JSON.stringify(body),
  });

describe("a card with many links", () => {
  it("writes all its routing pointers in one D1 batch when it is imported", async () => {
    const board = "a10-many-links";
    await seedBoard(board);
    const numbers = Array.from({ length: 60 }, (_, i) => 6000 + i);
    const body = importBody("a10-many-links-card", { developmentPullRequests: numbers.map(pullRequest) });

    const { status, batches } = await runInDurableObject(stub(board), async (instance) => {
      const db = (instance as unknown as { env: Env }).env.DB;
      const batch = vi.spyOn(db, "batch");
      try {
        const response = await instance.fetch(importRequest(board, body));
        return { status: response.status, batches: batch.mock.calls.map(([statements]) => statements.length) };
      } finally {
        batch.mockRestore();
      }
    });

    expect(status).toBe(200);
    // Before admission: one batch for all 60, where 60 single writes would pass the free plan's 50 queries.
    expect(batches[0]).toBe(60);
    for (const number of [numbers[0]!, numbers.at(-1)!]) {
      expect(await routedBoards("github_pr_routes", "pr_number", number)).toEqual([board]);
    }
  });
});

describe("board row bounds", () => {
  /** Fills `table` up to its bound with rows the given statement inserts, one per counter value. */
  function fill(sql: SqlStorage, count: number, insert: string): void {
    sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ${insert}`, count);
  }

  const context = { actorId: USER, boardId: "test-board", canManageColumns: true };
  const refusal = (sql: SqlStorage, message: Parameters<typeof checkMutation>[1]) => {
    try {
      checkMutation(sql, message, context);
      return null;
    } catch (err) {
      expect(err).toBeInstanceOf(MutationRefusal);
      return (err as MutationRefusal).message;
    }
  };

  it("refuses an MCP task create once the board holds the most cards it can, archived ones included", async () => {
    const board = "a10-card-bound";
    await seedBoard(board);
    await runInDurableObject(stub(board), (_instance, state) => {
      // Half archived: they count too, since the snapshot carries them.
      fill(
        state.storage.sql,
        BOARD_ROW_LIMITS.cards,
        `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at, archived_at)
         SELECT 'filler-' || i, 'col', 'Filler', '', 'a0', i, 1, 1, CASE WHEN i % 2 = 0 THEN 1 END FROM n`,
      );
    });
    const response = await stub(board).fetch(`https://board.internal${MCP_COMMAND_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_BOARD_ID_HEADER]: board,
        [INTERNAL_USER_ID_HEADER]: USER,
        [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: "true",
      },
      body: JSON.stringify({
        credentialId: "a10-cred",
        inputHash: "0".repeat(64),
        board: { id: board, key: "BOUND", name: board, appOrigin: "https://foxban.test" },
        command: {
          operation: "create_task",
          operationKey: crypto.randomUUID(),
          columnId: "col",
          title: "One too many",
          taskType: "task",
          priority: "medium",
          assigneeId: null,
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "forbidden", message: expect.stringMatching(/5,000/) },
    });

    const after = await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      return {
        cards: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cards").one().n,
        subtask: refusal(sql, {
          type: "subtask.create",
          mutationId: "m",
          id: "new-child",
          relationId: "rel",
          parentCardId: "filler-1",
          title: "Child",
          position: "a1",
        }),
        // A retry of a create that already landed adds nothing, so the bound leaves it to `apply`.
        retry: refusal(sql, {
          type: "card.create",
          mutationId: "m",
          id: "filler-1",
          columnId: "col",
          title: "Filler",
          position: "a0",
        }),
      };
    });
    expect(after).toEqual({ cards: BOARD_ROW_LIMITS.cards, subtask: expect.stringMatching(/most tasks/), retry: null });
  });

  it("refuses checklist items, labels and label joins past their bounds", async () => {
    const board = "a10-child-bounds";
    await seedBoard(board);
    const refused = await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at) VALUES ('k', 'col', 'K', '', 'a0', 1, 1, 1)",
      );
      const checklist = {
        type: "checklist.create",
        mutationId: "m",
        id: "item-new",
        cardId: "k",
        text: "One more",
        position: "a0",
      } as const;
      const label = { type: "label.create", mutationId: "m", id: "label-new", name: "new", color: "red" } as const;
      const assign = {
        type: "label.assign",
        mutationId: "m",
        id: "join-new",
        cardId: "k",
        labelId: "label-1",
      } as const;
      const before = [refusal(sql, checklist), refusal(sql, label), refusal(sql, assign)];
      fill(
        sql,
        BOARD_ROW_LIMITS.checklist_items,
        "INSERT INTO checklist_items(id, card_id, text, done, position) SELECT 'item-' || i, 'k', 'Item', 0, 'a0' FROM n",
      );
      fill(
        sql,
        BOARD_ROW_LIMITS.labels,
        "INSERT INTO labels(id, name, color) SELECT 'label-' || i, 'l' || i, 'red' FROM n",
      );
      fill(
        sql,
        BOARD_ROW_LIMITS.card_labels,
        "INSERT INTO card_labels(id, card_id, label_id) SELECT 'join-' || i, 'k', 'label-1' FROM n",
      );
      return { before, after: [refusal(sql, checklist), refusal(sql, label), refusal(sql, assign)] };
    });
    expect(refused).toEqual({
      before: [null, null, null],
      after: [expect.stringMatching(/10,000/), expect.stringMatching(/500/), expect.stringMatching(/10,000 in all/)],
    });
  });

  it("refuses a transfer import into a board at its card bound, and the board keeps what it had", async () => {
    const board = "a10-import-bound";
    await seedBoard(board);
    await runInDurableObject(stub(board), (_instance, state) => {
      fill(
        state.storage.sql,
        BOARD_ROW_LIMITS.cards,
        `INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at)
         SELECT 'filler-' || i, 'col', 'Filler', '', 'a0', i, 1, 1 FROM n`,
      );
    });
    const response = await stub(board).fetch(importRequest(board, importBody("a10-import-bound-card")));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/size limit/) });
    const counts = await runInDurableObject(stub(board), (_instance, state) => ({
      cards: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cards").one().n,
      receipts: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM card_transfer_receipts").one().n,
    }));
    expect(counts).toEqual({ cards: BOARD_ROW_LIMITS.cards, receipts: 0 });
  });
});
