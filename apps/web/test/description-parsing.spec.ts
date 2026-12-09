import { expect, test } from "@playwright/test";
import { removeAttachmentReferences, rewriteAttachmentUrls } from "@foxban/shared";
import { adjustAnchorOffset, computeEditRange } from "../src/components/MarkdownEditor";
import { formatDueDate, parseDueDate } from "../src/lib/due-date";

test("a bare & or an escape of another character does not make a description parse", () => {
  // About 78 KB: parsing it takes seconds, and a typed description is stripped once per deleted attachment on every key.
  const text = `See https://example.test/?a=1&b=2 and \\*not bold\\*.\n\n|a|b|\n|-|-|\n${"|1|2|\n".repeat(13_000)}`;
  const started = performance.now();
  expect(removeAttachmentReferences(text, "board-1", "att-1")).toBe(text);
  expect(rewriteAttachmentUrls(text, "board-1", "board-2", ["att-1"])).toBe(text);
  expect(performance.now() - started).toBeLessThan(200);
});

test("an attachment URL spelled with an escape of its own punctuation is still found", () => {
  expect(removeAttachmentReferences("a ![x](/boards/board\\-1/attachments/att-1) b", "board-1", "att-1")).toBe("a  b");
  expect(removeAttachmentReferences("a ![x](&sol;boards/board-1/attachments/att-1) b", "board-1", "att-1")).toBe(
    "a  b",
  );
  expect(rewriteAttachmentUrls("![x](\\/boards/board-1/attachments/att-1)", "board-1", "board-2", ["att-1"])).toBe(
    "![x](/boards/board-2/attachments/att-1)",
  );
});

test("a due date in a year below 100 keeps its year", () => {
  const date = parseDueDate("0099-05-01");
  expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]).toEqual([99, 4, 1, 0]);
  expect(formatDueDate("0099-05-01")).not.toContain("1999");
  const usual = parseDueDate("2026-09-05");
  expect([usual.getFullYear(), usual.getMonth(), usual.getDate(), usual.getHours()]).toEqual([2026, 8, 5, 0]);
});

test("an upload's anchor follows typing before it, stays for typing after it and collapses when its text is replaced", () => {
  // Insertion: "hello world" -> "hello big world".
  const insert = computeEditRange("hello world", "hello big world");
  expect(insert).toEqual({ editStart: 6, oldEditEnd: 6, delta: 4 });
  const at = (offset: number, bias?: "left" | "right") =>
    adjustAnchorOffset(offset, insert.editStart, insert.oldEditEnd, insert.delta, bias);
  expect(at(3)).toBe(3);
  expect(at(11)).toBe(15);
  // Typing exactly at a caret pushes it; the start of a selection stays.
  expect(at(6, "right")).toBe(10);
  expect(at(6, "left")).toBe(6);

  // Deletion: "abcdef" -> "abef".
  const cut = computeEditRange("abcdef", "abef");
  expect(cut).toEqual({ editStart: 2, oldEditEnd: 4, delta: -2 });
  const after = (offset: number) => adjustAnchorOffset(offset, cut.editStart, cut.oldEditEnd, cut.delta);
  expect([2, 3, 4, 5, 6].map(after)).toEqual([2, 2, 2, 3, 4]);

  // Replacement: "abcdef" -> "abXYZef".
  const swap = computeEditRange("abcdef", "abXYZef");
  expect(swap).toEqual({ editStart: 2, oldEditEnd: 4, delta: 1 });
  expect(adjustAnchorOffset(3, swap.editStart, swap.oldEditEnd, swap.delta)).toBe(2);
  expect(adjustAnchorOffset(4, swap.editStart, swap.oldEditEnd, swap.delta)).toBe(5);

  // No change, and a repeated character at the edit's edge.
  expect(computeEditRange("same", "same")).toEqual({ editStart: 4, oldEditEnd: 4, delta: 0 });
  expect(computeEditRange("aa", "aaa")).toEqual({ editStart: 2, oldEditEnd: 2, delta: 1 });
});
