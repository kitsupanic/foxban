import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { INSTANCE_PATHS, instancePathPattern, isInstancePath } from "../src/lib/instance-paths";

// The dev proxy matches its keys against the request URL with its query string, so a segment ends at `/`, `?` or the end.

test("the dev proxy pattern takes the instance's paths with or without a query string", () => {
  const boards = new RegExp(instancePathPattern("boards"));
  for (const url of ["/boards", "/boards?workspaceId=w1", "/boards/b1/ws?realtimeVersion=16", "/boards/"])
    expect(boards.test(url), url).toBe(true);
});

test("the dev proxy pattern leaves the app's own paths that only start like an instance path", () => {
  const mcp = new RegExp(instancePathPattern("mcp"));
  expect(mcp.test("/mcp-server")).toBe(false);
  expect(new RegExp(instancePathPattern("users")).test("/users2")).toBe(false);
});

test("the demo takes a pathname as the instance's only when its first segment is one", () => {
  expect(isInstancePath("/boards")).toBe(true);
  expect(isInstancePath("/me")).toBe(true);
  expect(isInstancePath("/board/DEMO")).toBe(false);
  expect(isInstancePath("/mcp-server")).toBe(false);
});

// `webhooks` is the Worker's but never the browser's: only GitHub posts to it.
test("every Worker path in wrangler.jsonc but GitHub's webhooks is an instance path", () => {
  const config = readFileSync(new URL("../../../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const runWorkerFirst: string[] = JSON.parse(config).assets.run_worker_first;
  const segments = new Set(runWorkerFirst.map((path) => path.split("/")[1]));
  expect([...segments].filter((segment) => segment !== "webhooks").sort()).toEqual([...INSTANCE_PATHS].sort());
});
