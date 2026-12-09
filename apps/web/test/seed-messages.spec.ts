import { expect, test } from "@playwright/test";
import { ClientMessageSchema } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import { seedMessages } from "../../../scripts/seed.mjs";

// `pnpm seed` hand-writes its socket messages under plain Node, where it cannot load zod: every one must
// still be a message the board accepts.

test("every message pnpm seed sends is a valid client message", () => {
  const NOW = Date.UTC(2026, 11, 5, 12);
  const messages: unknown[] = seedMessages(createSampleBoard(NOW), {
    userId: crypto.randomUUID(),
    now: NOW,
    newId: () => crypto.randomUUID(),
  });
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    const parsed = ClientMessageSchema.safeParse(message);
    expect(parsed.success, `${JSON.stringify(message)}\n${parsed.error?.message ?? ""}`).toBe(true);
  }
});
