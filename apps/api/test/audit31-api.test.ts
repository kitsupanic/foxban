import { SELF, env } from "cloudflare:test";
import { REALTIME_PROTOCOL_VERSION, type ServerMessage } from "@foxban/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, OWNER, adminSession, deliver, github, installApp, installation, repo, useFakeGitHub } from "./github-test-kit";

/**
 * Audit 31, API side: the routes that spend the instance's GitHub quota (manual PR link, create branch, create pull
 * request) and a card transfer (up to 1 GiB of R2 per run) are rate limited per member. A refused request makes no
 * GitHub call and moves nothing.
 */
useFakeGitHub();
beforeEach(installApp);

const REPO_ID = 101;
const IP = { "CF-Connecting-IP": "198.51.100.231" };

/** Spends `key` on the auth limiter, right before the request it should refuse. */
async function spend(key: string): Promise<void> {
  for (let i = 0; i < 200 && (await env.AUTH_RATE_LIMITER.limit({ key })).success; i++);
}

const userId = async (cookie: string) => (await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>()).id;

function post(path: string, body: unknown, cookie: string, extra?: Record<string, string>): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, ...extra },
    body: JSON.stringify(body),
  });
}

/** A fresh board with one column `col` and one card, made through the real socket. */
async function newBoard(cookie: string): Promise<{ id: string; cardId: string }> {
  const key = `R${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
  const created = await post("/boards", { name: `Board ${key}`, key, workspaceId: await firstWorkspaceId(cookie) }, cookie);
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
  return { id, cardId };
}

describe("the GitHub routes", () => {
  it("answer 429 once the member's GitHub limit is spent, without calling GitHub", async () => {
    const cookie = await adminSession();
    const board = await newBoard(cookie);
    expect((await deliver("installation", { action: "created", installation: installation(), repositories: [repo(REPO_ID, `${OWNER}/api`)] })).status).toBe(200);
    await spend(`github:${await userId(cookie)}`);
    github.calls.length = 0;

    const base = `/boards/${board.id}/cards/${board.cardId}/development`;
    for (const [path, body] of [
      [`${base}/pull-requests`, { pullRequest: "5", repositoryId: REPO_ID }],
      [`${base}/create-branch`, { repositoryId: REPO_ID }],
      [`${base}/create-pull-request`, { repositoryId: REPO_ID }],
    ] as const) {
      const limited = await post(path, body, cookie, IP);
      expect(limited.status, path).toBe(429);
      expect(await limited.json()).toEqual({ error: "too many requests" });
    }
    expect(github.calls).toEqual([]);
  });
});

describe("the card transfer route", () => {
  it("answers 429 once the member's transfer limit is spent, and the card stays on its board", async () => {
    const cookie = await adminSession();
    const source = await newBoard(cookie);
    const destination = await newBoard(cookie);
    await spend(`transfer:${await userId(cookie)}`);

    const limited = await post(
      `/boards/${source.id}/cards/${source.cardId}/transfer`,
      { transferId: crypto.randomUUID(), destinationBoardId: destination.id, destinationColumnId: "col" },
      cookie,
      IP,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too many requests" });

    const stayed = await SELF.fetch(`${ORIGIN}/boards/${source.id}/cards/${source.cardId}/development`, { headers: { cookie } });
    expect(stayed.status).toBe(200);
    const arrived = await SELF.fetch(`${ORIGIN}/boards/${destination.id}/cards/${source.cardId}/development`, { headers: { cookie } });
    expect(arrived.status).toBe(404);
  });
});
