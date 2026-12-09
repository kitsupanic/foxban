import { expect, test } from "@playwright/test";
import { isCardImageSrc } from "../src/lib/markdown-image";

// The card's previewable images, keyed by canonical URL as CardModal builds them.
const previewImages = new Map([["/boards/b1/attachments/img", { id: "img", fileName: "a.png" }]]);

test("a previewable image attached to the card loads as an image", () => {
  expect(isCardImageSrc("/boards/b1/attachments/img", previewImages)).toBe(true);
});

test("any other src stays a link: every viewer's browser would request it", () => {
  for (const src of [
    // A non-image attachment (a 50 MB zip) or one of another card or board.
    "/boards/b1/attachments/zip",
    "/boards/b2/attachments/img",
    // Another way of writing the same URL is not the card's canonical one.
    "https://app.foxban.test/boards/b1/attachments/img",
    "/boards/b1/attachments/img?v=2",
    "boards/b1/attachments/img",
    "/auth/github/login/start?1",
    "https://example.com/boards/b1/attachments/img",
    "data:image/png;base64,AAAA",
    "",
    undefined,
  ]) {
    expect(isCardImageSrc(src, previewImages), String(src)).toBe(false);
  }
});

test("with no preview map, nothing loads as an image", () => {
  expect(isCardImageSrc("/boards/b1/attachments/img", undefined)).toBe(false);
});
