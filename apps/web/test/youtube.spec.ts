import { expect, test } from "@playwright/test";
import { YOUTUBE_CACHE_CHAR_LIMIT, hasYouTubeVideo, isBareYouTubeLink } from "../src/lib/youtube";

test("a bare YouTube link on its own line is a video", () => {
  expect(hasYouTubeVideo("Intro\n\nhttps://youtu.be/dQw4w9WgXcQ")).toBe(true);
});

test("a link whose host is spelled with percent-encoding or a character reference is still a video, as the renderer decodes it", () => {
  expect(hasYouTubeVideo("<https://www.%79outube.com/watch?v=dQw4w9WgXcQ>")).toBe(true);
  expect(
    hasYouTubeVideo(
      "[https://www.&#121;outube.com/watch?v=dQw4w9WgXcQ](https://www.&#121;outube.com/watch?v=dQw4w9WgXcQ)",
    ),
  ).toBe(true);
  expect(hasYouTubeVideo("50%25 done, R&amp;D")).toBe(false);
});

test("a bare YouTube link nested in a quote or a loose list item is a video, as the renderer embeds it", () => {
  expect(hasYouTubeVideo("> https://youtu.be/dQw4w9WgXcQ")).toBe(true);
  expect(hasYouTubeVideo("- https://youtu.be/dQw4w9WgXcQ\n\n- another item")).toBe(true);
  expect(hasYouTubeVideo("- intro\n\n  https://youtu.be/dQw4w9WgXcQ")).toBe(true);
  expect(hasYouTubeVideo("1. one\n   > https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
});

test("a bare YouTube link directly in a tight list item is not a video: the renderer unwraps its paragraph", () => {
  expect(hasYouTubeVideo("- https://youtu.be/dQw4w9WgXcQ")).toBe(false);
  expect(hasYouTubeVideo("1. https://youtu.be/dQw4w9WgXcQ\n2. two")).toBe(false);
  expect(hasYouTubeVideo("> - https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(false);
});

test("a YouTube link inside prose, or a non-YouTube link, is not a video", () => {
  expect(hasYouTubeVideo("watch https://youtu.be/dQw4w9WgXcQ now")).toBe(false);
  expect(hasYouTubeVideo("> see https://youtu.be/dQw4w9WgXcQ")).toBe(false);
  expect(hasYouTubeVideo("> https://example.com/youtu.be/dQw4w9WgXcQ")).toBe(false);
});

test("the answer is the same on a repeated call (cached)", () => {
  const text = "> https://youtu.be/dQw4w9WgXcQ";
  expect(hasYouTubeVideo(text)).toBe(hasYouTubeVideo(text));
});

test("a bare YouTube link is one whose label is its own address, with or without the scheme", () => {
  const href = "https://youtu.be/dQw4w9WgXcQ";
  expect(isBareYouTubeLink(href, href)).toBe(true);
  expect(isBareYouTubeLink(href, " youtu.be/dQw4w9WgXcQ ")).toBe(true);
  expect(isBareYouTubeLink(href, "my video")).toBe(false);
  expect(isBareYouTubeLink("https://example.com/x", "https://example.com/x")).toBe(false);
});

test("a bare link with a non-ASCII query is a video on the card face and in the open card alike", () => {
  const raw = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=\u00e9";
  // The card face reads the raw markdown URL; the renderer gets the percent-encoded href.
  expect(hasYouTubeVideo(raw)).toBe(true);
  expect(isBareYouTubeLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=%C3%A9", raw)).toBe(true);
  // A literal escape in the label still matches its unchanged href, and a malformed one falls back to it.
  const escaped = "https://youtu.be/dQw4w9WgXcQ?x=%41";
  expect(isBareYouTubeLink(escaped, escaped)).toBe(true);
  const malformed = "https://youtu.be/dQw4w9WgXcQ?x=%E0%A4%A";
  expect(isBareYouTubeLink(malformed, malformed)).toBe(true);
  expect(isBareYouTubeLink("https://youtu.be/dQw4w9WgXc%C3%A9", "https://youtu.be/dQw4w9WgXc\u00e9")).toBe(false);
});

test("large descriptions keep answering correctly past the cache's character budget", () => {
  const padding = "y".repeat(100_000);
  for (let i = 0; i <= YOUTUBE_CACHE_CHAR_LIMIT / padding.length + 1; i++) {
    expect(hasYouTubeVideo(`${padding}${i}\n\nhttps://youtu.be/dQw4w9WgXcQ`)).toBe(true);
  }
});
