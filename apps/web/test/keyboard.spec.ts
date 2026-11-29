import { expect, test } from "@playwright/test";
import { isComposing } from "../src/lib/keyboard";

test("a key press inside an IME composition is recognised from a React or a native event", () => {
  expect(isComposing({ keyCode: 13, nativeEvent: { isComposing: true } })).toBe(true);
  expect(isComposing({ keyCode: 13, isComposing: true })).toBe(true);
  // Safari's confirming Enter arrives after composition ended, flagged only by keyCode 229.
  expect(isComposing({ keyCode: 229, nativeEvent: { isComposing: false } })).toBe(true);
  expect(isComposing({ keyCode: 13, nativeEvent: { isComposing: false } })).toBe(false);
  expect(isComposing({ keyCode: 27, isComposing: false })).toBe(false);
});
