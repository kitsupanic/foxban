import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { scheduler } from "node:timers/promises";
import { beforeAll, describe, expect, it } from "vitest";

import { REALTIME_PROTOCOL_VERSION } from "@foxban/shared";

import { AccessChangeConflict, runAccessChange } from "../src/access-changes";
import type { SessionUser } from "../src/auth";
import { ORIGIN, get, post, request, signup } from "./http-kit";

/**
 * A board's creator opens it only while they are a member of its workspace. Removal or leaving takes the
 * creator's own `board_members` row with the membership, so they lose the board, and a board move to a workspace the
 * creator is not in takes the seat and does not give one again. A row added by hand is a guest row, which anyone
 * who can open the board may remove.
 */

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const del = (path: string, body: unknown, session?: string) => request(path, "DELETE", body, session);

type Person = { cookie: string; id: string; email: string };
type Board = { id: string; key: string; workspaceId: string; capabilities: { canManageBoard: boolean } };

/** An instance Admin, who is the only one who can mint the invites ordinary accounts need. */
let operator: string;
beforeAll(async () => {
  operator = await signup(`owner-access-operator-${crypto.randomUUID()}@foxban.test`);
});

/** An ordinary account: it holds no power except through the workspaces and boards it is put in. */
async function person(): Promise<Person> {
  const { token } = await (await post("/invites", {}, operator)).json<{ token: string }>();
  const email = `person-${crypto.randomUUID()}@example.test`;
  const cookie = await signup(email, token);
  return { cookie, id: (await (await get("/me", cookie)).json<{ id: string }>()).id, email };
}

// Its own name each time: the same name again within two minutes is a retry and answers the workspace already made.
async function createWorkspace(by: Person): Promise<string> {
  const response = await post("/workspaces", { name: `Team ${crypto.randomUUID().slice(0, 8)}` }, by.cookie);
  expect(response.status).toBe(201);
  return (await response.json<{ workspace: { id: string } }>()).workspace.id;
}

async function add(by: Person, workspaceId: string, who: Person) {
  expect(
    (
      await post(
        `/workspaces/${workspaceId}/members`,
        { userId: who.id, role: "member", operationId: crypto.randomUUID() },
        by.cookie,
      )
    ).status,
  ).toBe(200);
}

const removeFromWorkspace = (by: Person, workspaceId: string, who: Person) =>
  del(`/workspaces/${workspaceId}/members/${who.id}`, { operationId: crypto.randomUUID() }, by.cookie);

async function createBoard(by: Person, workspaceId: string, accessMode: "workspace" | "restricted"): Promise<Board> {
  const response = await post(
    "/boards",
    {
      name: "Owner board",
      key: `O${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      workspaceId,
      accessMode,
    },
    by.cookie,
  );
  expect(response.status).toBe(200);
  return response.json<Board>();
}

/** A live board connection: the upgrade status, and the close code once it ends. */
async function connect(who: Person, boardId: string) {
  const response = await SELF.fetch(`${ORIGIN}/boards/${boardId}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
    headers: { Upgrade: "websocket", cookie: who.cookie },
  });
  if (response.status !== 101) return { status: response.status, closed: Promise.resolve(0) };
  const socket = response.webSocket!;
  socket.accept();
  return {
    status: 101,
    closed: new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code))),
  };
}

const closeCode = (closed: Promise<number>) =>
  Promise.race([closed, scheduler.wait(5_000).then(() => "still open" as const)]);

/** Every way to reach a board the rule decides, as one comparable row. */
async function surfacesFor(who: Person, board: Board) {
  const probe = await connect(who, board.id);
  const listed = (await (await get("/boards", who.cookie)).json<Array<{ id: string }>>()).some(
    (entry) => entry.id === board.id,
  );
  return {
    byId: (await get(`/boards/${board.id}`, who.cookie)).status,
    byKey: (await get(`/boards/by-key/${board.key}`, who.cookie)).status,
    socket: probe.status,
    listed,
  };
}
const OPENS = { byId: 200, byKey: 200, socket: 101, listed: true };
const CLOSED = { byId: 403, byKey: 403, socket: 403, listed: false };

const boardRows = (boardId: string, userId: string) =>
  env.DB.prepare("SELECT role FROM board_members WHERE board_id=? AND user_id=?").bind(boardId, userId).all();

describe("a creator who is removed from or leaves the workspace", () => {
  for (const [leave, mode] of [
    ["removed", "workspace"],
    ["removed", "restricted"],
    ["left", "workspace"],
  ] as const) {
    it(`loses a ${mode} board they made, REST and socket, once ${leave}`, async () => {
      const admin = await person();
      const creator = await person();
      const workspace = await createWorkspace(admin);
      await add(admin, workspace, creator);
      const board = await createBoard(creator, workspace, mode);
      // A board someone else made, where the creator was added by hand: that grant is not theirs to lose.
      const other = await createBoard(admin, workspace, "restricted");
      expect((await post(`/boards/${other.id}/members`, { userId: creator.id }, admin.cookie)).status).toBe(200);
      const live = await connect(creator, board.id);
      expect(live.status).toBe(101);
      expect(await surfacesFor(creator, board)).toEqual(OPENS);

      expect(
        (
          await (leave === "removed"
            ? removeFromWorkspace(admin, workspace, creator)
            : removeFromWorkspace(creator, workspace, creator))
        ).status,
      ).toBe(200);

      expect(await closeCode(live.closed)).toBe(4010);
      expect(await surfacesFor(creator, board)).toEqual(CLOSED);
      expect((await boardRows(board.id, creator.id)).results).toEqual([]);
      expect(await env.DB.prepare("SELECT owner_id AS ownerId FROM boards WHERE id=?").bind(board.id).first()).toEqual({
        ownerId: creator.id,
      });
      expect(await surfacesFor(creator, other)).toEqual(OPENS);
      expect(await surfacesFor(admin, board)).toEqual(OPENS);

      // Joining again gives the creator their board back through ownership.
      await add(admin, workspace, creator);
      expect(await surfacesFor(creator, board)).toEqual(OPENS);
      expect(
        (await get(`/boards/${board.id}`, creator.cookie).then((r) => r.json<Board>())).capabilities.canManageBoard,
      ).toBe(true);
    });
  }
});

describe("a creator outside the workspace", () => {
  /** `creator` made a board in a workspace `admin` runs; `admin` then moves it to another workspace the creator is not in. */
  async function movedAway() {
    const admin = await person();
    const creator = await person();
    const source = await createWorkspace(admin);
    const destination = await createWorkspace(admin);
    await add(admin, source, creator);
    const board = await createBoard(creator, source, "workspace");
    expect((await removeFromWorkspace(admin, source, creator)).status).toBe(200);
    // The removal fenced the board, so the move must name its new access version.
    const { accessVersion } = (await env.DB.prepare("SELECT access_version AS accessVersion FROM boards WHERE id=?")
      .bind(board.id)
      .first<{ accessVersion: number }>())!;
    const moved = await post(
      `/boards/${board.id}/move-workspace`,
      {
        operationId: crypto.randomUUID(),
        destinationWorkspaceId: destination,
        expectedWorkspaceId: source,
        expectedAccessVersion: accessVersion,
      },
      admin.cookie,
    );
    expect(moved.status).toBe(200);
    return { admin, creator, destination, board };
  }

  it("is not given a seat again by a board move to a workspace they are not in", async () => {
    const { creator, board } = await movedAway();
    expect(await surfacesFor(creator, board)).toEqual(CLOSED);
    expect((await boardRows(board.id, creator.id)).results).toEqual([]);
  });

  it("loses the seat when the board moves to a workspace they are not in while they are still in the source", async () => {
    const admin = await person();
    const creator = await person();
    const source = await createWorkspace(admin);
    const destination = await createWorkspace(admin);
    await add(admin, source, creator);
    const board = await createBoard(creator, source, "workspace");
    expect((await boardRows(board.id, creator.id)).results).toEqual([{ role: "member" }]);
    const live = await connect(creator, board.id);
    expect(live.status).toBe(101);

    const moved = await post(
      `/boards/${board.id}/move-workspace`,
      {
        operationId: crypto.randomUUID(),
        destinationWorkspaceId: destination,
        expectedWorkspaceId: source,
        expectedAccessVersion: 0,
      },
      admin.cookie,
    );
    expect(moved.status).toBe(200);

    expect(await closeCode(live.closed)).toBe(4010);
    expect(await surfacesFor(creator, board)).toEqual(CLOSED);
    expect((await boardRows(board.id, creator.id)).results).toEqual([]);
    expect(await env.DB.prepare("SELECT owner_id AS ownerId FROM boards WHERE id=?").bind(board.id).first()).toEqual({
      ownerId: creator.id,
    });
    expect(await surfacesFor(admin, board)).toEqual(OPENS);
    // Joining the board's new workspace gives it back through ownership, as joining again does.
    await add(admin, destination, creator);
    expect(await surfacesFor(creator, board)).toEqual(OPENS);
  });

  it("keeps a row added by hand when the board moves while they are outside the source", async () => {
    const admin = await person();
    const creator = await person();
    const source = await createWorkspace(admin);
    const destination = await createWorkspace(admin);
    await add(admin, source, creator);
    const board = await createBoard(creator, source, "workspace");
    expect((await removeFromWorkspace(admin, source, creator)).status).toBe(200);
    expect((await post(`/boards/${board.id}/members`, { userId: creator.id }, admin.cookie)).status).toBe(200);
    const { accessVersion } = (await env.DB.prepare("SELECT access_version AS accessVersion FROM boards WHERE id=?")
      .bind(board.id)
      .first<{ accessVersion: number }>())!;

    const moved = await post(
      `/boards/${board.id}/move-workspace`,
      {
        operationId: crypto.randomUUID(),
        destinationWorkspaceId: destination,
        expectedWorkspaceId: source,
        expectedAccessVersion: accessVersion,
      },
      admin.cookie,
    );
    expect(moved.status).toBe(200);

    // A guest grant survives a move like any guest's: the seat was already gone with the membership.
    expect((await boardRows(board.id, creator.id)).results).toEqual([{ role: "member" }]);
    expect(await surfacesFor(creator, board)).toEqual(OPENS);
  });

  it("keeps the seat a board move leaves while they are in the destination", async () => {
    const admin = await person();
    const creator = await person();
    const source = await createWorkspace(admin);
    const destination = await createWorkspace(admin);
    await add(admin, source, creator);
    await add(admin, destination, creator);
    const board = await createBoard(creator, source, "workspace");
    const moved = await post(
      `/boards/${board.id}/move-workspace`,
      {
        operationId: crypto.randomUUID(),
        destinationWorkspaceId: destination,
        expectedWorkspaceId: source,
        expectedAccessVersion: 0,
      },
      admin.cookie,
    );
    expect(moved.status).toBe(200);
    expect((await boardRows(board.id, creator.id)).results).toEqual([{ role: "member" }]);
  });

  it("opens the board only through a row added by hand, and a board member removing it cuts them off", async () => {
    const { admin, creator, board } = await movedAway();
    expect((await post(`/boards/${board.id}/members`, { userId: creator.id }, admin.cookie)).status).toBe(200);
    expect(await surfacesFor(creator, board)).toEqual(OPENS);
    expect(
      (await get(`/boards/${board.id}`, creator.cookie).then((r) => r.json<Board>())).capabilities.canManageBoard,
    ).toBe(false);
    const live = await connect(creator, board.id);
    expect(live.status).toBe(101);
    // Their own row stays theirs: nobody removes themselves.
    expect((await del(`/boards/${board.id}/members/${creator.id}`, {}, creator.cookie)).status).toBe(403);

    const removal = await del(
      `/boards/${board.id}/members/${creator.id}`,
      { operationId: crypto.randomUUID() },
      admin.cookie,
    );
    expect(removal.status).toBe(200);

    expect(await closeCode(live.closed)).toBe(4010);
    expect(await surfacesFor(creator, board)).toEqual(CLOSED);
    expect((await boardRows(board.id, creator.id)).results).toEqual([]);
    expect(await env.DB.prepare("SELECT owner_id AS ownerId FROM boards WHERE id=?").bind(board.id).first()).toEqual({
      ownerId: creator.id,
    });
    expect(await surfacesFor(admin, board)).toEqual(OPENS);
  });
});

describe("removing the board's creator while they are in its workspace", () => {
  it("answers 403 from the route and is refused by the journal when the route's check is bypassed", async () => {
    const admin = await person();
    const creator = await person();
    const peer = await person();
    const workspace = await createWorkspace(admin);
    await add(admin, workspace, creator);
    await add(admin, workspace, peer);
    const board = await createBoard(creator, workspace, "restricted");
    expect((await post(`/boards/${board.id}/members`, { userId: peer.id }, creator.cookie)).status).toBe(200);

    for (const by of [admin, peer, creator]) {
      const response = await del(
        `/boards/${board.id}/members/${creator.id}`,
        { operationId: crypto.randomUUID() },
        by.cookie,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "board owner cannot be removed" });
    }

    const actor = (await env.DB.prepare(
      `SELECT id,email,name,github_login AS githubLogin,avatar_version AS avatarVersion,timezone FROM users WHERE id=?`,
    )
      .bind(admin.id)
      .first<SessionUser>())!;
    await expect(
      runAccessChange(env, actor, {
        operationId: crypto.randomUUID(),
        kind: "board-member-remove",
        payload: { boardId: board.id, userId: creator.id },
        workspaceIds: [workspace],
        boards: [{ boardId: board.id, workspaceId: workspace }],
      }),
    ).rejects.toBeInstanceOf(AccessChangeConflict);
    expect((await boardRows(board.id, creator.id)).results).toEqual([{ role: "member" }]);
    expect(await surfacesFor(creator, board)).toEqual(OPENS);
  });
});

describe("adding oneself to a board", () => {
  // A row someone grants themselves is a guest row: it would keep the board open after the workspace access that let them in is gone.
  it("is refused by the route and by the journal, so removal from the workspace still closes the board", async () => {
    const admin = await person();
    const member = await person();
    const workspace = await createWorkspace(admin);
    await add(admin, workspace, member);
    const board = await createBoard(admin, workspace, "workspace");
    expect(await surfacesFor(member, board)).toEqual(OPENS);

    const response = await post(
      `/boards/${board.id}/members`,
      { userId: member.id, operationId: crypto.randomUUID() },
      member.cookie,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "cannot add self to board" });
    expect((await boardRows(board.id, member.id)).results).toEqual([]);

    const actor = (await env.DB.prepare(
      `SELECT id,email,name,github_login AS githubLogin,avatar_version AS avatarVersion,timezone FROM users WHERE id=?`,
    )
      .bind(member.id)
      .first<SessionUser>())!;
    await expect(
      runAccessChange(env, actor, {
        operationId: crypto.randomUUID(),
        kind: "board-member-add",
        payload: { boardId: board.id, userId: member.id },
        workspaceIds: [workspace],
        boards: [{ boardId: board.id, workspaceId: workspace }],
      }),
    ).rejects.toBeInstanceOf(AccessChangeConflict);
    expect((await boardRows(board.id, member.id)).results).toEqual([]);

    expect((await removeFromWorkspace(admin, workspace, member)).status).toBe(200);
    expect(await surfacesFor(member, board)).toEqual(CLOSED);
  });

  it("is never offered: the candidate list leaves the viewer out, by workspace and by exact email", async () => {
    const admin = await person();
    const member = await person();
    const peer = await person();
    const workspace = await createWorkspace(admin);
    await add(admin, workspace, member);
    await add(admin, workspace, peer);
    const board = await createBoard(admin, workspace, "workspace");
    const candidates = async (query = "") =>
      (
        await (
          await get(`/boards/${board.id}/membership-candidates${query}`, member.cookie)
        ).json<{ candidates: Array<{ id: string }> }>()
      ).candidates.map((c) => c.id);

    expect(await candidates()).toEqual([peer.id]);
    expect(await candidates(`?email=${encodeURIComponent(member.email)}`)).toEqual([]);
    expect(await candidates(`?email=${encodeURIComponent(peer.email)}`)).toEqual([peer.id]);
  });
});

describe("a loop of board grants that leads back to someone losing workspace access", () => {
  const setRole = (by: Person, workspaceId: string, who: Person, role: "admin" | "member") =>
    request(
      `/workspaces/${workspaceId}/members/${who.id}`,
      "PATCH",
      { role, operationId: crypto.randomUUID() },
      by.cookie,
    );
  const grant = async (by: Person, board: Board, who: Person) =>
    expect(
      (await post(`/boards/${board.id}/members`, { userId: who.id, operationId: crypto.randomUUID() }, by.cookie))
        .status,
    ).toBe(200);
  const grantedBy = (boardId: string, userId: string) =>
    env.DB.prepare("SELECT granted_by AS grantedBy FROM board_members WHERE board_id=? AND user_id=?")
      .bind(boardId, userId)
      .first();

  /** `owner` runs the workspace and made two Private boards in it; `a` is an admin there, `b` and `c` plain members. */
  async function team() {
    const owner = await person();
    const a = await person();
    const b = await person();
    const c = await person();
    const workspace = await createWorkspace(owner);
    expect(
      (
        await post(
          `/workspaces/${workspace}/members`,
          { userId: a.id, role: "admin", operationId: crypto.randomUUID() },
          owner.cookie,
        )
      ).status,
    ).toBe(200);
    await add(owner, workspace, b);
    await add(owner, workspace, c);
    const boards = [
      await createBoard(owner, workspace, "restricted"),
      await createBoard(owner, workspace, "restricted"),
    ] as const;
    return { owner, a, b, c, workspace, boards };
  }

  for (const lose of ["removed", "demoted"] as const) {
    it(`takes A's row that B granted back once A is ${lose}, and keeps B's`, async () => {
      const { owner, a, b, workspace, boards } = await team();
      for (const board of boards) {
        // A opens the Private boards as an admin, adds B, and B adds A back: neither is a self-add.
        await grant(a, board, b);
        await grant(b, board, a);
        expect(await grantedBy(board.id, b.id)).toEqual({ grantedBy: a.id });
        expect(await grantedBy(board.id, a.id)).toEqual({ grantedBy: b.id });
      }
      const live = await connect(a, boards[0].id);
      expect(live.status).toBe(101);

      const operationId = crypto.randomUUID();
      const change = () =>
        lose === "removed"
          ? del(`/workspaces/${workspace}/members/${a.id}`, { operationId }, owner.cookie)
          : request(`/workspaces/${workspace}/members/${a.id}`, "PATCH", { role: "member", operationId }, owner.cookie);
      const first = await change();
      expect(first.status).toBe(200);

      expect(await closeCode(live.closed)).toBe(4010);
      for (const board of boards) {
        expect(await surfacesFor(a, board)).toEqual(CLOSED);
        expect((await boardRows(board.id, a.id)).results).toEqual([]);
        // B's row came from A but is B's: a grant someone chose to give survives the granter's removal (ADR 0019).
        expect(await surfacesFor(b, board)).toEqual(OPENS);
        expect(await grantedBy(board.id, b.id)).toEqual({ grantedBy: a.id });
      }
      // A lost response's retry replays the recorded answer and changes nothing.
      const replay = await change();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(await first.json());
      expect((await boardRows(boards[0].id, b.id)).results).toEqual([{ role: "member" }]);
    });
  }

  it("takes A's row at the end of a longer loop, A to B to C and back to A", async () => {
    const {
      owner,
      a,
      b,
      c,
      workspace,
      boards: [board],
    } = await team();
    await grant(a, board, b);
    await grant(b, board, c);
    await grant(c, board, a);

    expect((await setRole(owner, workspace, a, "member")).status).toBe(200);
    expect(await surfacesFor(a, board)).toEqual(CLOSED);
    expect(await surfacesFor(b, board)).toEqual(OPENS);
    expect(await surfacesFor(c, board)).toEqual(OPENS);

    // Made admin again, A opens the board as one, is added back by C, and loses it again when removed.
    expect((await setRole(owner, workspace, a, "admin")).status).toBe(200);
    await grant(c, board, a);
    expect((await removeFromWorkspace(owner, workspace, a)).status).toBe(200);
    expect(await surfacesFor(a, board)).toEqual(CLOSED);
  });

  it("keeps A's row from someone whose own access does not come from A", async () => {
    const {
      owner,
      a,
      c,
      workspace,
      boards: [board],
    } = await team();
    // The creator's own seat is no grant, so C's access ends with the creator, not with A.
    await grant(owner, board, c);
    await grant(c, board, a);

    expect((await removeFromWorkspace(owner, workspace, a)).status).toBe(200);
    expect(await surfacesFor(a, board)).toEqual(OPENS);
    expect(await grantedBy(board.id, a.id)).toEqual({ grantedBy: c.id });
  });

  it("follows a loop of grants that does not pass through A to its end, and keeps A's row", async () => {
    const {
      owner,
      a,
      b,
      c,
      workspace,
      boards: [board],
    } = await team();
    // B and C granted each other: the creator adds B, B adds C, the creator takes B off, and C adds B back.
    await grant(owner, board, b);
    await grant(b, board, c);
    expect(
      (await del(`/boards/${board.id}/members/${b.id}`, { operationId: crypto.randomUUID() }, owner.cookie)).status,
    ).toBe(200);
    await grant(c, board, b);
    expect(await grantedBy(board.id, b.id)).toEqual({ grantedBy: c.id });
    expect(await grantedBy(board.id, c.id)).toEqual({ grantedBy: b.id });
    await grant(b, board, a);

    expect((await removeFromWorkspace(owner, workspace, a)).status).toBe(200);
    expect(await surfacesFor(a, board)).toEqual(OPENS);
  });
});
