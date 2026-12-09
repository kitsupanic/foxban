#!/usr/bin/env node
// Loads the sample board into a local instance (`pnpm seed`), through the real API and board socket the way the
// web client does: it signs in, creates the board over REST, then sends one socket message per change and waits
// for the board to confirm each. Nothing is written to D1 or the board's storage directly.
//
//   FOXBAN_SEED_PASSWORD=… pnpm seed
//
// It signs in as FOXBAN_SEED_EMAIL, by default the last admin address apps/api/.dev.vars lists. The first run
// signs that account up with FOXBAN_SEED_PASSWORD (an admin address needs no invite); later runs sign in with
// it. Use your own local account by setting both. FOXBAN_ORIGIN defaults to http://localhost:8787
// (`pnpm dev:api`); FOXBAN_APP_ORIGIN, the web app the printed board link opens, to http://localhost:5173.
// Node >= 22.18, no dependencies.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createSampleBoard, SAMPLE_DEMO_NOTE_CARD_ID, SAMPLE_YOU } from "../packages/shared/src/sample-board.ts";

/** Must match REALTIME_PROTOCOL_VERSION in packages/shared/src/protocol.ts; the socket answers 409 otherwise. */
export const REALTIME_PROTOCOL_VERSION = "16";
const ACK_TIMEOUT_MS = 10_000;

/**
 * The board socket messages that build `sample` on an empty board, in send order. Ids are fresh
 * (`newId`), as the web client makes them (ADR 0010).
 */
export function seedMessages(sample, { userId, now, newId }) {
  const ids = new Map();
  const idFor = (sampleId) => {
    if (!ids.has(sampleId)) ids.set(sampleId, newId());
    return ids.get(sampleId);
  };
  const messages = [];
  const send = (message) => messages.push({ mutationId: newId(), ...message });

  const { snapshot } = sample;
  const byPosition = (a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0);
  for (const column of [...snapshot.columns].sort(byPosition)) {
    send({ type: "column.create", id: idFor(column.id), title: column.title, position: column.position });
  }

  // Then each card gets the rest of its fields.
  const details = (card) => {
    // "You" is the signed-in user. The teammates have no account here, so their cards stay unassigned.
    if (card.assigneeId === SAMPLE_YOU.id) send({ type: "card.assign", id: idFor(card.id), assigneeId: userId });
    // The demo's note card describes the demo, which isn't true of a real instance.
    if (card.description && card.id !== SAMPLE_DEMO_NOTE_CARD_ID)
      send({ type: "card.update", id: idFor(card.id), description: card.description });
    if (card.dueDate) send({ type: "card.schedule", id: idFor(card.id), dueDate: card.dueDate });
  };
  // A subtask can't be created as a card: its parent creates it (`subtask.create`), and the board picks its
  // column, so it moves to its own one after. Created in task-number order, the board numbers them the same.
  const parentOf = new Map(
    snapshot.relations
      .filter((relation) => relation.kind === "subtask")
      .map((relation) => [relation.targetCardId, relation]),
  );
  for (const card of [...snapshot.cards].sort((a, b) => a.taskNumber - b.taskNumber)) {
    const relation = parentOf.get(card.id);
    if (relation) {
      send({
        type: "subtask.create",
        id: idFor(card.id),
        parentCardId: idFor(relation.sourceCardId),
        relationId: idFor(relation.id),
        title: card.title,
        position: card.position,
      });
      send({ type: "card.move", id: idFor(card.id), columnId: idFor(card.columnId), position: card.position });
    } else {
      send({
        type: "card.create",
        id: idFor(card.id),
        columnId: idFor(card.columnId),
        title: card.title,
        position: card.position,
        taskType: card.taskType,
        priority: card.priority,
      });
    }
    details(card);
  }

  for (const item of [...snapshot.checklistItems].sort(byPosition)) {
    send({
      type: "checklist.create",
      id: idFor(item.id),
      cardId: idFor(item.cardId),
      text: item.text,
      position: item.position,
    });
    if (item.done) send({ type: "checklist.update", id: idFor(item.id), done: true });
  }
  for (const label of snapshot.labels)
    send({ type: "label.create", id: idFor(label.id), name: label.name, color: label.color });
  for (const cardLabel of snapshot.cardLabels) {
    send({
      type: "label.assign",
      id: idFor(cardLabel.id),
      cardId: idFor(cardLabel.cardId),
      labelId: idFor(cardLabel.labelId),
    });
  }
  for (const relation of snapshot.relations.filter((relation) => relation.kind !== "subtask")) {
    send({
      type: "relation.create",
      id: idFor(relation.id),
      sourceCardId: idFor(relation.sourceCardId),
      targetCardId: idFor(relation.targetCardId),
      kind: relation.kind,
    });
  }
  // Comments are posted as yourself, so the teammates' ones are the signed-in user's here. The board refuses a
  // time far from its clock, so they are stamped now, a millisecond apart to keep their order.
  const comments = [...sample.comments].sort((a, b) => a.createdAt - b.createdAt);
  comments.forEach((comment, index) => {
    send({
      type: "comment.create",
      id: idFor(comment.id),
      cardId: idFor(comment.cardId),
      authorId: userId,
      parentCommentId: comment.parentCommentId === null ? null : idFor(comment.parentCommentId),
      body: comment.body,
      createdAt: now + index,
    });
  });
  return messages;
}

/**
 * Whether the board's `snapshot` has as many of everything as `sample`: one a run that failed partway
 * left behind is short of what it had still to send.
 */
export function isFullyLoaded(sample, snapshot) {
  const commentCount = Object.values(snapshot.commentCounts).reduce((sum, count) => sum + count, 0);
  return (
    snapshot.columns.length >= sample.snapshot.columns.length &&
    snapshot.cards.length + snapshot.archivedCards.length >= sample.snapshot.cards.length &&
    snapshot.checklistItems.length >= sample.snapshot.checklistItems.length &&
    snapshot.labels.length >= sample.snapshot.labels.length &&
    snapshot.cardLabels.length >= sample.snapshot.cardLabels.length &&
    snapshot.relations.length >= sample.snapshot.relations.length &&
    commentCount >= sample.comments.length
  );
}

/** The error POST /boards answers when the key is taken (apps/api/src/index.ts); its other 409s are not about the key. */
export const BOARD_KEY_TAKEN = "board key already exists";

/** Whether POST /boards refused the board because another board already uses its key. */
export function isKeyTaken({ status, data }) {
  return status === 409 && data?.error === BOARD_KEY_TAKEN;
}

/** A REST client that keeps the session cookie sign-in sets. */
class Api {
  constructor(origin) {
    this.origin = origin;
    this.cookie = "";
  }

  async request(method, path, body) {
    const response = await fetch(new URL(path, this.origin), {
      method,
      headers: {
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    if (cookies.length > 0) this.cookie = cookies.join("; ");
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  async expect(method, path, body) {
    const { status, data } = await this.request(method, path, body);
    if (status < 200 || status >= 300)
      throw new Error(`${method} ${path} answered ${status}: ${data?.error ?? "no detail"}`);
    return data;
  }
}

/** Signs in, or on a fresh database signs the admin address up (an address on ADMIN_EMAILS needs no invite). */
async function signIn(api, email, password) {
  const login = await api.request("POST", "/auth/login", { email, password });
  if (login.status === 200) return login.data;
  if (login.status !== 401) throw new Error(`sign-in answered ${login.status}: ${login.data?.error ?? "no detail"}`);
  const signup = await api.request("POST", "/auth/signup", { email, password, name: "Local admin" });
  if (signup.status === 200) return signup.data;
  throw new Error(
    `could not sign in as ${email} (${signup.data?.error ?? signup.status}). Check FOXBAN_SEED_PASSWORD (at least 8 characters), and that a new account's address is on ADMIN_EMAILS.`,
  );
}

/**
 * Sends each message in turn and waits for the board's echo of it; a refusal stops the run with the board's reason.
 * Answers the snapshot the socket opened on.
 */
async function sendAll(origin, cookie, boardId, messages) {
  const url = new URL(`/boards/${boardId}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { Cookie: cookie } });
  // The one answer awaited at a time: the snapshot first, then each message's echo.
  let pending = null;
  let snapshot = null;
  const answer = (awaited) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => done(new Error(`no answer to ${awaited?.type ?? "the connection"}`)),
        ACK_TIMEOUT_MS,
      );
      const done = (error) => {
        clearTimeout(timer);
        pending = null;
        if (error) reject(error);
        else resolve();
      };
      pending = { awaited, done };
    });
  socket.addEventListener("message", (event) => {
    if (!pending) return;
    const frame = JSON.parse(String(event.data));
    const { awaited, done } = pending;
    if (!awaited) {
      if (frame.type === "snapshot") {
        snapshot = frame;
        done();
      }
    } else if (frame.mutationId === awaited.mutationId) {
      if (frame.type === "error") done(new Error(`the board refused ${awaited.type}: ${frame.message}`));
      else if (frame.type === awaited.type) done();
    }
  });
  socket.addEventListener("close", (event) =>
    pending?.done(new Error(`the board socket closed (${event.code} ${event.reason})`)),
  );
  socket.addEventListener("error", () => pending?.done(new Error("the board socket failed")));
  try {
    await answer(null);
    for (const message of messages) {
      const echoed = answer(message);
      socket.send(JSON.stringify(message));
      await echoed;
    }
    return snapshot;
  } finally {
    socket.close();
  }
}

/**
 * The last address on ADMIN_EMAILS in apps/api/.dev.vars, the env `pnpm dev:api` runs with. The e2e suite claims
 * that list from the front (apps/web/e2e/helpers.ts), so the last one is the least likely to be taken by it.
 */
function localAdminEmail() {
  const vars = readFileSync(new URL("../apps/api/.dev.vars", import.meta.url), "utf8");
  const list = vars.match(/^ADMIN_EMAILS="?([^"\n]*)"?$/m)?.[1] ?? "";
  const email = list
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  if (!email) throw new Error("apps/api/.dev.vars lists no ADMIN_EMAILS; set FOXBAN_SEED_EMAIL");
  return email;
}

async function main() {
  const origin = process.env.FOXBAN_ORIGIN ?? "http://localhost:8787";
  const email = process.env.FOXBAN_SEED_EMAIL ?? localAdminEmail();
  const password = process.env.FOXBAN_SEED_PASSWORD;
  if (!password)
    throw new Error(
      "set FOXBAN_SEED_PASSWORD: the first run signs the local admin up with it, later runs sign in with it",
    );

  const api = new Api(origin);
  const user = await signIn(api, email, password);
  const sample = createSampleBoard(Date.now());
  const boardUrl = new URL(`/board/${sample.board.key}`, process.env.FOXBAN_APP_ORIGIN ?? "http://localhost:5173");

  // Running it twice must not fail halfway: a board with the sample's key means it is already loaded, or
  // was partly loaded by a run that failed, which only a fresh board fixes.
  const boards = await api.expect("GET", "/boards");
  const existing = boards.find((board) => board.key === sample.board.key);
  if (existing) {
    const snapshot = await sendAll(origin, api.cookie, existing.id, []);
    if (isFullyLoaded(sample, snapshot)) {
      console.log(`The sample board is already loaded: ${boardUrl}. Delete that board in the app to load it again.`);
    } else {
      console.log(
        `The sample board looks incomplete, likely from a run that failed partway: ${boardUrl}. Delete that board in the app, then run pnpm seed again.`,
      );
    }
    return;
  }
  const { workspaces } = await api.expect("GET", "/workspaces");
  const workspace =
    workspaces.find((candidate) => candidate.access === "member") ??
    (await api.expect("POST", "/workspaces", { name: "Sample" })).workspace;
  const created = await api.request("POST", "/boards", { ...sample.board, workspaceId: workspace.id });
  if (isKeyTaken(created)) {
    console.log(`Another board already uses the key ${sample.board.key}. Rename it to load the sample board.`);
    return;
  }
  if (created.status !== 200)
    throw new Error(`POST /boards answered ${created.status}: ${created.data?.error ?? "no detail"}`);

  const messages = seedMessages(sample, { userId: user.id, now: Date.now(), newId: randomUUID });
  await sendAll(origin, api.cookie, created.data.id, messages);
  console.log(`Loaded the sample board (${messages.length} changes): ${boardUrl}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`pnpm seed: ${error.message}`);
    process.exitCode = 1;
  });
}
