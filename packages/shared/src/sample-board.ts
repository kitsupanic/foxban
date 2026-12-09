import type { BoardColor, BoardIcon, Card, Comment, Snapshot } from "./protocol";

/**
 * The sample board (GLOSSARY.md): the one ready-made board every demo board
 * starts as and `pnpm seed` loads into a local instance (ADR 0021).
 *
 * Plain data in the shape of the protocol snapshot. This file has type-only
 * imports, so plain Node, the Workers runtime and the browser all load it
 * through the `@foxban/shared/sample-board` entry.
 */

/** One person on the sample board; the demo answers its members route with these. */
type SamplePerson = { id: string; name: string; email: string };

/** The last card, whose description speaks of the browser-only demo: `pnpm seed` leaves it out on a real instance. */
export const SAMPLE_DEMO_NOTE_CARD_ID = "sample-card-self-host";

/** The demo's fixed current user. */
export const SAMPLE_YOU: SamplePerson = { id: "sample-you", name: "You", email: "you@example.com" };
const MIRA: SamplePerson = { id: "sample-mira", name: "Mira Okafor", email: "mira@example.com" };
const THEO: SamplePerson = { id: "sample-theo", name: "Theo Lindqvist", email: "theo@example.com" };

/** "You" first, then the two made-up teammates. They are board members only and never act. */
export const SAMPLE_PEOPLE: readonly SamplePerson[] = [SAMPLE_YOU, MIRA, THEO];

export type SampleBoard = {
  board: { name: string; key: string; icon: BoardIcon; color: BoardColor };
  snapshot: Snapshot;
  /** Every comment on the board; the snapshot only carries their per-card counts. */
  comments: Comment[];
  /** The task number the next created card takes. */
  nextTaskNumber: number;
};

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** The nth fractional-indexing key after "a0", in order: "a0", "a1", … (n < 62). */
const position = (n: number) => `a${DIGITS[n]}`;

const MINUTE = 60_000;

type CardSpec = {
  id: string;
  title: string;
  description: string;
  assigneeId?: string;
  priority?: Card["priority"];
  taskType?: Card["taskType"];
  /** Days after `now`. */
  dueInDays?: number;
};

const COLUMNS = [
  { id: "sample-col-todo", title: "To do" },
  { id: "sample-col-doing", title: "Doing" },
  { id: "sample-col-done", title: "Done" },
] as const;

const CARDS: Record<(typeof COLUMNS)[number]["id"], CardSpec[]> = {
  "sample-col-todo": [
    {
      id: "sample-card-drag",
      title: "Drag me to Done",
      description: "Grab this card and drop it in **Done**. A card in the last column counts as complete.",
    },
    {
      id: "sample-card-checklist",
      title: "Open me: I have a checklist",
      description: "Tick items off, add your own, or turn one into a subtask from its menu.",
      assigneeId: SAMPLE_YOU.id,
    },
    {
      id: "sample-card-tabs",
      title: "Open this board in a second tab and move a card",
      description:
        "Changes show up live in every tab. On a real instance, everyone on the board sees them the same way.",
    },
    {
      id: "sample-card-labels",
      title: "Give me labels, a priority and a due date",
      description:
        "Open the card to change its labels, priority and due date. Filter the board by label from the toolbar.",
      priority: "high",
      dueInDays: 3,
    },
    {
      id: "sample-card-blocked",
      title: "I'm blocked: open me to see by what",
      description: "Links show which cards block each other. Add one from the card's **Links** section.",
      priority: "highest",
      taskType: "bug",
    },
  ],
  "sample-col-doing": [
    {
      id: "sample-card-assign",
      title: "Assign me to someone",
      description: "Pick yourself or a teammate as the assignee. Their avatar shows on the card.",
      assigneeId: MIRA.id,
      dueInDays: 1,
    },
    {
      id: "sample-card-comments",
      title: "Read the comments on me",
      description: "Comments take Markdown and replies. Add one of your own.",
      priority: "low",
    },
    {
      id: "sample-card-epic",
      title: "I'm an epic with a subtask",
      description: "A subtask is a full card linked to its parent. The parent shows how many of its subtasks are done.",
      taskType: "epic",
      dueInDays: 7,
    },
    {
      id: "sample-card-subtask",
      title: "I'm a subtask of the epic",
      description: "Move me to **Done** and watch the epic's progress change.",
      assigneeId: THEO.id,
      taskType: "subtask",
    },
  ],
  "sample-col-done": [
    {
      id: SAMPLE_DEMO_NOTE_CARD_ID,
      title: "Run your own: see the README",
      description:
        "This demo runs only in your browser, so it has no accounts, permissions, GitHub links or attachments, and nothing syncs between people. foxban is open source: the README in its repository explains how to deploy your own instance.",
      priority: "lowest",
    },
  ],
};

/**
 * Builds the sample board as of `now` (ms): timestamps fall just before it and
 * due dates a few days after, so a fresh copy never starts overdue.
 */
export function createSampleBoard(now: number): SampleBoard {
  // A due date is a local day (the app reads it that way), so it is formatted from local fields.
  const dueDate = (days: number) => {
    const day = new Date(now);
    day.setDate(day.getDate() + days);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  };
  const completedColumnId = COLUMNS[COLUMNS.length - 1].id;

  let taskNumber = 0;
  const cards: Card[] = COLUMNS.flatMap((column) =>
    CARDS[column.id].map((spec, index) => {
      taskNumber += 1;
      const createdAt = now - (60 - taskNumber) * MINUTE;
      return {
        id: spec.id,
        columnId: column.id,
        title: spec.title,
        description: spec.description,
        position: position(index),
        taskNumber,
        assigneeId: spec.assigneeId ?? null,
        priority: spec.priority ?? "medium",
        taskType: spec.taskType ?? "task",
        dueDate: spec.dueInDays === undefined ? null : dueDate(spec.dueInDays),
        subtaskDone: column.id === completedColumnId,
        createdAt,
        updatedAt: createdAt,
      };
    }),
  );

  const checklistItems = [
    { text: "Tick this item", done: false },
    { text: "Add an item of your own", done: false },
    { text: "This one is already done", done: true },
  ].map((item, index) => ({
    id: `sample-check-${index + 1}`,
    cardId: "sample-card-checklist",
    position: position(index),
    ...item,
  }));

  const at = (minutesAgo: number) => now - minutesAgo * MINUTE;
  const comment = (
    id: string,
    cardId: string,
    author: SamplePerson,
    body: string,
    minutesAgo: number,
    parentCommentId: string | null = null,
  ): Comment => ({
    id,
    cardId,
    authorId: author.id,
    parentCommentId,
    deleted: false,
    body,
    createdAt: at(minutesAgo),
    updatedAt: at(minutesAgo),
  });
  const comments: Comment[] = [
    comment("sample-comment-1", "sample-card-comments", MIRA, "Comments take **Markdown**, `code` and lists.", 30),
    comment(
      "sample-comment-2",
      "sample-card-comments",
      THEO,
      "And replies stay under the comment they answer.",
      25,
      "sample-comment-1",
    ),
    comment("sample-comment-3", "sample-card-blocked", THEO, "Waiting on the epic before I can pick this up.", 20),
  ];
  const commentCounts: Record<string, number> = {};
  for (const { cardId } of comments) commentCounts[cardId] = (commentCounts[cardId] ?? 0) + 1;

  const labels = [
    { id: "sample-label-tutorial", name: "Tutorial", color: "blue" as const },
    { id: "sample-label-design", name: "Design", color: "purple" as const },
  ];
  const cardLabels = [
    ["sample-card-drag", "sample-label-tutorial"],
    ["sample-card-labels", "sample-label-tutorial"],
    ["sample-card-labels", "sample-label-design"],
    ["sample-card-assign", "sample-label-design"],
  ].map(([cardId, labelId], index) => ({ id: `sample-card-label-${index + 1}`, cardId: cardId!, labelId: labelId! }));

  return {
    board: { name: "foxban tour", key: "DEMO", icon: "square-kanban", color: "amber" },
    snapshot: {
      type: "snapshot",
      workflowRolesExplicit: false,
      // Roles as the BoardDO's snapshot sends them while they follow the board's ends: the first column starts work, the last completes it.
      columns: COLUMNS.map((column, index) => ({
        ...column,
        position: position(index),
        completed: column.id === completedColumnId,
        starting: index === 0,
      })),
      cards,
      archivedCards: [],
      checklistItems,
      attachments: [],
      commentCounts,
      relations: [
        {
          id: "sample-relation-subtask",
          sourceCardId: "sample-card-epic",
          targetCardId: "sample-card-subtask",
          kind: "subtask",
        },
        {
          id: "sample-relation-blocks",
          sourceCardId: "sample-card-epic",
          targetCardId: "sample-card-blocked",
          kind: "blocks",
        },
      ],
      labels,
      cardLabels,
    },
    comments,
    nextTaskNumber: taskNumber + 1,
  };
}
