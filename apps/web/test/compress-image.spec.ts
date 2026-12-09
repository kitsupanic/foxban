import { expect, test } from "@playwright/test";
import { ATTACHMENT_POLICY } from "@foxban/shared";
import { compressImage, isAnimated } from "../src/lib/compress-image";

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
  expect(isAnimated("image/png", png(chunk("IHDR", 13), chunk("iCCP", 300), chunk("acTL", 8), chunk("IDAT", 2)))).toBe(
    true,
  );
  expect(isAnimated("image/png", png(chunk("IHDR", 13), chunk("IDAT", 20), chunk("acTL", 8)))).toBe(false);
  expect(isAnimated("image/png", png(chunk("IHDR", 13)))).toBe(false);
  expect(isAnimated("image/png", new Uint8Array(4))).toBe(false);
  expect(isAnimated("image/webp", webp("VP8X", 0x02))).toBe(true);
  expect(isAnimated("image/webp", webp("VP8X", 0x10))).toBe(false);
  expect(isAnimated("image/webp", webp("VP8 ", 0x02))).toBe(false);
  expect(isAnimated("image/jpeg", webp("VP8X", 0x02))).toBe(false);
});

// compressImage reads only the file's head: an animation is still found in a cut-off prefix.
test("an animated PNG is recognised from a prefix cut inside its image data", () => {
  const whole = png(chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT", 100_000));
  expect(isAnimated("image/png", whole.subarray(0, 64 * 1024))).toBe(true);
  expect(isAnimated("image/webp", webp("VP8X", 0x02).subarray(0, 32))).toBe(true);
});

test("an image far past the upload cap is handed back without being read or decoded", async () => {
  const file = new File([new Uint8Array(4 * ATTACHMENT_POLICY.imageMaxBytes + 1)], "huge.png", { type: "image/png" });
  let touched = false;
  file.arrayBuffer = () => {
    touched = true;
    return Promise.reject(new Error("read"));
  };
  file.slice = () => {
    touched = true;
    throw new Error("read");
  };
  const previous = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = () => {
    touched = true;
    throw new Error("decode");
  };
  try {
    const result = await compressImage(file);
    expect(result.blob).toBe(file);
    expect(touched).toBe(false);
  } finally {
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = previous;
  }
});
