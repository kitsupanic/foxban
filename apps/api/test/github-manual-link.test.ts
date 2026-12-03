import { SELF, env, runInDurableObject } from "cloudflare:test";
import { firstWorkspaceId } from "./first-workspace";
import { REALTIME_PROTOCOL_VERSION, type ServerMessage } from "@foxban/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { API, ORIGIN, OWNER, PASSWORD, adminSession, deliver, github, installApp, installation, repo, useFakeGitHub } from "./github-test-kit";

/**
 * Linking a pull request to a card by hand, and unlinking one (ADR 0064, #14), all
 * through the real Worker. The fake GitHub from the kit is extended here with the one
 * read a manual link makes: `GET /repos/{owner}/{repo}/pulls/{number}`. Boards get
 * fresh keys per test because storage outlives a test.
 */
useFakeGitHub();
beforeEach(installApp);

const REPO_ID = 101;
const REPO_NAME = `${OWNER}/api`;

type FakePull = { title: string; state?: "open" | "closed"; merged?: boolean; updatedAt?: string; baseRepoId?: number; status?: number };
const pulls = new Map<number, FakePull>();
/** How many pull request reads reached the fake GitHub. */
let pullReads = 0;
const BASE_TIME = Date.UTC(2026, 10, 12, 10, 0, 0);
const at = (seconds: number) => new Date(BASE_TIME + seconds * 1000).toISOString();

beforeEach(() => {
  pulls.clear();
  pullReads = 0;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = url.origin === API && url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (!match) return inner(input, init);
    const bearer = new Headers(init?.headers).get("authorization") ?? "";
    if (!bearer.startsWith("Bearer ghs_installation_")) return Response.json({ message: "Bad credentials" }, { status: 401 });
    const number = Number(match[3]);
    const pull = pulls.get(number);
    pullReads += 1;
    if (`${match[1]}/${match[2]}`.toLowerCase() !== REPO_NAME.toLowerCase() || !pull) return Response.json({ message: "Not Found" }, { status: 404 });
    if (pull.status !== undefined) return Response.json({ message: "Refused" }, { status: pull.status });
    return Response.json({
      number,
      title: pull.title,
      state: pull.state ?? "open",
      draft: false,
      merged_at: pull.merged ? at(0) : null,
      html_url: `https://github.example/${REPO_NAME}/pull/${number}`,
      updated_at: pull.updatedAt ?? at(0),
      base: { repo: { id: pull.baseRepoId ?? REPO_ID, full_name: REPO_NAME } },
    });
  }) as typeof fetch;
});

type BoardSocket = { frames: ServerMessage[]; send(message: object): void; close(): void };

async function openSocket(boardId: string, cookie: string): Promise<BoardSocket> {
  const response = await SELF.fetch(`${ORIGIN}/boards/${boardId}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
    headers: { Upgrade: "websocket", cookie },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: ServerMessage[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as ServerMessage);
  });
  socket.accept();
  return { frames, send: (message) => socket.send(JSON.stringify(message)), close: () => socket.close() };
}

type TestBoard = { id: string; key: string; cookie: string; cardIds: string[]; taskNumbers: number[] };

async function newBoard(cardCount = 1, owner?: string): Promise<TestBoard> {
  const cookie = owner ?? (await adminSession());
  const key = `T${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
  const created = await SELF.fetch(`${ORIGIN}/boards`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: `Board ${key}`, key, workspaceId: await firstWorkspaceId(cookie) }),
  });
  expect(created.status).toBe(200);
  const { id } = await created.json<{ id: string }>();

  const socket = await openSocket(id, cookie);
  socket.send({ type: "column.create", mutationId: crypto.randomUUID(), id: "col", title: "To do", position: "a0" });
  const cardIds = Array.from({ length: cardCount }, () => crypto.randomUUID());
  cardIds.forEach((cardId, index) => {
    socket.send({ type: "card.create", mutationId: crypto.randomUUID(), id: cardId, columnId: "col", title: `Card ${index + 1}`, position: `a${index}` });
  });
  await expect.poll(() => socket.frames.filter((frame) => frame.type === "card.numbered").length).toBe(cardCount);
  const numbers = new Map(socket.frames.flatMap((frame) => (frame.type === "card.numbered" ? [[frame.id, frame.taskNumber] as const] : [])));
  socket.close();
  return { id, key, cookie, cardIds, taskNumbers: cardIds.map((cardId) => numbers.get(cardId)!) };
}

/** A signed-in user who is not a member of the board (admins can open every board, so this one is invited and plain). */
async function strangerCookie(board: TestBoard): Promise<string> {
  const invite = await SELF.fetch(`${ORIGIN}/invites`, { method: "POST", headers: { cookie: board.cookie } });
  expect(invite.status).toBe(201);
  const signup = await SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `stranger-${board.key}@example.com`, name: "Stranger", password: PASSWORD, invite: (await invite.json<{ token: string }>()).token }),
  });
  expect(signup.status).toBe(200);
  return signup.headers.get("set-cookie")!.split(";")[0]!;
}

async function pullRequestsOn(board: TestBoard, index = 0) {
  const response = await SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/${board.cardIds[index]}/development`, { headers: { cookie: board.cookie } });
  expect(response.status).toBe(200);
  return (await response.json<{ pullRequests: Array<{ number: number; title: string; state: string; repository: string; url: string }> }>()).pullRequests;
}

const numbersOn = async (board: TestBoard, index = 0) => (await pullRequestsOn(board, index)).map((pr) => pr.number);

async function connect(repoId = REPO_ID, fullName = REPO_NAME) {
  const response = await deliver("installation", { action: "created", installation: installation(), repositories: [repo(repoId, fullName)] });
  expect(response.status).toBe(200);
}

/** Links by hand: `POST /boards/:id/cards/:cardId/development/pull-requests`. */
function link(board: TestBoard, index: number, body: object, cookie = board.cookie) {
  return SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/${board.cardIds[index]}/development/pull-requests`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
}

/** Unlinks: `DELETE /boards/:id/cards/:cardId/development/pull-requests/:repositoryId/:number`. */
function unlink(board: TestBoard, index: number, number: number, repositoryId = REPO_ID, cookie = board.cookie) {
  return SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/${board.cardIds[index]}/development/pull-requests/${repositoryId}/${number}`, {
    method: "DELETE",
    headers: { cookie },
  });
}

function pullRequestEvent(options: { number?: number; action?: string; title?: string; state?: "open" | "closed"; merged?: boolean; updatedAt?: string } = {}) {
  const { number = 5, state = "open" } = options;
  return {
    action: options.action ?? "opened",
    number,
    repository: repo(REPO_ID, REPO_NAME),
    pull_request: {
      number,
      title: options.title ?? "Untitled work",
      body: null,
      state,
      draft: false,
      merged: options.merged ?? false,
      html_url: `https://github.example/${REPO_NAME}/pull/${number}`,
      updated_at: options.updatedAt ?? at(0),
      head: { ref: "main-work", repo: { id: REPO_ID } },
    },
  };
}

describe("linking a pull request by hand", () => {
  it("takes a number and a connected repo, and shows the pull request on the card", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Rework the importer" });

    const response = await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });

    expect(response.status).toBe(200);
    const expected = [
      {
        repositoryId: REPO_ID,
        repository: REPO_NAME,
        number: 5,
        title: "Rework the importer",
        state: "open",
        url: `https://github.example/${REPO_NAME}/pull/5`,
        updatedAt: BASE_TIME,
      },
    ];
    expect((await response.json<{ pullRequests: unknown[] }>()).pullRequests).toEqual(expected);
    expect(await pullRequestsOn(board)).toEqual(expected);
  });

  it("takes a pull request URL, in any letter case, and also a #number", async () => {
    const board = await newBoard(2);
    await connect();
    pulls.set(6, { title: "By URL" });
    pulls.set(7, { title: "By hash", state: "closed", merged: true });

    expect((await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME.toUpperCase()}/pull/6?diff=split` })).status).toBe(200);
    expect((await link(board, 1, { pullRequest: "#7", repositoryId: REPO_ID })).status).toBe(200);

    expect(await pullRequestsOn(board, 0)).toEqual([expect.objectContaining({ number: 6, title: "By URL", state: "open" })]);
    expect(await pullRequestsOn(board, 1)).toEqual([expect.objectContaining({ number: 7, state: "merged" })]);
  });

  // ADR 0107: the stored name is stale, so a URL naming it may mean another repo that took the name; never link the
  // connected repo's pull request of that number instead.
  it("refuses a URL that names the connected repo's old name once the repo lives at another", async () => {
    const board = await newBoard();
    await connect(REPO_ID, `${OWNER}/old-api`);
    github.renamed.set(REPO_ID, REPO_NAME);
    pulls.set(7, { title: "Not the one pasted" });

    const response = await link(board, 0, { pullRequest: `https://github.com/${OWNER}/old-api/pull/7` });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "wrong_repository" });
    expect(await pullRequestsOn(board)).toEqual([]);
  });

  // ADR 0110: the stored name is stale after a quiet rename, so a URL with the new name is linked through the picked
  // repo, whose live name must match the URL.
  it("links a URL with a renamed repo's new name through the picked repo, and refuses another repo's URL", async () => {
    const board = await newBoard(2);
    await connect(REPO_ID, `${OWNER}/old-api`);
    github.renamed.set(REPO_ID, REPO_NAME);
    pulls.set(7, { title: "Pasted by its new name" });

    // First, while the stored name is still the old one, so the URL's name matches no stored row.
    expect((await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME}/pull/7`, repositoryId: REPO_ID })).status).toBe(200);
    expect(await pullRequestsOn(board, 0)).toEqual([expect.objectContaining({ number: 7, title: "Pasted by its new name" })]);

    // Refused from the repo's live name alone, before any pull request read (#404 does not exist).
    const stranger = await link(board, 1, { pullRequest: "https://github.com/Stranger/elsewhere/pull/404", repositoryId: REPO_ID });
    expect(stranger.status).toBe(409);
    expect(await stranger.json()).toMatchObject({ code: "wrong_repository" });
    expect(await pullRequestsOn(board, 1)).toEqual([]);
  });

  // Stored names are not unique: a repo renamed away keeps the old name until its next event, so a URL's name can
  // match that stale row. The picked repo is found by id, never by such a name.
  it("links through the picked repo when another connected repo still holds the URL's name as a stale one", async () => {
    const board = await newBoard();
    await connect();
    // Written directly: an event or backfill for it would heal the name. Below REPO_ID, so a by-name scan meets it first.
    await env.DB.prepare("INSERT INTO github_repos (repo_id, installation_id, full_name, connected_at) VALUES (50, ?, ?, ?)")
      .bind(installation().id, REPO_NAME, Date.now())
      .run();
    pulls.set(9, { title: "In the picked repo" });

    expect((await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME}/pull/9`, repositoryId: REPO_ID })).status).toBe(200);
    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ repositoryId: REPO_ID, number: 9 })]);
    await env.DB.prepare("DELETE FROM github_repos WHERE repo_id = 50").run();
  });

  // The form always sends the repo its list shows, and says a URL can name any connected one.
  it("links a URL of another connected repo than the picked one", async () => {
    const board = await newBoard();
    await connect(202, `${OWNER}/web`);
    await connect();
    github.renamed.set(202, `${OWNER}/web`);
    pulls.set(9, { title: "In the URL's repo" });

    expect((await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME}/pull/9`, repositoryId: 202 })).status).toBe(200);

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ repositoryId: REPO_ID, number: 9 })]);
  });

  // The form preselects a repo, and the App may have lost that one while its row is still listed.
  it("links a URL of a readable repo though GitHub refuses the picked one", async () => {
    const board = await newBoard();
    await connect(203, `${OWNER}/lost`);
    await connect();
    pulls.set(9, { title: "In the URL's repo" });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const refused = url.endsWith("/access_tokens") && String(init?.body).includes("203");
      return refused ? Response.json({ message: "Unprocessable Entity" }, { status: 422 }) : inner(input, init);
    }) as typeof fetch;

    expect((await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME}/pull/9`, repositoryId: 203 })).status).toBe(200);
    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ repositoryId: REPO_ID, number: 9 })]);

    // A URL of the refused repo itself still says why.
    const lost = await link(board, 0, { pullRequest: `https://github.com/${OWNER}/lost/pull/9`, repositoryId: 203 });
    expect([lost.status, (await lost.json<{ code: string }>()).code]).toEqual([409, "github_access"]);
  });

  it("is repeatable: the same link twice leaves one row", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Once" });

    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID })).status).toBe(200);
    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID })).status).toBe(200);

    expect(await numbersOn(board)).toEqual([5]);
  });

  it("makes later events for that pull request update the card, though they name no key", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Rework the importer" });
    await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });

    await deliver("pull_request", pullRequestEvent({ action: "closed", state: "closed", merged: true, title: "Rework the importer", updatedAt: at(30) }));

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ number: 5, state: "merged" })]);
  });

  it("refuses what it cannot link, with a reason, and writes nothing", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Exists" });
    pulls.set(8, { title: "Targets elsewhere", baseRepoId: 999 });
    const code = async (response: Response) => (await response.json<{ code: string }>()).code;

    const garbage = await link(board, 0, { pullRequest: "not a pull request" });
    expect([garbage.status, await code(garbage)]).toEqual([400, "invalid_pr_reference"]);
    const noRepo = await link(board, 0, { pullRequest: "5" });
    expect([noRepo.status, await code(noRepo)]).toEqual([400, "repository_required"]);
    const unconnected = await link(board, 0, { pullRequest: "5", repositoryId: 777 });
    expect([unconnected.status, await code(unconnected)]).toEqual([409, "repo_not_connected"]);
    // A URL naming no connected repo by its stored name may be a connected one renamed since: ask for the repository.
    const otherUrl = await link(board, 0, { pullRequest: "https://github.com/Stranger/elsewhere/pull/5" });
    expect([otherUrl.status, await code(otherUrl)]).toEqual([400, "repository_required"]);
    const mismatch = await link(board, 0, { pullRequest: `https://github.com/${REPO_NAME}/pull/5`, repositoryId: 777 });
    expect(mismatch.status).toBe(409);
    const missing = await link(board, 0, { pullRequest: "404", repositoryId: REPO_ID });
    expect([missing.status, await code(missing)]).toEqual([404, "pr_unavailable"]);
    const foreign = await link(board, 0, { pullRequest: "8", repositoryId: REPO_ID });
    expect([foreign.status, await code(foreign)]).toEqual([409, "wrong_repository"]);

    expect(await pullRequestsOn(board)).toEqual([]);
  });

  it("says the App lost access when GitHub refuses the installation token, not that the pull request is missing", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Behind a lost installation" });
    const inner = globalThis.fetch;
    // 404 or 422 from the token mint: the repo left the installation, or the installation is gone.
    for (const status of [404, 422]) {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return url.endsWith("/access_tokens") ? Response.json({ message: "Not Found" }, { status }) : inner(input, init);
      }) as typeof fetch;
      const response = await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });
      expect([response.status, (await response.json<{ code: string }>()).code]).toEqual([409, "github_access"]);
    }
    globalThis.fetch = inner;

    expect(pullReads).toBe(0);
    expect(await pullRequestsOn(board)).toEqual([]);
  });

  it("is limited to members of the board, and to cards that exist", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Members only" });
    const outsider = await strangerCookie(board);

    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID }, "")).status).toBe(401);
    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID }, outsider)).status).toBe(403);
    const ghost = await SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/no-such-card/development/pull-requests`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: board.cookie },
      body: JSON.stringify({ pullRequest: "5", repositoryId: REPO_ID }),
    });
    expect(ghost.status).toBe(404);
    expect(await pullRequestsOn(board)).toEqual([]);
  });
});

describe("unlinking a pull request", () => {
  it("removes it from the card, and a later event that still names the key does not bring it back", async () => {
    const board = await newBoard();
    await connect();
    const named = (updatedAt: string, title = `${board.key}-1 login`) => pullRequestEvent({ title, updatedAt });
    await deliver("pull_request", named(at(0)));
    expect(await numbersOn(board)).toEqual([5]);

    const response = await unlink(board, 0, 5);
    expect(response.status).toBe(200);
    expect((await response.json<{ pullRequests: unknown[] }>()).pullRequests).toEqual([]);
    expect(await numbersOn(board)).toEqual([]);

    await deliver("pull_request", named(at(10), `${board.key}-1 login again`));
    await deliver("pull_request", pullRequestEvent({ action: "closed", state: "closed", merged: true, title: `${board.key}-1 login`, updatedAt: at(20) }));
    expect(await numbersOn(board)).toEqual([]);
  });

  it("holds for that card only: another card the pull request names keeps it, and keeps updating", async () => {
    const board = await newBoard(2);
    await connect();
    const title = `${board.key}-1 and ${board.key}-2`;
    await deliver("pull_request", pullRequestEvent({ title }));

    expect((await unlink(board, 0, 5)).status).toBe(200);
    await deliver("pull_request", pullRequestEvent({ action: "closed", state: "closed", merged: true, title, updatedAt: at(20) }));

    expect(await numbersOn(board, 0)).toEqual([]);
    expect(await pullRequestsOn(board, 1)).toEqual([expect.objectContaining({ number: 5, state: "merged" })]);
  });

  it("stops routing events for a pull request nothing links any more", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "No key here" });
    await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });
    expect(await (await deliver("pull_request", pullRequestEvent({ title: "No key here", updatedAt: at(5) }))).json()).toEqual({ result: "applied" });

    await unlink(board, 0, 5);

    expect(await (await deliver("pull_request", pullRequestEvent({ title: "No key here", updatedAt: at(10) }))).json()).toEqual({ result: "dropped" });
  });

  it("can be undone by linking by hand again, and that link holds against later events", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: `${board.key}-1 login` });
    await deliver("pull_request", pullRequestEvent({ title: `${board.key}-1 login` }));
    await unlink(board, 0, 5);

    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID })).status).toBe(200);
    await deliver("pull_request", pullRequestEvent({ action: "closed", state: "closed", merged: true, title: `${board.key}-1 login`, updatedAt: at(20) }));

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ number: 5, state: "merged" })]);
  });

  it("answers 404 for a pull request the card does not link, and for a card that does not exist", async () => {
    const board = await newBoard();
    await connect();

    const none = await unlink(board, 0, 5);
    expect([none.status, (await none.json<{ code: string }>()).code]).toEqual([404, "not_linked"]);
    const ghost = await SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/no-such-card/development/pull-requests/${REPO_ID}/5`, { method: "DELETE", headers: { cookie: board.cookie } });
    expect(ghost.status).toBe(404);
  });

  it("is limited to members of the board", async () => {
    const board = await newBoard();
    await connect();
    await deliver("pull_request", pullRequestEvent({ title: `${board.key}-1` }));
    const outsider = await strangerCookie(board);

    expect((await unlink(board, 0, 5, REPO_ID, "")).status).toBe(401);
    expect((await unlink(board, 0, 5, REPO_ID, outsider)).status).toBe(403);
    expect(await numbersOn(board)).toEqual([5]);
  });
});

describe("peers", () => {
  const hintsFor = (socket: BoardSocket, cardId: string) =>
    socket.frames.filter((frame) => frame.type === "github.invalidated" && frame.scope === "card" && frame.cardId === cardId);

  it("are told when a pull request is linked and when it is unlinked, without a reload", async () => {
    const board = await newBoard(2);
    await connect();
    pulls.set(5, { title: "Watched" });
    const live = await openSocket(board.id, board.cookie);

    await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });
    await expect.poll(() => hintsFor(live, board.cardIds[0]!).length).toBe(1);

    await unlink(board, 0, 5);
    await expect.poll(() => hintsFor(live, board.cardIds[0]!).length).toBe(2);
    expect(hintsFor(live, board.cardIds[1]!)).toHaveLength(0);
    live.close();
  });
});

describe("a pull request linked by hand before this model", () => {
  /** Seeds the old one-per-card association, which only the old per-board integration wrote. */
  async function seedOldAssociation(board: TestBoard, index: number, repositoryId: number, pullNumber: number) {
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board.id));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO card_github_pull_requests(card_id, repository_id, pull_number, revision) VALUES (?, ?, ?, ?)",
        board.cardIds[index],
        repositoryId,
        pullNumber,
        crypto.randomUUID(),
      );
    });
  }

  it("shows on the card once its repo is connected, with the pull request's current state", async () => {
    const board = await newBoard();
    pulls.set(5, { title: "Linked long ago", state: "closed", merged: true });
    await seedOldAssociation(board, 0, REPO_ID, 5);

    // Not connected yet: nothing to read it with, so nothing shows.
    expect(await pullRequestsOn(board)).toEqual([]);
    await connect();

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ number: 5, title: "Linked long ago", state: "merged", repository: REPO_NAME })]);
  });

  const oldAssociations = (board: TestBoard) =>
    runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board.id)), (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM card_github_pull_requests").one().n,
    );

  it("is forgotten once GitHub says it can never be adopted, so opening the card stops asking", async () => {
    for (const pull of [undefined, { title: "Unprocessable", status: 422 }, { title: "Fork base", baseRepoId: 999 }]) {
      const board = await newBoard();
      await connect();
      pulls.clear();
      if (pull) pulls.set(5, pull);
      await seedOldAssociation(board, 0, REPO_ID, 5);
      pullReads = 0;

      expect(await pullRequestsOn(board)).toEqual([]);
      expect([pullReads, await oldAssociations(board)]).toEqual([1, 0]);
      expect(await pullRequestsOn(board)).toEqual([]);
      expect(pullReads).toBe(1);
    }
  });

  // ADR 0106: the stored name is stale after a rename; the old name now answers 404 (or another repo), so the link
  // must be read at the name GitHub gives the repo's id, not dropped.
  it("is read at its repo's live name after a rename, and adopted, not dropped", async () => {
    const board = await newBoard();
    await connect(REPO_ID, `${OWNER}/old-api`);
    github.renamed.set(REPO_ID, REPO_NAME);
    pulls.set(5, { title: "Before the rename" });
    await seedOldAssociation(board, 0, REPO_ID, 5);

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ number: 5, repository: REPO_NAME })]);
    expect(await env.DB.prepare("SELECT full_name FROM github_repos WHERE repo_id = ?").bind(REPO_ID).first("full_name")).toBe(REPO_NAME);
  });

  it("is kept while GitHub fails for a while, and adopted once it answers", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Flaky", status: 503 });
    await seedOldAssociation(board, 0, REPO_ID, 5);

    expect(await pullRequestsOn(board)).toEqual([]);
    expect(await oldAssociations(board)).toBe(1);

    pulls.set(5, { title: "Flaky" });
    expect(await numbersOn(board)).toEqual([5]);
  });

  it("can be unlinked, and stays unlinked", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Wrong match" });
    await seedOldAssociation(board, 0, REPO_ID, 5);
    expect(await numbersOn(board)).toEqual([5]);

    expect((await unlink(board, 0, 5)).status).toBe(200);

    expect(await numbersOn(board)).toEqual([]);
  });

  it("is followed by later events like any other link", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Old link" });
    await seedOldAssociation(board, 0, REPO_ID, 5);
    expect(await numbersOn(board)).toEqual([5]);

    await deliver("pull_request", pullRequestEvent({ action: "closed", state: "closed", merged: true, title: "Old link", updatedAt: at(40) }));

    expect(await pullRequestsOn(board)).toEqual([expect.objectContaining({ state: "merged" })]);
  });
});

describe("an unlink when its card moves to another board", () => {
  it("still holds there: the destination's key naming the pull request does not link it again", async () => {
    const source = await newBoard();
    // Same owner; the destination already holds its task 1, so the moved card becomes task 2.
    const destination = await newBoard(1, source.cookie);
    await connect();
    await deliver("pull_request", pullRequestEvent({ title: `${source.key}-1 login` }));
    expect((await unlink(source, 0, 5)).status).toBe(200);

    const moved = await SELF.fetch(`${ORIGIN}/boards/${source.id}/cards/${source.cardIds[0]}/transfer`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: source.cookie },
      body: JSON.stringify({ transferId: crypto.randomUUID(), destinationBoardId: destination.id, destinationColumnId: "col" }),
    });
    expect(moved.status).toBe(200);
    await deliver("pull_request", pullRequestEvent({ title: `${destination.key}-2 login again`, updatedAt: at(10) }));

    const response = await SELF.fetch(`${ORIGIN}/boards/${destination.id}/cards/${source.cardIds[0]}/development`, { headers: { cookie: source.cookie } });
    expect(response.status).toBe(200);
    expect((await response.json<{ pullRequests: unknown[] }>()).pullRequests).toEqual([]);
  });
});

describe("the routing pointer", () => {
  const pointed = async (board: TestBoard, number: number) =>
    (await env.DB.prepare("SELECT 1 FROM github_pr_routes WHERE repo_id = ? AND pr_number = ? AND board_id = ?").bind(REPO_ID, number, board.id).first()) !== null;

  /**
   * Gives the board's DO a D1 whose writes to the pull request routing table first wait on `gate`
   * (which may throw), until the returned restore runs. Everything else reaches the real D1.
   */
  async function gateRouteWrites(board: TestBoard, gate: (sql: string) => Promise<void>): Promise<() => Promise<void>> {
    type WithEnv = { env: typeof env };
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board.id));
    const real = await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as WithEnv;
      const original = target.env;
      // A gated statement keeps its real bound one, so the pointer batches the board sends are gated too.
      type Gated = { gatedSql: string; bound: D1PreparedStatement; run: () => Promise<unknown> };
      const db = new Proxy(original.DB, {
        get(inner, property) {
          if (property === "prepare") {
            return (sql: string) => {
              const statement = inner.prepare(sql);
              if (!/^(INSERT OR IGNORE INTO|DELETE FROM) github_pr_routes/.test(sql)) return statement;
              return {
                bind: (...values: unknown[]): Gated => {
                  const bound = statement.bind(...values);
                  return { gatedSql: sql, bound, run: async () => (await gate(sql), bound.run()) };
                },
              };
            };
          }
          if (property === "batch") {
            return async (statements: Array<D1PreparedStatement | Gated>) => {
              for (const statement of statements) if ("gatedSql" in statement) await gate(statement.gatedSql);
              return inner.batch(statements.map((statement) => ("gatedSql" in statement ? statement.bound : statement)));
            };
          }
          const value = Reflect.get(inner, property);
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
      target.env = { ...original, DB: db };
      return original;
    });
    return () => runInDurableObject(stub, (instance) => {
      (instance as unknown as WithEnv).env = real;
    });
  }
  const unavailable = async () => {
    throw new Error("D1_ERROR: simulated failure");
  };

  it("is written before a link commits, so a link whose pointer cannot be written links nothing", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "Fork work" });

    const restore = await gateRouteWrites(board, unavailable);
    const response = await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID });
    await restore();

    expect(response.status).toBe(502);
    expect(await pullRequestsOn(board)).toEqual([]);
  });

  it("left stale by an unlink that could not drop it does not fail the unlink, and the next event drops it", async () => {
    const board = await newBoard();
    await connect();
    pulls.set(5, { title: "No key here" });
    expect((await link(board, 0, { pullRequest: "5", repositoryId: REPO_ID })).status).toBe(200);

    const restore = await gateRouteWrites(board, unavailable);
    const response = await unlink(board, 0, 5);
    await restore();

    expect(response.status).toBe(200);
    expect(await numbersOn(board)).toEqual([]);
    expect(await pointed(board, 5)).toBe(true);
    expect(await (await deliver("pull_request", pullRequestEvent({ title: "No key here", updatedAt: at(10) }))).json()).toEqual({ result: "dropped" });
    expect(await pointed(board, 5)).toBe(false);
  });

  it("is put back when a link of the same pull request commits while an unlink's delete is in flight", async () => {
    const board = await newBoard(2);
    await connect();
    pulls.set(9, { title: "No key here" });
    expect((await link(board, 0, { pullRequest: "9", repositoryId: REPO_ID })).status).toBe(200);

    // Flags, not promises: a promise one side resolves would carry the other's I/O context with it.
    let held = false;
    let released = false;
    const restore = await gateRouteWrites(board, async (sql) => {
      if (held || !sql.startsWith("DELETE")) return;
      held = true;
      while (!released) await scheduler.wait(5);
    });
    const unlinking = unlink(board, 0, 9);
    await expect.poll(() => held).toBe(true);
    // The other card's link writes its pointer and commits while the unlink's delete waits; the delete then lands last.
    expect((await link(board, 1, { pullRequest: "9", repositoryId: REPO_ID })).status).toBe(200);
    released = true;
    expect((await unlinking).status).toBe(200);
    await restore();

    expect(await numbersOn(board, 0)).toEqual([]);
    expect(await numbersOn(board, 1)).toEqual([9]);
    expect(await pointed(board, 9)).toBe(true);
  });
});
