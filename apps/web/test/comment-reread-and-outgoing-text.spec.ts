import { expect, test } from "@playwright/test";
import { createElement, act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Card, Comment, ServerMessage } from "@foxban/shared";
import { applyMutation, type BoardState } from "../src/lib/apply-mutation";
import { withoutControlText } from "../src/lib/outgoing-text";

// Service-free, like socket-comment-settlement: `useBoardSocket` under react-dom in Node,
// a fake WebSocket and a stubbed `fetch` that serves a card's comments one per page, newest first.

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function fakeContainer() {
  const noop = () => {};
  const view = { document: { activeElement: null }, HTMLIFrameElement: class {} };
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, defaultView: view };
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener: noop,
    removeEventListener: noop,
  };
}

const boardId = crypto.randomUUID();
const cardId = crypto.randomUUID();
const comment = (id: string, createdAt: number): Comment => ({
  id,
  cardId,
  authorId: "u1",
  parentCommentId: null,
  deleted: false,
  body: id,
  createdAt,
  updatedAt: createdAt,
});
/** Oldest first. */
const thread = [comment("c1", 1), comment("c2", 2), comment("c3", 3)];

/** Each read is logged by its `before` ("" for the newest page). `gate` holds reads of the newest page. */
const server = { reads: [] as string[], gate: null as Promise<void> | null };

const g = globalThis as Record<string, unknown>;
const realFetch = globalThis.fetch;
test.beforeAll(() => {
  g.window = globalThis;
  g.location = { protocol: "http:", host: "localhost" };
  g.WebSocket = FakeSocket;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const windowBus = new EventTarget();
  g.addEventListener = windowBus.addEventListener.bind(windowBus);
  g.removeEventListener = windowBus.removeEventListener.bind(windowBus);
  g.dispatchEvent = windowBus.dispatchEvent.bind(windowBus);
  g.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  g.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
    if (!/\/cards\/[^/]+\/comments$/.test(url.pathname)) throw new Error(`unexpected fetch ${url}`);
    const before = url.searchParams.get("before") ?? "";
    server.reads.push(before);
    if (before === "" && server.gate) await server.gate;
    const beforeAt = before === "" ? Infinity : Number(before.split(":")[0]);
    const older = thread.filter((c) => c.createdAt < beforeAt);
    const page = older.slice(-1);
    return Response.json({ comments: page, nextBefore: older.length > 1 ? page[0].id : null });
  };
});
test.afterAll(() => {
  for (const key of [
    "window",
    "location",
    "WebSocket",
    "IS_REACT_ACT_ENVIRONMENT",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "document",
  ])
    delete g[key];
  g.fetch = realFetch;
});

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

test("an older page loaded during a reread survives it", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useBoardSocket } = await import("../src/lib/socket");
  const { boardQueryKey } = await import("../src/lib/board-cache");
  const socket: { current: ReturnType<typeof useBoardSocket> | null } = { current: null };
  function Probe() {
    socket.current = useBoardSocket(boardId);
    return null;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  });
  await wait(5);
  await act(async () => {
    FakeSocket.last!.open();
    FakeSocket.last!.receive({
      type: "snapshot",
      workflowRolesExplicit: false,
      columns: [],
      cards: [],
      archivedCards: [],
      checklistItems: [],
      attachments: [],
      commentCounts: { [cardId]: 3 },
      relations: [],
      labels: [],
      cardLabels: [],
    });
  });
  const ids = () =>
    queryClient
      .getQueryData<BoardState>(boardQueryKey(boardId))!
      .comments.map((c) => c.id)
      .sort();

  const query = socket.current!.cardCommentsQuery(cardId);
  await act(async () => {
    await queryClient.fetchQuery(query);
  });
  expect(ids()).toEqual(["c3"]);

  // A reread starts and is held on the newest page; meanwhile "Show older comments" loads c2.
  let release!: () => void;
  server.gate = new Promise((resolve) => (release = resolve));
  server.reads = [];
  let reread!: Promise<unknown>;
  await act(async () => {
    reread = queryClient.fetchQuery({ ...query, staleTime: 0 });
  });
  await wait(5);
  expect(server.reads).toEqual([""]);
  await act(async () => {
    await socket.current!.loadOlderCardComments(cardId);
  });
  expect(ids()).toEqual(["c2", "c3"]);

  server.gate = null;
  release();
  await act(async () => {
    await reread;
  });
  // The reread saw the thread move past where it started, so it read again down to c2.
  expect(ids()).toEqual(["c2", "c3"]);
  expect(server.reads).toEqual(["", "3:c3", "", "3:c3"]);
  await act(() => root.unmount());
});

function card(id: string, overrides: Partial<Card> = {}): Card {
  return {
    id,
    columnId: "col-a",
    title: id,
    description: "",
    position: "a0",
    taskNumber: 1,
    assigneeId: null,
    priority: "medium",
    taskType: "task",
    dueDate: null,
    subtaskDone: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("linking a subtask restamps the child card like the server does", () => {
  const state: BoardState = {
    workflowRolesExplicit: true,
    columns: [{ id: "col-a", title: "A", position: "a0", starting: true, completed: false }],
    cards: [card("P"), card("C", { position: "a1" })],
    archivedCards: [],
    checklistItems: [],
    attachments: [],
    comments: [],
    commentCounts: {},
    relations: [],
    labels: [],
    cardLabels: [],
  };
  const next = applyMutation(
    state,
    {
      type: "relation.create",
      mutationId: crypto.randomUUID(),
      id: "r1",
      sourceCardId: "P",
      targetCardId: "C",
      kind: "subtask",
    },
    "board-1",
  );
  const child = next.cards.find((c) => c.id === "C")!;
  expect(child.taskType).toBe("subtask");
  expect(child.updatedAt).toBeGreaterThan(1000);
  expect(next.cards.find((c) => c.id === "P")!.updatedAt).toBe(1000);
});

test("outgoing text loses control characters but keeps tab, newline and carriage return; ids are untouched", () => {
  const update = {
    type: "card.update",
    mutationId: "m",
    id: "card-1",
    title: "a\vb\fc\u0001",
    description: "x\ty\r\nz\u001f",
  } as const;
  expect(withoutControlText(update)).toEqual({ ...update, title: "abc", description: "x\ty\r\nz" });
  const comment = {
    type: "comment.create",
    mutationId: "m",
    id: "c",
    cardId: "card-1",
    authorId: "u",
    parentCommentId: null,
    body: "hi\u0007",
    createdAt: 1,
  } as const;
  expect(withoutControlText(comment).body).toBe("hi");
  const clean = { type: "label.create", mutationId: "m", id: "l", name: "Bug\tfix", color: "red" } as const;
  expect(withoutControlText(clean)).toBe(clean);
});

test("outgoing text made only of control characters is sent as it is, not emptied", () => {
  // The UI's emptiness check ran on the raw text; emptying it here would save a blank name the server then refuses
  // with a clear message instead.
  const rename = { type: "column.rename", mutationId: "m", id: "col-1", title: " \u0007 " } as const;
  expect(withoutControlText(rename)).toBe(rename);
  const mixed = {
    type: "card.update",
    mutationId: "m",
    id: "card-1",
    title: "\u0001",
    description: "ok\u0001",
  } as const;
  expect(withoutControlText(mixed)).toEqual({ ...mixed, title: "\u0001", description: "ok" });
  // A description may be empty, so one made only of control characters is still stripped.
  const description = { type: "card.update", mutationId: "m", id: "card-1", description: "\u0007" } as const;
  expect(withoutControlText(description)).toEqual({ ...description, description: "" });
});
