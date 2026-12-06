import { expect, test } from "@playwright/test";
import { demoBoardStore, memoryStorage, sampleDemoBoard } from "../src/demo/storage";
import { NOW, saveDemoBoard } from "./demo-helpers";

// Service-free (ADR 0049): the demo board as one tab reads and saves it in the visitor's storage (ADR 0132).

test("a tab parses the saved board again only when the saved text changed: a large board takes tens of ms to read", () => {
  const storage = memoryStorage();
  saveDemoBoard(storage, sampleDemoBoard(NOW), { id: "board-1" });
  const store = demoBoardStore(storage);
  const first = store.read();
  expect(first).toEqual({ id: "board-1", revision: 0, board: sampleDemoBoard(NOW) });
  expect(store.read()).toBe(first);

  // Another tab saves.
  const next = { ...sampleDemoBoard(NOW), nextTaskNumber: 99 };
  saveDemoBoard(storage, next, { id: "board-1", revision: 1 });
  const second = store.read();
  expect(second).not.toBe(first);
  expect(second).toEqual({ id: "board-1", revision: 1, board: next });
  expect(store.read()).toBe(second);
});

test("a tab's own save is read back without parsing it again", () => {
  const storage = memoryStorage();
  const store = demoBoardStore(storage);
  const saved = { id: "board-1", revision: 3, board: sampleDemoBoard(NOW) };
  store.save(saved);
  expect(store.read()).toBe(saved);
  // Another tab's reader parses what was saved.
  expect(demoBoardStore(storage).read()).toEqual(saved);
});
