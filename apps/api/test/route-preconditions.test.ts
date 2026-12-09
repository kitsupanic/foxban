import { SELF, env } from "cloudflare:test";
import { scheduler } from "node:timers/promises";
import { REALTIME_PROTOCOL_VERSION, type ServerMessage } from "@foxban/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, PASSWORD, adminSession, installApp, useFakeGitHub } from "./github-test-kit";
import { post } from "./http-kit";

/**
 * A board move with a stale version is refused before it touches the board, and a signup with an
 * invite answers a taken admin address as it answers any taken address.
 */
useFakeGitHub();
beforeEach(installApp);

/** A fresh board in the admin's first workspace, with one card, and the socket that made it, left open. */
async function newBoard(cookie: string) {
  const key = `S${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
  const workspaceId = await firstWorkspaceId(cookie);
  const created = await post("/boards", { name: `Board ${key}`, key, workspaceId }, cookie);
  expect(created.status).toBe(200);
  const board = { ...(await created.json<{ id: string; accessVersion: number }>()), workspaceId };
  const response = await SELF.fetch(`${ORIGIN}/boards/${board.id}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
    headers: { Upgrade: "websocket", cookie },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: ServerMessage[] = [];
  let closed = false;
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as ServerMessage);
  });
  socket.addEventListener("close", () => {
    closed = true;
  });
  socket.accept();
  const cardId = crypto.randomUUID();
  socket.send(
    JSON.stringify({
      type: "column.create",
      mutationId: crypto.randomUUID(),
      id: "col",
      title: "To do",
      position: "a0",
    }),
  );
  socket.send(
    JSON.stringify({
      type: "card.create",
      mutationId: crypto.randomUUID(),
      id: cardId,
      columnId: "col",
      title: "Card",
      position: "a0",
    }),
  );
  await expect.poll(() => frames.some((frame) => frame.type === "card.numbered")).toBe(true);
  return { ...board, cardId, socket, closed: () => closed };
}

describe("moving a board with a stale version", () => {
  it("answers 409 before the change runs: no journal row, the version kept, the board's sockets left open", async () => {
    const cookie = await adminSession();
    const board = await newBoard(cookie);
    const created = await post("/workspaces", { name: "Case 32 destination" }, cookie);
    expect(created.status).toBe(201);
    const destination = (await created.json<{ workspace: { id: string } }>()).workspace.id;
    const operationId = crypto.randomUUID();

    const stale = await post(
      `/boards/${board.id}/move-workspace`,
      {
        destinationWorkspaceId: destination,
        expectedWorkspaceId: board.workspaceId,
        expectedAccessVersion: board.accessVersion + 1,
        operationId,
      },
      cookie,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "stale board context" });

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM access_change_operations WHERE id = ?")
        .bind(operationId)
        .first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT workspace_id AS workspaceId, access_version AS accessVersion FROM boards WHERE id = ?",
      )
        .bind(board.id)
        .first(),
    ).toEqual({
      workspaceId: board.workspaceId,
      accessVersion: board.accessVersion,
    });
    await scheduler.wait(50);
    expect(board.closed()).toBe(false);
    board.socket.close();
  });
});

describe("signing up a taken address with an invite", () => {
  it("answers the same for a listed admin address as for any other, and leaves the invite unspent", async () => {
    const admin = await adminSession();
    const listed = `case32-admin-${crypto.randomUUID()}@foxban.test`;
    expect((await post("/auth/signup", { email: listed, name: "Admin", password: PASSWORD })).status).toBe(200);
    const minted = await post("/invites", {}, admin);
    expect(minted.status).toBe(201);
    const { token } = await minted.json<{ token: string }>();
    const member = `case32-member-${crypto.randomUUID()}@example.test`;
    expect(
      (await post("/auth/signup", { email: member, name: "Member", password: PASSWORD, invite: token })).status,
    ).toBe(200);
    const { token: spare } = await (await post("/invites", {}, admin)).json<{ token: string }>();
    const unspent = async () =>
      env.DB.prepare("SELECT used_at AS usedAt FROM invites WHERE token_hash = ?")
        .bind(await sha256Hex(spare))
        .first();

    const answers = async (invite?: string) =>
      Promise.all(
        [listed, member].map(async (email) => {
          const response = await post("/auth/signup", {
            email,
            name: "Again",
            password: PASSWORD,
            ...(invite ? { invite } : {}),
          });
          return { status: response.status, body: await response.json() };
        }),
      );
    const [asAdmin, asMember] = await answers(spare);
    expect(asAdmin).toEqual({ status: 409, body: { error: "email already registered" } });
    expect(asAdmin).toEqual(asMember);
    expect(await unspent()).toEqual({ usedAt: null });
    // A bad invite, or none, is refused alike for both too.
    for (const invite of ["not-an-invite", undefined]) {
      const [bad, alsoBad] = await answers(invite);
      expect(bad).toEqual({ status: 403, body: { error: "a valid invite is required to sign up" } });
      expect(bad).toEqual(alsoBad);
    }
  });
});
