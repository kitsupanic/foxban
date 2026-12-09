import { describe, expect, it } from "vitest";
import { MAX_TASK_KEYS, extractBoardKeys, extractTaskKeys } from "../src/task-keys";

const keys = (...texts: Array<string | null | undefined>) =>
  extractTaskKeys(texts).map(({ boardKey, taskNumber }) => `${boardKey}-${taskNumber}`);

describe("extractTaskKeys", () => {
  it.each([
    ["finds a key", "fix ABC-12 now", ["ABC-12"]],
    ["does not match ABC-1 inside ABC-12", "ABC-12", ["ABC-12"]],
    ["does not read a longer number as a shorter task", "ABC-123x", []],
    ["names the longer board for XABC-1, not ABC", "XABC-1", ["XABC-1"]],
    ["rejects a leading zero", "ABC-01", []],
    ["rejects a ten-digit number", "ABC-1234567890", []],
    ["accepts a nine-digit number", "ABC-123456789", ["ABC-123456789"]],
    ["reads branch-style names, case-insensitively", "fix/kr-42_login", ["KR-42"]],
    ["reads no key in a version number", "dependabot/npm_and_yarn/opentelemetry/api-1.9.0", []],
    ["ends a key at a trailing dot", "FOX-12.", ["FOX-12"]],
    ["ends a key at a dot before a word", "fox-12.fix", ["FOX-12"]],
    ["lists each key once, in order of first appearance", "B2-1 and A1-2 and b2-1", ["B2-1", "A1-2"]],
  ])("%s", (_name, text, expected) => {
    expect(keys(text)).toEqual(expected);
  });

  it("skips null and undefined texts and reads every text given", () => {
    expect(keys(null, undefined, "AB-1", "CD-2")).toEqual(["AB-1", "CD-2"]);
  });

  it("caps the keys at MAX_TASK_KEYS", () => {
    const text = Array.from({ length: 30 }, (_, index) => `AB-${index + 1}`).join(" ");
    expect(MAX_TASK_KEYS).toBe(20);
    expect(keys(text)).toEqual(Array.from({ length: 20 }, (_, index) => `AB-${index + 1}`));
  });

  // Key-shaped noise names no board, so it must not use up the cap before a real key.
  it("with the real board keys, keeps and counts only their keys", () => {
    const noise = Array.from({ length: 25 }, (_, index) => `SHA-${index + 1}`).join(" ");
    const real = Array.from({ length: 30 }, (_, index) => `KR-${index + 1}`).join(" ");
    const found = extractTaskKeys([`UTF-8 node-20 ${noise}`, real], new Set(["KR"])).map(
      ({ boardKey, taskNumber }) => `${boardKey}-${taskNumber}`,
    );
    expect(found).toEqual(Array.from({ length: 20 }, (_, index) => `KR-${index + 1}`));
  });
});

describe("extractBoardKeys", () => {
  it("lists every distinct board key, uppercased and uncapped", () => {
    const text = Array.from({ length: 30 }, (_, index) => `B${index}-1 b${index}-2`).join(" ");
    expect(extractBoardKeys([text, "utf-8"])).toEqual([
      ...Array.from({ length: 30 }, (_, index) => `B${index}`),
      "UTF",
    ]);
  });
});
