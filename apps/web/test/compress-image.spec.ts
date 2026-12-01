import { expect, test } from "@playwright/test";
import { isAnimated } from "../src/lib/compress-image";

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const chunk = (type: string, length: number) => [...u32(length), ...ascii(type), ...new Array(length + 4).fill(0)];
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const png = (...chunks: number[][]) => new Uint8Array([...PNG_SIGNATURE, ...chunks.flat()]);
const webp = (fourcc: string, flags: number) =>
  new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(fourcc), 10, 0, 0, 0, flags, 0, 0, 0]);

// Decoding an animation keeps only its first frame, so these must be uploaded untouched.
test("an animated PNG or WebP is recognised, a still one is not", () => {
  expect(isAnimated("image/png", png(chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT", 20)))).toBe(true);
  expect(isAnimated("image/png", png(chunk("IHDR", 13), chunk("iCCP", 300), chunk("acTL", 8), chunk("IDAT", 2)))).toBe(true);
  expect(isAnimated("image/png", png(chunk("IHDR", 13), chunk("IDAT", 20), chunk("acTL", 8)))).toBe(false);
  expect(isAnimated("image/png", png(chunk("IHDR", 13)))).toBe(false);
  expect(isAnimated("image/png", new Uint8Array(4))).toBe(false);
  expect(isAnimated("image/webp", webp("VP8X", 0x02))).toBe(true);
  expect(isAnimated("image/webp", webp("VP8X", 0x10))).toBe(false);
  expect(isAnimated("image/webp", webp("VP8 ", 0x02))).toBe(false);
  expect(isAnimated("image/jpeg", webp("VP8X", 0x02))).toBe(false);
});
