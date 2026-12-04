import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Activity, ActivityDetail, Comment } from "@foxban/shared";
import { api, type Member } from "./api";
import { compareComments } from "./comment-pages";
import { formatDueDate } from "./due-date";
import { PRIORITY_META } from "./priority";
import { TASK_TYPE_META } from "./task-type";

/**
 * A card's history is not in the board snapshot (ADR 0073): the card modal reads it
 * on demand, newest page first, and live `activity.recorded` frames merge into the same cache.
 */
export function cardActivityQueryKey(boardId: string, cardId: string) {
  return ["card-activity", boardId, cardId] as const;
}

/**
 * The loaded part of a card's history, in server sequence order, and the cursor for the next older page (null when all of it is loaded).
 * The first page also brings the creator and assignee ids drawn from the whole history, so they are right before older pages load.
 */
export type CardActivityPages = {
  activities: Activity[];
  nextBefore: number | null;
  creatorId?: string | null;
  assigneeIds?: string[];
};

async function fetchCardActivityPage(boardId: string, cardId: string, before: number | null, signal?: AbortSignal): Promise<CardActivityPages> {
  const response = await api.boards[":id"].cards[":cardId"].activity.$get(
    { param: { id: boardId, cardId }, query: before === null ? {} : { before: String(before) } },
    { init: { signal } },
  );
  if (!response.ok) throw new Error("Could not load the card's history.");
  return (await response.json()) as CardActivityPages;
}

export function cardActivityQueryOptions(boardId: string, cardId: string) {
  return {
    queryKey: cardActivityQueryKey(boardId, cardId),
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<CardActivityPages> => fetchCardActivityPage(boardId, cardId, null, signal),
    // Live frames and the reconnect invalidation keep it current; a focus refetch would only drop the older pages loaded.
    staleTime: Infinity,
  };
}

/** Adds the activities `known` lacks and keeps server sequence order; returns `known` itself when nothing is new. */
export function mergeActivities(known: Activity[], added: readonly Activity[]): Activity[] {
  const ids = new Set(known.map((activity) => activity.id));
  const fresh = added.filter((activity) => !ids.has(activity.id));
  return fresh.length === 0 ? known : [...known, ...fresh].sort((a, b) => a.sequence - b.sequence);
}

/** Joins the next older page to the loaded history; its cursor replaces the one that fetched it, and the first page's people stay. */
export function joinOlderPage(known: CardActivityPages, older: CardActivityPages): CardActivityPages {
  return { ...known, activities: mergeActivities(known.activities, older.activities), nextBefore: older.nextBefore };
}

/** Merges into a loaded history. `setQueryData` would mark a stale one fresh, hiding what a reconnect missed, so it is marked stale again. */
function updateLoadedActivity(queryClient: QueryClient, key: ReturnType<typeof cardActivityQueryKey>, merge: (known: CardActivityPages) => CardActivityPages): void {
  const stale = queryClient.getQueryState(key)?.isInvalidated;
  queryClient.setQueryData<CardActivityPages>(key, (known) => known && merge(known));
  if (stale) void queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
}

/** Loads the next older page of a card's history into its cache; a no-op when nothing is loaded or nothing older is left. */
export async function loadOlderCardActivity(queryClient: QueryClient, boardId: string, cardId: string): Promise<void> {
  const key = cardActivityQueryKey(boardId, cardId);
  const before = queryClient.getQueryData<CardActivityPages>(key)?.nextBefore ?? null;
  if (before === null) return;
  const older = await fetchCardActivityPage(boardId, cardId, before);
  // A refetch while this page was in flight moved the cursor: joining now would leave a hole, so the page is dropped.
  updateLoadedActivity(queryClient, key, (known) => (known.nextBefore === before ? joinOlderPage(known, older) : known));
}

/** The "Show older activity" control's state for one card. */
export function useOlderCardActivity(boardId: string, cardId: string) {
  const queryClient = useQueryClient();
  const hasMore = useQuery({ ...cardActivityQueryOptions(boardId, cardId), select: (pages: CardActivityPages) => pages.nextBefore !== null }).data ?? false;
  const load = useMutation({ mutationFn: () => loadOlderCardActivity(queryClient, boardId, cardId) });
  return { hasMore, loading: load.isPending, failed: load.isError, load: () => load.mutate() };
}

export type OlderCardActivity = ReturnType<typeof useOlderCardActivity>;

/**
 * Folds a live `activity.recorded` frame into the per-card caches. Where a card has
 * nothing loaded yet, a read may be in flight and predate the frame, so it refetches.
 */
export function recordActivities(queryClient: QueryClient, boardId: string, recorded: readonly Activity[]): void {
  for (const cardId of new Set(recorded.map((activity) => activity.cardId))) {
    const key = cardActivityQueryKey(boardId, cardId);
    const added = recorded.filter((activity) => activity.cardId === cardId);
    const loaded = queryClient.getQueryData(key) !== undefined;
    if (loaded) {
      updateLoadedActivity(queryClient, key, (known) => {
        const activities = mergeActivities(known.activities, added);
        return activities === known.activities ? known : { ...known, activities };
      });
    }
    // A read in flight may predate this frame and would overwrite the merge: restart it so it lands after.
    if (!loaded || queryClient.isFetching({ queryKey: key }) > 0) void queryClient.invalidateQueries({ queryKey: key });
  }
}

/** A reconnect snapshot is the missed-event backstop: every loaded history is stale and the next read installs the truth. */
export function invalidateCardActivity(queryClient: QueryClient, boardId: string): void {
  void queryClient.invalidateQueries({ queryKey: ["card-activity", boardId] });
}

export type CommentTimelineItem = {
  kind: "comment";
  key: string;
  createdAt: number;
  comment: Comment;
  replies: Comment[];
};

export type ActivityTimelineItem =
  | CommentTimelineItem
  | { kind: "history"; key: string; createdAt: number; activity: Activity };

/** Merge comments and immutable history in stable oldest-first order. */
export function activityTimeline(
  comments: readonly Comment[],
  activities: readonly Activity[],
): ActivityTimelineItem[] {
  // Separate root comments and replies
  const roots = comments.filter((c) => c.parentCommentId === null);
  const repliesByParent = new Map<string, Comment[]>();
  for (const c of comments) {
    if (c.parentCommentId !== null) {
      const list = repliesByParent.get(c.parentCommentId);
      if (list) list.push(c);
      else repliesByParent.set(c.parentCommentId, [c]);
    }
  }

  // Sort replies oldest-first: createdAt, then id
  for (const list of repliesByParent.values()) {
    list.sort(compareComments);
  }

  const commentItems: ActivityTimelineItem[] = roots.map((root) => ({
    kind: "comment",
    key: `comment:${root.id}`,
    createdAt: root.createdAt,
    comment: root,
    replies: repliesByParent.get(root.id) ?? [],
  }));

  const timeline: ActivityTimelineItem[] = [
    ...commentItems,
    ...activities.map(
      (activity): ActivityTimelineItem => ({
        kind: "history",
        key: `activity:${activity.id}`,
        createdAt: activity.createdAt,
        activity,
      }),
    ),
  ];

  return timeline.sort((a, b) => {
    const timestampOrder = a.createdAt - b.createdAt;
    if (timestampOrder !== 0) return timestampOrder;
    if (a.kind === "history" && b.kind === "history") {
      return a.activity.sequence - b.activity.sequence;
    }
    return a.key.localeCompare(b.key);
  });
}

/**
 * The card's creator: the server's answer from the whole history when it had one, else the actor
 * on the lowest-sequence loaded `card.created` (a brand new card's arrives live).
 */
export function cardCreatorId(pages: CardActivityPages | undefined): string | null {
  if (pages?.creatorId) return pages.creatorId;
  let first: Activity | undefined;
  for (const a of pages?.activities ?? []) {
    if (a.detail.type === "card.created" && (!first || a.sequence < first.sequence)) first = a;
  }
  return first?.actorId ?? null;
}

/**
 * Everyone the card has been assigned to, in order of first appearance: the server's list from the
 * whole history, then the non-null beforeId and afterId of loaded (and live) assignee.changed
 * activities in sequence order, then the current assignee, deduplicated.
 */
export function cardAssigneeHistory(pages: CardActivityPages | undefined, currentAssigneeId: string | null): string[] {
  const assignmentActivities = (pages?.activities ?? [])
    .filter((a) => a.detail.type === "assignee.changed")
    .sort((a, b) => a.sequence - b.sequence);

  const orderedAssignees = [...(pages?.assigneeIds ?? [])];
  const seen = new Set<string>(orderedAssignees);

  for (const act of assignmentActivities) {
    if (act.detail.type === "assignee.changed") {
      if (act.detail.beforeId !== null && !seen.has(act.detail.beforeId)) {
        seen.add(act.detail.beforeId);
        orderedAssignees.push(act.detail.beforeId);
      }
      if (act.detail.afterId !== null && !seen.has(act.detail.afterId)) {
        seen.add(act.detail.afterId);
        orderedAssignees.push(act.detail.afterId);
      }
    }
  }

  if (currentAssigneeId !== null && !seen.has(currentAssigneeId)) {
    seen.add(currentAssigneeId);
    orderedAssignees.push(currentAssigneeId);
  }

  return orderedAssignees;
}

/** Format one neutral, actor-free activity sentence. */
export function activitySentence(detail: ActivityDetail, members: readonly Member[]): string {
  switch (detail.type) {
    case "card.created":
      return "created this card";
    case "card.renamed":
      return `renamed this card from “${detail.before}” to “${detail.after}”`;
    case "description.updated":
      return "updated the description";
    case "card.moved":
      return `moved this card from ${detail.fromColumn} to ${detail.toColumn}`;
    case "card.reordered":
      return `reordered this card in ${detail.column}`;
    case "assignee.changed": {
      const before =
        detail.beforeId === null
          ? "Unassigned"
          : (members.find((member) => member.id === detail.beforeId)?.name ?? "former member");
      const after =
        detail.afterId === null
          ? "Unassigned"
          : (members.find((member) => member.id === detail.afterId)?.name ?? "former member");
      if (detail.beforeId === null && detail.afterId !== null) {
        return `assigned this card to ${after}`;
      }
      if (detail.beforeId !== null && detail.afterId === null) {
        return `unassigned this card from ${before}`;
      }
      return `changed the assignee from ${before} to ${after}`;
    }
    case "priority.changed":
      return `changed priority from ${PRIORITY_META[detail.before].label} to ${PRIORITY_META[detail.after].label}`;
    case "taskType.changed":
      return `changed type from ${TASK_TYPE_META[detail.before].label} to ${TASK_TYPE_META[detail.after].label}`;
    case "dueDate.changed":
      if (detail.before === null && detail.after !== null) {
        return `set due date to ${formatDueDate(detail.after)}`;
      }
      if (detail.before !== null && detail.after === null) {
        return `removed due date ${formatDueDate(detail.before)}`;
      }
      return `changed due date from ${detail.before === null ? "no due date" : formatDueDate(detail.before)} to ${detail.after === null ? "no due date" : formatDueDate(detail.after)}`;
    case "label.added":
      return `added label ${detail.label}`;
    case "label.removed":
      return `removed label ${detail.label}`;
    case "checklist.added":
      return `added checklist item “${detail.item}”`;
    case "checklist.renamed":
      return `renamed checklist item from “${detail.before}” to “${detail.after}”`;
    case "checklist.completed":
      return `completed “${detail.item}”`;
    case "checklist.reopened":
      return `reopened “${detail.item}”`;
    case "checklist.deleted":
      return `deleted checklist item “${detail.item}”`;
    case "attachment.added":
      return `attached “${detail.fileName}”`;
    case "attachment.deleted":
      return `deleted attachment “${detail.fileName}”`;
    case "comment.edited":
      return "edited a comment";
    case "comment.deleted":
      return "deleted a comment";
    case "subtask.completed":
      return "Completed this subtask";
    case "subtask.reopened":
      return "Reopened this subtask";
    case "relation.added": {
      const other = `“${detail.otherCardTitle}”`;
      if (detail.relationKind === "relates") return `linked this card to ${other}`;
      if (detail.relationKind === "blocks") {
        return detail.side === "source"
          ? `marked this card as blocking ${other}`
          : `marked this card as blocked by ${other}`;
      }
      return detail.side === "source"
        ? `added ${other} as a subtask`
        : `made this card a subtask of ${other}`;
    }
    case "relation.removed": {
      const other = `“${detail.otherCardTitle}”`;
      if (detail.relationKind === "relates") return `removed relation to ${other}`;
      if (detail.relationKind === "blocks") {
        return detail.side === "source"
          ? `removed blocking relation to ${other}`
          : `removed blocked-by relation to ${other}`;
      }
      return detail.side === "source"
        ? `removed subtask ${other}`
        : `removed this card from parent ${other}`;
    }
  }
  detail satisfies never;
  throw new Error("unreachable activity detail");
}
