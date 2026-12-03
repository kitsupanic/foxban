import { expect, test } from "@playwright/test";
import { QueryClient } from "@tanstack/react-query";
import type { Activity, Comment } from "@foxban/shared";
import {
  activityTimeline,
  cardActivityQueryKey,
  cardAssigneeHistory,
  cardCreatorId,
  joinOlderPage,
  invalidateCardActivity,
  recordActivities,
  type CardActivityPages,
  type ActivityTimelineItem,
  type CommentTimelineItem,
} from "../src/lib/activity";

function comment(id: string, parentCommentId: string | null, createdAt: number): Comment {
  return {
    id,
    cardId: "card-1",
    authorId: "user-1",
    parentCommentId,
    deleted: false,
    body: `body ${id}`,
    createdAt,
    updatedAt: createdAt,
  };
}

test("groups replies under prototype-named roots without leaking between roots", () => {
  const comments = [
    comment("__proto__", null, 1),
    comment("constructor", null, 2),
    comment("ordinary", null, 3),
    comment("r-ordinary-late", "ordinary", 30),
    comment("r-proto", "__proto__", 10),
    comment("r-ctor", "constructor", 20),
    comment("r-ordinary-early", "ordinary", 25),
  ];

  let timeline: ActivityTimelineItem[] = [];
  expect(() => {
    timeline = activityTimeline(comments, []);
  }).not.toThrow();

  const roots = timeline.filter((item): item is CommentTimelineItem => item.kind === "comment");
  const repliesOf = (id: string) =>
    roots.find((item) => item.comment.id === id)?.replies.map((reply) => reply.id);

  expect(roots.map((item) => item.comment.id)).toEqual(["__proto__", "constructor", "ordinary"]);
  expect(repliesOf("__proto__")).toEqual(["r-proto"]);
  expect(repliesOf("constructor")).toEqual(["r-ctor"]);
  expect(repliesOf("ordinary")).toEqual(["r-ordinary-early", "r-ordinary-late"]);
});

const recorded = (sequence: number, cardId = "card-1"): Activity => ({
  id: `act-${cardId}-${sequence}`,
  cardId,
  actorId: "user-1",
  sequence,
  createdAt: sequence,
  detail: { type: "card.created" },
});

test("a recorded frame joins a loaded history in sequence order, once, and skips unloaded cards", () => {
  const client = new QueryClient();
  const key = cardActivityQueryKey("board-1", "card-1");
  client.setQueryData<CardActivityPages>(key, { activities: [recorded(1), recorded(3)], nextBefore: 1 });

  recordActivities(client, "board-1", [recorded(2), recorded(3), recorded(9, "card-2")]);

  const pages = client.getQueryData<CardActivityPages>(key);
  expect(pages?.activities.map((activity) => activity.sequence)).toEqual([1, 2, 3]);
  expect(pages?.nextBefore).toBe(1);
  expect(client.getQueryData(cardActivityQueryKey("board-1", "card-2"))).toBeUndefined();
  client.clear();
});

test("a live frame leaves a history marked stale by a reconnect stale", () => {
  const client = new QueryClient();
  const key = cardActivityQueryKey("board-1", "card-1");
  client.setQueryData<CardActivityPages>(key, { activities: [recorded(1)], nextBefore: null });
  invalidateCardActivity(client, "board-1");

  recordActivities(client, "board-1", [recorded(5)]);

  expect(client.getQueryData<CardActivityPages>(key)?.activities.map((activity) => activity.sequence)).toEqual([1, 5]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  client.clear();
});

test("an older page joins below the loaded history and its cursor takes over", () => {
  const known: CardActivityPages = { activities: [recorded(5), recorded(6)], nextBefore: 5 };
  const joined = joinOlderPage(known, { activities: [recorded(3), recorded(4), recorded(5)], nextBefore: null });
  expect(joined.activities.map((activity) => activity.sequence)).toEqual([3, 4, 5, 6]);
  expect(joined.nextBefore).toBeNull();
});

const assigned = (sequence: number, beforeId: string | null, afterId: string | null): Activity => ({
  ...recorded(sequence),
  id: `assign-${sequence}`,
  actorId: "user-2",
  detail: { type: "assignee.changed", beforeId, afterId },
});

test("the first page's people survive a live frame and an older page", () => {
  const client = new QueryClient();
  const key = cardActivityQueryKey("board-1", "card-1");
  client.setQueryData<CardActivityPages>(key, {
    activities: [recorded(200)],
    nextBefore: 200,
    creatorId: "creator",
    assigneeIds: ["user-b", "user-a"],
  });

  recordActivities(client, "board-1", [assigned(201, "user-a", "user-c")]);
  const live = client.getQueryData<CardActivityPages>(key)!;
  expect(live.creatorId).toBe("creator");
  expect(live.assigneeIds).toEqual(["user-b", "user-a"]);

  const joined = joinOlderPage(live, { activities: [recorded(150)], nextBefore: null });
  expect(joined.creatorId).toBe("creator");
  expect(joined.assigneeIds).toEqual(["user-b", "user-a"]);
  client.clear();
});

test("the server's creator and assignees lead, and loaded or live activity adds what they lack", () => {
  // Server lists come from the whole history; a later live change and the current assignee append in order.
  const pages: CardActivityPages = {
    activities: [assigned(201, "user-a", "user-c")],
    nextBefore: 100,
    creatorId: "creator",
    assigneeIds: ["user-b", "user-a"],
  };
  expect(cardCreatorId(pages)).toBe("creator");
  expect(cardAssigneeHistory(pages, "user-d")).toEqual(["user-b", "user-a", "user-c", "user-d"]);

  // A brand new card: the server had no creator yet, and its live card.created names one.
  const fresh: CardActivityPages = {
    activities: [{ ...recorded(5), actorId: "new-creator" }, assigned(6, null, "user-a")],
    nextBefore: null,
    creatorId: null,
    assigneeIds: [],
  };
  expect(cardCreatorId(fresh)).toBe("new-creator");
  expect(cardAssigneeHistory(fresh, "user-a")).toEqual(["user-a"]);

  expect(cardCreatorId(undefined)).toBeNull();
  expect(cardAssigneeHistory(undefined, "user-a")).toEqual(["user-a"]);
});
