import { expect, test } from "@playwright/test";
import { removeAttachmentReferences } from "@foxban/shared";
import { initials } from "../src/lib/initials";

test("deleting an attachment the description does not mention parses nothing, however big the description is", () => {
  // About 78 KB: parsing it takes seconds, on the server and in every open tab.
  const table = `|a|b|\n|-|-|\n${"|1|2|\n".repeat(13_000)}`;
  const started = performance.now();
  expect(removeAttachmentReferences(table, "board-1", "att-1")).toBe(table);
  expect(performance.now() - started).toBeLessThan(200);
});

test("an attachment URL spelled with an entity or an escape is still removed", () => {
  expect(removeAttachmentReferences("a ![x](&#47;boards/board-1/attachments/att-1) b", "board-1", "att-1")).toBe(
    "a  b",
  );
  expect(removeAttachmentReferences("a ![x](\\/boards/board-1/attachments/att-1) b", "board-1", "att-1")).toBe("a  b");
});

test("initials keep an emoji whole", () => {
  expect(initials("\u{1F98A} Kit")).toBe("\u{1F98A}K");
  expect(initials("ada lovelace byron")).toBe("AL");
});
