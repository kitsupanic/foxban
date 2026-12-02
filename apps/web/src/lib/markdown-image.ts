/**
 * Whether a Markdown image may load as an `<img>`: only a previewable image attached to
 * this card, whose canonical URL (`/boards/:id/attachments/:key`) keys `previewImages`.
 * Every viewer's browser fetches an image, so anything else renders as a link, like
 * another origin's image: any other path here (an auth route with a rate limit or a
 * cookie) and any other attachment (a 50 MB zip).
 */
export function isCardImageSrc(
  src: unknown,
  previewImages: ReadonlyMap<string, unknown> | undefined,
): src is string {
  return typeof src === "string" && previewImages?.has(src) === true;
}
