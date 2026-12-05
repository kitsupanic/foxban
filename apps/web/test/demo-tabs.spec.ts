import { expect, test } from "@playwright/test";
import { openTabChannel } from "../src/demo/tabs";

// Service-free (ADR 0049): the demo's line between the visitor's tabs (ADR 0132) where the browser has none to give:
// opening it throws, and the demo server runs in memory, alone (demo-server.spec.ts).

const g = globalThis as Record<string, unknown>;
const platformChannel = g.BroadcastChannel;

test.afterEach(() => {
  g.BroadcastChannel = platformChannel;
});

test("a browser without BroadcastChannel gives no line between tabs", () => {
  g.BroadcastChannel = undefined;
  expect(() => openTabChannel()).toThrow();
});

test("a browser that refuses to open a BroadcastChannel (storage blocked) gives no line between tabs", () => {
  g.BroadcastChannel = class {
    constructor() {
      throw new DOMException("The operation is insecure.", "SecurityError");
    }
  };
  expect(() => openTabChannel()).toThrow();
});
