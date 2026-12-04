import { expect, test } from "@playwright/test";
import { QueryClient } from "@tanstack/react-query";
import { initials } from "../src/lib/initials";
import { deleteWorkspaceRequest, requestFailureText } from "../src/lib/workspaces";

test("initials take one whole grapheme per word", () => {
  expect(initials("Ada Lovelace")).toBe("AL");
  expect(initials("Ada")).toBe("A");
  expect(initials("  ada   lovelace  ")).toBe("AL");
  expect(initials("ßen Ölz")).toBe("SÖ");
  expect(initials("ﬁona Smith")).toBe("FS");
  expect(initials("\u{1F1EF}\u{1F1F5} Taro")).toBe("\u{1F1EF}\u{1F1F5}T");
  const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
  expect(initials(`${family} Kit`)).toBe(`${family}K`);
  expect(initials("​⁠ ‍")).toBe("");
});

test("a create or delete that never reached the server names the connection, not the browser's text", () => {
  expect(requestFailureText(new TypeError("Failed to fetch"))).toBe("Could not reach foxban. Check your connection and try again.");
  expect(requestFailureText(new Error("workspace not empty"))).toBe("workspace not empty");
});

test.describe("deleting a workspace", () => {
  const realFetch = globalThis.fetch;
  test.afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (deleteAnswer: Response, list: { id: string }[]) => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === "DELETE" ? deleteAnswer : answer(200, { workspaces: list }))) as typeof fetch;
  };

  test("a retry refused because the workspace is already gone counts as done", async () => {
    stub(answer(403, { error: "forbidden" }), [{ id: "other" }]);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).resolves.toBeUndefined();
  });

  test("a refusal for a workspace still listed stays an error", async () => {
    stub(answer(403, { error: "forbidden" }), [{ id: "w1" }]);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).rejects.toThrow("forbidden");
  });

  test("a workspace that still has boards stays an error without reading the list", async () => {
    stub(answer(409, { error: "workspace not empty" }), []);
    await expect(deleteWorkspaceRequest(new QueryClient(), "w1")).rejects.toThrow("workspace not empty");
  });
});
