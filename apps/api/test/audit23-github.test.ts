import { SELF, env, runInDurableObject } from "cloudflare:test";
import { REALTIME_PROTOCOL_VERSION, type ServerMessage } from "@foxban/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { firstWorkspaceId } from "./first-workspace";
import { API, ORIGIN, OWNER, adminSession, deliver, github, installApp, installation, repo, useFakeGitHub } from "./github-test-kit";

/**
 * Audit 23: an old manual pull request link whose repo GitHub says is gone (token mint 422, or read by id 404) is
 * dropped instead of being asked about on every card read; a passing failure keeps it. A card holds at most one old
 * link (`card_github_pull_requests` is keyed by card), so a read costs at most three GitHub calls.
 * The kit's fake GitHub is extended with `GET /repos/{owner}/{repo}/pulls/{number}` and switchable failures for the
 * token mint and the read by id.
 */
useFakeGitHub();
beforeEach(installApp);

const REPO_ID = 101;
const REPO_NAME = `${OWNER}/api`;

/** Status the fake GitHub answers the token mint or the repo read by id with, instead of success. */
const failures = { mint: null as number | null, repoRead: null as number | null };

beforeEach(() => {
  Object.assign(failures, { mint: null, repoRead: null });
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== API) return inner(input, init);
    const method = init?.method ?? "GET";
    if (failures.mint !== null && method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      github.calls.push(`${method} ${url.pathname}`);
      return Response.json({ message: "Refused" }, { status: failures.mint });
    }
    if (failures.repoRead !== null && method === "GET" && /^\/repositories\/\d+$/.test(url.pathname)) {
      github.calls.push(`${method} ${url.pathname}`);
      return Response.json({ message: "Refused" }, { status: failures.repoRead });
    }
    const pull = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (!pull) return inner(input, init);
    github.calls.push(`${method} ${url.pathname}`);
    const number = Number(pull[3]);
    return Response.json({
      number,
      title: `Old PR ${number}`,
      state: "open",
      draft: false,
      merged_at: null,
      html_url: `https://github.example/${REPO_NAME}/pull/${number}`,
      updated_at: "2026-11-12T10:00:00Z",
      base: { repo: { id: REPO_ID, full_name: REPO_NAME } },
    });
  }) as typeof fetch;
});

type TestBoard = { id: string; cookie: string; cardId: string };

async function newBoard(): Promise<TestBoard> {
  const cookie = await adminSession();
  const key = `T${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
  const created = await SELF.fetch(`${ORIGIN}/boards`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: `Board ${key}`, key, workspaceId: await firstWorkspaceId(cookie) }),
  });
  expect(created.status).toBe(200);
  const { id } = await created.json<{ id: string }>();

  const response = await SELF.fetch(`${ORIGIN}/boards/${id}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, { headers: { Upgrade: "websocket", cookie } });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: ServerMessage[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as ServerMessage);
  });
  socket.accept();
  const cardId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "column.create", mutationId: crypto.randomUUID(), id: "col", title: "To do", position: "a0" }));
  socket.send(JSON.stringify({ type: "card.create", mutationId: crypto.randomUUID(), id: cardId, columnId: "col", title: "Card", position: "a0" }));
  await expect.poll(() => frames.some((frame) => frame.type === "card.numbered")).toBe(true);
  socket.close();
  return { id, cookie, cardId };
}

async function connect() {
  const response = await deliver("installation", { action: "created", installation: installation(), repositories: [repo(REPO_ID, REPO_NAME)] });
  expect(response.status).toBe(200);
}

/** Seeds the old one-per-card association, which only the old per-board integration wrote. */
async function seedOldAssociation(board: TestBoard, number: number) {
  await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board.id)), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO card_github_pull_requests(card_id, repository_id, pull_number, revision) VALUES (?, ?, ?, ?)",
      board.cardId,
      REPO_ID,
      number,
      crypto.randomUUID(),
    );
  });
}

const oldAssociations = (board: TestBoard) =>
  runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board.id)), (_instance, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM card_github_pull_requests").one().n,
  );

async function numbersOn(board: TestBoard): Promise<number[]> {
  const response = await SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/${board.cardId}/development`, { headers: { cookie: board.cookie } });
  expect(response.status).toBe(200);
  return (await response.json<{ pullRequests: Array<{ number: number }> }>()).pullRequests.map((pr) => pr.number).sort((a, b) => a - b);
}

const callsTo = (pattern: RegExp) => github.calls.filter((call) => pattern.test(call)).length;
const MINT = /^POST \/app\/installations\/\d+\/access_tokens$/;
const REPO_READ = /^GET \/repositories\/\d+$/;
const PULL_READ = /^GET \/repos\/[^/]+\/[^/]+\/pulls\/\d+$/;

describe("an old pull request link on a card", () => {
  it("costs one token, one repo read and one pull request read, once", async () => {
    const board = await newBoard();
    await connect();
    await seedOldAssociation(board, 5);
    github.calls.length = 0;

    expect(await numbersOn(board)).toEqual([5]);
    expect([callsTo(MINT), callsTo(REPO_READ), callsTo(PULL_READ)]).toEqual([1, 1, 1]);

    github.calls.length = 0;
    expect(await numbersOn(board)).toEqual([5]);
    expect(github.calls).toEqual([]);
  });

  it("is dropped when GitHub says its repo is gone, so the next read asks nothing", async () => {
    for (const failure of [{ mint: 422 }, { repoRead: 404 }]) {
      const board = await newBoard();
      await connect();
      await seedOldAssociation(board, 5);
      Object.assign(failures, failure);
      github.calls.length = 0;

      expect(await numbersOn(board)).toEqual([]);
      expect(await oldAssociations(board)).toBe(0);
      expect(callsTo(PULL_READ)).toBe(0);

      github.calls.length = 0;
      expect(await numbersOn(board)).toEqual([]);
      expect(github.calls).toEqual([]);
      Object.assign(failures, { mint: null, repoRead: null });
    }
  });

  it("is kept while the token or repo read fails for a while, and adopted once it answers", async () => {
    for (const failure of [{ mint: 404 }, { mint: 503 }, { mint: 403 }, { repoRead: 503 }, { repoRead: 422 }]) {
      const board = await newBoard();
      await connect();
      await seedOldAssociation(board, 5);
      Object.assign(failures, failure);

      expect(await numbersOn(board)).toEqual([]);
      expect(await oldAssociations(board)).toBe(1);

      Object.assign(failures, { mint: null, repoRead: null });
      expect(await numbersOn(board)).toEqual([5]);
    }
  });
});
