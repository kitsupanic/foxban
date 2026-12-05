import assert from "node:assert/strict";
import { test } from "node:test";

// The seed script runs under plain Node, so the sample board must load there without a bundler.
test("the sample board loads under plain Node", async () => {
  const { createSampleBoard, SAMPLE_YOU } = await import("../packages/shared/src/sample-board.ts");
  const board = createSampleBoard(Date.UTC(2026, 11, 5));
  assert.equal(SAMPLE_YOU.name, "You");
  assert.ok(board.snapshot.cards.length > 0);
});
