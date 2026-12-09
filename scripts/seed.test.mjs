import assert from "node:assert/strict";
import { test } from "node:test";
import { createSampleBoard, SAMPLE_YOU } from "../packages/shared/src/sample-board.ts";
import { readFile } from "node:fs/promises";
import { BOARD_KEY_TAKEN, isFullyLoaded, isKeyTaken, REALTIME_PROTOCOL_VERSION, seedMessages } from "./seed.mjs";

// Noon on 5 Dec where the test runs: the sample board dates cards by the local day.
const NOW = new Date(2026, 11, 5, 12).getTime();
const ADMIN = "admin-user-id";

function plan() {
  let next = 0;
  return seedMessages(createSampleBoard(NOW), { userId: ADMIN, now: NOW, newId: () => `id-${++next}` });
}

test("seed: columns are created first, in board order, under fresh ids", () => {
  const columns = plan().filter((message) => message.type === "column.create");
  assert.deepEqual(
    columns.map(({ title, position }) => [title, position]),
    [
      ["To do", "a0"],
      ["Doing", "a1"],
      ["Done", "a2"],
    ],
  );
  assert.ok(columns.every(({ id }) => id.startsWith("id-")));
});

/** The plan's messages about the card titled `title`, after its creation. */
function cardMessages(messages, title) {
  const created = messages.find(
    (message) => message.title === title && (message.type === "card.create" || message.type === "subtask.create"),
  );
  assert.ok(created, `no creation for "${title}"`);
  return { created, later: messages.filter((message) => message.id === created.id && message !== created) };
}

test("seed: a card is created in its column with its fields, then gets its description and due date", () => {
  const messages = plan();
  const doing = messages.find((message) => message.type === "column.create" && message.title === "Doing");
  const { created, later } = cardMessages(messages, "I'm an epic with a subtask");
  assert.deepEqual(
    { columnId: created.columnId, position: created.position, taskType: created.taskType, priority: created.priority },
    { columnId: doing.id, position: "a2", taskType: "epic", priority: "medium" },
  );
  assert.ok(messages.indexOf(doing) < messages.indexOf(created));
  assert.deepEqual(
    later.map((message) => message.type),
    ["card.update", "card.schedule"],
  );
  assert.match(later[0].description, /^A subtask is a full card linked to its parent/);
  assert.equal(later[1].dueDate, "2026-12-12");
});

test("seed: cards are created in the sample's task-number order, so the board numbers them the same", () => {
  const sample = createSampleBoard(NOW);
  const titles = plan()
    .filter((message) => message.type === "card.create" || message.type === "subtask.create")
    .map((message) => message.title);
  assert.deepEqual(
    titles,
    [...sample.snapshot.cards].sort((a, b) => a.taskNumber - b.taskNumber).map((card) => card.title),
  );
});

test("seed: a card with no due date is never scheduled", () => {
  const { later } = cardMessages(plan(), "Drag me to Done");
  assert.deepEqual(
    later.map((message) => message.type),
    ["card.update"],
  );
});

test("seed: the demo's note card keeps no description, since it describes the browser-only demo", () => {
  const { later } = cardMessages(plan(), "Run your own: see the README");
  assert.deepEqual(later, []);
});

test("seed: a subtask is created by its parent, then moved to its own column", () => {
  const messages = plan();
  const epic = cardMessages(messages, "I'm an epic with a subtask").created;
  const doing = messages.find((message) => message.type === "column.create" && message.title === "Doing");
  const { created, later } = cardMessages(messages, "I'm a subtask of the epic");
  assert.equal(created.type, "subtask.create");
  assert.equal(created.parentCardId, epic.id);
  assert.ok(messages.indexOf(epic) < messages.indexOf(created));
  const move = later.find((message) => message.type === "card.move");
  assert.deepEqual({ columnId: move.columnId, position: move.position }, { columnId: doing.id, position: "a3" });
  assert.equal(
    messages.filter((message) => message.type === "relation.create" && message.kind === "subtask").length,
    0,
  );
});

test("seed: cards assigned to You go to the signed-in user; the teammates have no account, so theirs stay unassigned", () => {
  const messages = plan();
  const assigned = messages
    .filter((message) => message.type === "card.assign")
    .map((message) => [messages.find((created) => created.id === message.id).title, message.assigneeId]);
  assert.deepEqual(assigned, [["Open me: I have a checklist", ADMIN]]);
  assert.ok(messages.every((message) => message.assigneeId === undefined || message.assigneeId === ADMIN));
});

test("seed: checklist items are created in order and the done one is ticked", () => {
  const messages = plan();
  const card = cardMessages(messages, "Open me: I have a checklist").created;
  const items = messages.filter((message) => message.type === "checklist.create");
  assert.deepEqual(
    items.map(({ cardId, text, position }) => [cardId === card.id, text, position]),
    [
      [true, "Tick this item", "a0"],
      [true, "Add an item of your own", "a1"],
      [true, "This one is already done", "a2"],
    ],
  );
  const ticks = messages.filter((message) => message.type === "checklist.update");
  assert.deepEqual(
    ticks.map(({ id, done }) => [id, done]),
    [[items[2].id, true]],
  );
});

test("seed: labels are created and put on their cards; the blocking link is made", () => {
  const messages = plan();
  const title = (id) =>
    messages.find((message) => message.id === id).name ?? messages.find((message) => message.id === id).title;
  assert.deepEqual(
    messages.filter((message) => message.type === "label.create").map(({ name, color }) => [name, color]),
    [
      ["Tutorial", "blue"],
      ["Design", "purple"],
    ],
  );
  assert.deepEqual(
    messages
      .filter((message) => message.type === "label.assign")
      .map(({ cardId, labelId }) => [title(cardId), title(labelId)]),
    [
      ["Drag me to Done", "Tutorial"],
      ["Give me labels, a priority and a due date", "Tutorial"],
      ["Give me labels, a priority and a due date", "Design"],
      ["Assign me to someone", "Design"],
    ],
  );
  assert.deepEqual(
    messages
      .filter((message) => message.type === "relation.create")
      .map(({ sourceCardId, targetCardId, kind }) => [title(sourceCardId), title(targetCardId), kind]),
    [["I'm an epic with a subtask", "I'm blocked: open me to see by what", "blocks"]],
  );
});

test("seed: the teammates' comments are posted as the signed-in user, in order, replies under their parent", () => {
  const messages = plan();
  const comments = messages.filter((message) => message.type === "comment.create");
  assert.deepEqual(
    comments.map(({ body, authorId }) => [body, authorId]),
    [
      ["Comments take **Markdown**, `code` and lists.", ADMIN],
      ["And replies stay under the comment they answer.", ADMIN],
      ["Waiting on the epic before I can pick this up.", ADMIN],
    ],
  );
  assert.deepEqual(
    comments.map((comment) => comment.parentCommentId),
    [null, comments[0].id, null],
  );
  // The board refuses a comment time more than ten minutes from its clock, so they are stamped now, still in order.
  assert.ok(
    comments.every(
      (comment, index) =>
        comment.createdAt >= NOW && (index === 0 || comment.createdAt > comments[index - 1].createdAt),
    ),
  );
});

test("seed: every id a message names was created by an earlier message, and every mutation id is unique", () => {
  const messages = plan();
  const created = new Set();
  for (const message of messages) {
    for (const key of [
      "columnId",
      "cardId",
      "labelId",
      "parentCardId",
      "sourceCardId",
      "targetCardId",
      "parentCommentId",
    ]) {
      if (message[key]) assert.ok(created.has(message[key]), `${message.type} names ${key} before it exists`);
    }
    if (message.type.endsWith(".create")) created.add(message.id);
    if (message.type === "subtask.create") created.add(message.relationId);
  }
  assert.equal(new Set(messages.map((message) => message.mutationId)).size, messages.length);
  assert.ok(!JSON.stringify(messages).includes("sample-"), "a sample id leaked into the plan");
});

test("seed: a board with everything the sample has is loaded; one a failed run left short is not", () => {
  const sample = createSampleBoard(NOW);
  const { snapshot } = sample;
  assert.equal(isFullyLoaded(sample, snapshot), true);
  assert.equal(isFullyLoaded(sample, { ...snapshot, cards: snapshot.cards.slice(1) }), false);
  assert.equal(isFullyLoaded(sample, { ...snapshot, cards: [], columns: snapshot.columns }), false);
  // The comments are sent last: a run that failed among them leaves every card in place.
  assert.equal(isFullyLoaded(sample, { ...snapshot, commentCounts: {} }), false);
});

// The script can't import the protocol module under plain Node, so it keeps its own copy of the version.
test("seed: speaks the board socket's current protocol version", async () => {
  const protocol = await readFile(new URL("../packages/shared/src/protocol.ts", import.meta.url), "utf8");
  assert.equal(protocol.match(/REALTIME_PROTOCOL_VERSION = "(\d+)"/)?.[1], REALTIME_PROTOCOL_VERSION);
});

test("seed: only the key-taken 409 from POST /boards is read as a key clash", async () => {
  assert.equal(isKeyTaken({ status: 409, data: { error: BOARD_KEY_TAKEN } }), true);
  assert.equal(
    isKeyTaken({ status: 409, data: { error: "access change conflict", code: "access_change_conflict" } }),
    false,
  );
  assert.equal(isKeyTaken({ status: 403, data: { error: BOARD_KEY_TAKEN } }), false);
  const api = await readFile(new URL("../apps/api/src/index.ts", import.meta.url), "utf8");
  assert.ok(api.includes(`{ error: "${BOARD_KEY_TAKEN}" }`), "the API no longer answers this error");
});
