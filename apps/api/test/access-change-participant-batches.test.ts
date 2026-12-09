import { applyD1Migrations, createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { recoverAccessChanges } from "../src/access-changes";
import worker from "../src/index";
import { ORIGIN, get, post, signup, stub } from "./http-kit";

/**
 * A pass asks at most its allowance of boards (`PARTICIPANT_CALLS_PER_PASS`; the free plan's 1,000 subrequests per
 * invocation), saves what they acknowledged, and leaves the rest to the next pass. These run recovery with a small
 * allowance so a handful of boards spans several passes.
 */

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

/** Boards whose Durable Objects never answer: the request reserves the change and fences nothing. */
const unreachableBoards = {
  idFromName: (name: string) => env.BOARD_DO.idFromName(name),
  get: () => ({ fetch: () => Promise.reject(new Error("DO unavailable")) }),
};

/** The real boards, counting every call made to them. */
function countedBoards() {
  const counter = { calls: 0 };
  const namespace = {
    idFromName: (name: string) => env.BOARD_DO.idFromName(name),
    get: (id: DurableObjectId) => {
      const board = env.BOARD_DO.get(id);
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          counter.calls += 1;
          return board.fetch(input, init);
        },
      };
    },
  };
  return { counter, env: { ...env, BOARD_DO: namespace } as unknown as typeof env };
}

/** A workspace with `boards` boards and a plain member, ready for a role change. */
async function workspaceWithBoards(admin: string, boards: number) {
  // A unique name: a create repeating a recent one's name is answered as its retry, with the same workspace.
  const created = await post("/workspaces", { name: `Batched ${crypto.randomUUID().slice(0, 8)}` }, admin);
  expect(created.status).toBe(201);
  const workspaceId = (await created.json<{ workspace: { id: string } }>()).workspace.id;
  const boardIds: string[] = [];
  for (let index = 0; index < boards; index += 1) {
    const key = `B${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    const board = await post("/boards", { name: "Batched board", key, workspaceId }, admin);
    expect(board.status).toBe(200);
    boardIds.push((await board.json<{ id: string }>()).id);
  }
  const { token: account } = await (await post("/invites", {}, admin)).json<{ token: string }>();
  const member = await signup(`batch-member-${crypto.randomUUID()}@example.test`, account);
  const memberId = (await (await get("/me", member)).json<{ id: string }>()).id;
  const { token } = await (
    await post(`/workspaces/${workspaceId}/invites`, { role: "member" }, admin)
  ).json<{ token: string }>();
  expect(
    (await post(`/workspaces/${workspaceId}/invites/accept`, { token, operationId: crypto.randomUUID() }, member))
      .status,
  ).toBe(200);
  return { workspaceId, boardIds: boardIds.sort(), memberId };
}

/** Promotes the member through the Worker while no board answers: the change is reserved and left preparing. */
async function reservePromotion(admin: string, workspaceId: string, memberId: string): Promise<string> {
  const operationId = crypto.randomUUID();
  const response = await worker.fetch!(
    new Request(`${ORIGIN}/workspaces/${workspaceId}/members/${memberId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: admin },
      body: JSON.stringify({ role: "admin", operationId }),
    }) as never,
    { ...env, BOARD_DO: unreachableBoards } as unknown as typeof env,
    createExecutionContext(),
  );
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ operationId, state: "preparing", recoveryPending: true });
  return operationId;
}

/** Where the change stands: its phase, how many boards acknowledged each step, the role, and the boards it still holds. */
async function progress(operationId: string, workspaceId: string, memberId: string) {
  const counts = await env.DB.prepare(
    `SELECT (SELECT phase FROM access_change_operations WHERE id=?1) AS phase,
            (SELECT COUNT(*) FROM access_change_boards WHERE operation_id=?1 AND prepared=1) AS prepared,
            (SELECT COUNT(*) FROM access_change_boards WHERE operation_id=?1 AND released=1) AS released,
            (SELECT role FROM workspace_members WHERE workspace_id=?2 AND user_id=?3) AS role,
            (SELECT COUNT(*) FROM boards WHERE pending_access_operation_id=?1) AS held`,
  )
    .bind(operationId, workspaceId, memberId)
    .first<{ phase: string; prepared: number; released: number; role: string; held: number }>();
  return counts!;
}

function readAccessState(boardId: string) {
  return runInDurableObject(
    stub(boardId),
    (_instance, state) =>
      state.storage.sql
        .exec<{ generation: number; frozen: number }>("SELECT generation,frozen FROM board_access_state WHERE id=1")
        .toArray()[0]!,
  );
}

describe("an access change with more boards than one pass may ask", () => {
  it("prepares and releases them over several passes, saving each pass's progress, and completes once all are released", async () => {
    const admin = await signup(`batch-admin-${crypto.randomUUID()}@foxban.test`);
    const { workspaceId, boardIds, memberId } = await workspaceWithBoards(admin, 5);
    const operationId = await reservePromotion(admin, workspaceId, memberId);
    expect(await progress(operationId, workspaceId, memberId)).toEqual({
      phase: "preparing",
      prepared: 0,
      released: 0,
      role: "member",
      held: 5,
    });

    const seen = [];
    for (let pass = 0; pass < 5; pass += 1) {
      const boards = countedBoards();
      await recoverAccessChanges(boards.env, 2);
      // Never more calls than the allowance: the board deletion is not a participant call, and this change has none.
      expect(boards.counter.calls).toBeLessThanOrEqual(2);
      seen.push(await progress(operationId, workspaceId, memberId));
      if (pass === 0) {
        // The first two boards, in the journal's order, are frozen; the rest are not asked yet.
        const frozen = await Promise.all(boardIds.map(async (boardId) => (await readAccessState(boardId)).frozen));
        expect(frozen).toEqual([1, 1, 0, 0, 0]);
      }
    }
    // Each pass picks up where the last stopped. The role changes only once every board is prepared, and the boards
    // stay held until every one is released.
    expect(seen).toEqual([
      { phase: "preparing", prepared: 2, released: 0, role: "member", held: 5 },
      { phase: "preparing", prepared: 4, released: 0, role: "member", held: 5 },
      { phase: "committed", prepared: 5, released: 1, role: "admin", held: 5 },
      { phase: "committed", prepared: 5, released: 3, role: "admin", held: 5 },
      { phase: "completed", prepared: 5, released: 5, role: "admin", held: 0 },
    ]);
    for (const boardId of boardIds) expect(await readAccessState(boardId)).toEqual({ generation: 2, frozen: 0 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM access_change_scopes WHERE operation_id=?")
        .bind(operationId)
        .first(),
    ).toEqual({ n: 0 });
  });

  it("shares one allowance between the operations a cron pass drives side by side", async () => {
    const admin = await signup(`batch-admin-${crypto.randomUUID()}@foxban.test`);
    const first = await workspaceWithBoards(admin, 3);
    const second = await workspaceWithBoards(admin, 3);
    const operations = [
      await reservePromotion(admin, first.workspaceId, first.memberId),
      await reservePromotion(admin, second.workspaceId, second.memberId),
    ];

    const boards = countedBoards();
    await recoverAccessChanges(boards.env, 4);

    expect(boards.counter.calls).toBe(4);
    const prepared = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM access_change_boards WHERE operation_id IN (?,?) AND prepared=1`,
    )
      .bind(...operations)
      .first<{ n: number }>();
    expect(prepared?.n).toBe(4);

    // Both finish on later passes.
    for (let pass = 0; pass < 2; pass += 1) await recoverAccessChanges(env, 4);
    for (const [index, { workspaceId, memberId }] of [first, second].entries())
      expect(await progress(operations[index]!, workspaceId, memberId)).toEqual({
        phase: "completed",
        prepared: 3,
        released: 3,
        role: "admin",
        held: 0,
      });
  });
});
