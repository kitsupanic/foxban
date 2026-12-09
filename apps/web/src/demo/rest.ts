import type { InferResponseType } from "hono/client";
import type { WorkspaceSummary } from "@foxban/shared";
import { createSampleBoard, SAMPLE_PEOPLE, SAMPLE_YOU } from "@foxban/shared/sample-board";
import type { api } from "../lib/api";
import { compareComments } from "../lib/comment-pages";
import { DEMO_BOARD_ID } from "./board-messages";
import { cardHistoryPage } from "./card-history";
import type { DemoBoard } from "./storage";

/** What the Worker answers a route with, as the typed client reads it: a demo answer of another shape is a type error. */
type Ok<Endpoint> = InferResponseType<Endpoint, 200>;
type BoardRoutes = (typeof api.boards)[":id"];
type CardRoutes = BoardRoutes["cards"][":cardId"];

const DEMO_WORKSPACE_ID = "demo-workspace";

/** What a feature that needs a real instance says, in the UI and in a refused request. */
export const DEMO_UNAVAILABLE = "Not available in the demo.";

const SAMPLE = createSampleBoard(0).board;
/** The demo board's key, which its route uses. */
export const DEMO_BOARD_KEY = SAMPLE.key;

const ME: Ok<typeof api.me.$get> = {
  id: SAMPLE_YOU.id,
  email: SAMPLE_YOU.email,
  name: SAMPLE_YOU.name,
  githubLogin: null,
  avatarVersion: null,
  timezone: null,
  hasPassword: true,
  isAdmin: false,
};

const BOARD: Ok<(typeof api.boards)["by-key"][":key"]["$get"]> = {
  id: DEMO_BOARD_ID,
  name: SAMPLE.name,
  key: SAMPLE.key,
  ownerId: SAMPLE_YOU.id,
  icon: SAMPLE.icon,
  color: SAMPLE.color,
  workspaceId: DEMO_WORKSPACE_ID,
  workspaceName: "Demo",
  accessMode: "workspace",
  accessVersion: 1,
  capabilities: { canManageBoard: true, canUseRepositories: false },
  viaWorkspaceAdmin: false,
};

const MEMBERS: Ok<BoardRoutes["members"]["$get"]> = {
  // The Worker orders them by name.
  members: SAMPLE_PEOPLE.map((person) => ({
    id: person.id,
    email: person.email,
    name: person.name,
    githubLogin: null,
    avatarVersion: null,
    isAdmin: false,
    explicitRole: person.id === SAMPLE_YOU.id ? ("manager" as const) : null,
    workspaceRole: person.id === SAMPLE_YOU.id ? ("admin" as const) : ("member" as const),
  })).sort((a, b) => a.name.localeCompare(b.name)),
};

const workspace = (now: number): WorkspaceSummary => ({
  id: DEMO_WORKSPACE_ID,
  name: "Demo",
  defaultBoardAccess: "workspace",
  role: "admin",
  access: "member",
  boardCount: 1,
  createdAt: now,
  updatedAt: now,
});

const NO_DEVELOPMENT_ON_BOARD: Ok<BoardRoutes["development"]["$get"]> = { cards: [] };
const NO_DEVELOPMENT_ON_CARD: Ok<CardRoutes["development"]["$get"]> = { pullRequests: [], branches: [] };
const NO_REPOS: Ok<BoardRoutes["connected-repos"]["$get"]> = { repos: [] };

/** All of a card's comments in one page, oldest first as the Worker sends each page. */
function cardComments(board: DemoBoard, cardId: string): Ok<CardRoutes["comments"]["$get"]> {
  const comments = board.state.comments.filter((comment) => comment.cardId === cardId).sort(compareComments);
  return { comments, nextBefore: null };
}

/** `board` reads the saved board: only the routes that show it call it, since a large one takes a while to read. */
type Route = { pattern: RegExp; answer: (params: string[], board: () => DemoBoard, now: number) => unknown };

const boardRoute = (rest: string) => new RegExp(`^/boards/${DEMO_BOARD_ID}${rest}$`);

/**
 * The GET routes the board page and the card modal read. Any other GET answers 404, which the
 * client already shows as a failed read.
 */
const ROUTES: Route[] = [
  { pattern: /^\/me$/, answer: () => ME },
  { pattern: /^\/workspaces$/, answer: (_params, _board, now) => ({ workspaces: [workspace(now)] }) },
  {
    pattern: new RegExp(`^/workspaces/${DEMO_WORKSPACE_ID}$`),
    answer: (_params, _board, now) => ({ workspace: workspace(now) }),
  },
  { pattern: /^\/boards$/, answer: () => [BOARD] },
  { pattern: new RegExp(`^/boards/by-key/${DEMO_BOARD_KEY}$`, "i"), answer: () => BOARD },
  { pattern: boardRoute(""), answer: () => BOARD },
  { pattern: boardRoute("/members"), answer: () => MEMBERS },
  { pattern: boardRoute("/development"), answer: () => NO_DEVELOPMENT_ON_BOARD },
  { pattern: boardRoute("/connected-repos"), answer: () => NO_REPOS },
  { pattern: boardRoute("/cards/([^/]+)/development"), answer: () => NO_DEVELOPMENT_ON_CARD },
  { pattern: boardRoute("/cards/([^/]+)/comments"), answer: ([cardId], board) => cardComments(board(), cardId!) },
  // One page holds all the card shows, so the client never asks for an older one.
  {
    pattern: boardRoute("/cards/([^/]+)/activity"),
    answer: ([cardId], board): Ok<CardRoutes["activity"]["$get"]> => cardHistoryPage(board().history, cardId!),
  },
];

export function answerRest(request: Request, board: () => DemoBoard, now: number): Response {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    // A malformed escape: no route has that path, as the Worker would answer.
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  if (request.method === "GET") {
    for (const route of ROUTES) {
      const match = route.pattern.exec(path);
      if (match) return Response.json(route.answer(match.slice(1), board, now));
    }
    return Response.json({ error: "That isn't available in the demo." }, { status: 404 });
  }
  // Every change outside the board socket needs a real instance: refused the way the Worker refuses one,
  // with an `{ error }` the client's request helpers show as written.
  return Response.json({ error: DEMO_UNAVAILABLE }, { status: 403 });
}
