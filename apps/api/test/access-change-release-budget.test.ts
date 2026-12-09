import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { recoverAccessChanges } from "../src/access-changes";
import { firstWorkspaceId } from "./first-workspace";
import { get, post, signup } from "./http-kit";
import { workerWithPausedD1 } from "./paused-d1";

/** Releasing an attempt's fences keeps to the request's budget, as preparing them does: recovery finishes the rest. */

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("releasing a committed access change", () => {
  it("answers pending once the budget has run out, and recovery releases the board", async () => {
    const admin = await signup(`release-admin-${crypto.randomUUID()}@foxban.test`);
    const { token } = await (await post("/invites", {}, admin)).json<{ token: string }>();
    const guest = await signup(`release-guest-${crypto.randomUUID()}@example.test`, token);
    const guestId = (await (await get("/me", guest)).json<{ id: string }>()).id;
    const workspaceId = await firstWorkspaceId(admin);
    const created = await post(
      "/boards",
      { name: "Release", key: `R${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`, workspaceId },
      admin,
    );
    const board = await created.json<{ id: string }>();
    const operationId = crypto.randomUUID();

    // The clock jumps past the budget at the first query after the commit landed: the release is all that is left.
    const later = Date.now() + 60 * 60 * 1000;
    let jumped = false;
    const hooked = workerWithPausedD1(async () => {
      if (jumped) return;
      const row = await env.DB.prepare("SELECT phase FROM access_change_operations WHERE id=?")
        .bind(operationId)
        .first<{ phase: string }>();
      if (row?.phase !== "committed") return;
      jumped = true;
      vi.spyOn(Date, "now").mockReturnValue(later);
    });
    const response = await hooked.fetch(
      `/boards/${board.id}/members`,
      "POST",
      { cookie: admin },
      { userId: guestId, operationId },
    );
    expect(jumped).toBe(true);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ operationId, state: "committed", recoveryPending: true });
    const released = () =>
      env.DB.prepare("SELECT released FROM access_change_boards WHERE operation_id=?")
        .bind(operationId)
        .first<{ released: number }>();
    expect(await released()).toEqual({ released: 0 });
    vi.restoreAllMocks();

    await recoverAccessChanges(env);

    expect(await released()).toEqual({ released: 1 });
    expect(
      await env.DB.prepare("SELECT phase FROM access_change_operations WHERE id=?").bind(operationId).first(),
    ).toEqual({ phase: "completed" });
    expect(
      await env.DB.prepare("SELECT pending_access_operation_id AS pending FROM boards WHERE id=?")
        .bind(board.id)
        .first(),
    ).toEqual({ pending: null });
    expect(
      await env.DB.prepare("SELECT 1 AS present FROM board_members WHERE board_id=? AND user_id=?")
        .bind(board.id, guestId)
        .first(),
    ).toEqual({ present: 1 });
  });
});
