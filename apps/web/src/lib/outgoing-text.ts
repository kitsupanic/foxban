import { stripControlCharacters, type ClientMessage } from "@foxban/shared";

/** Every free-text field a client message carries; ids and positions are never touched. */
const TEXT_FIELDS = ["title", "description", "body", "text", "name", "fileName"] as const;

/**
 * The message with control characters (other than tab, newline and carriage return) removed from its text. The
 * server refuses text holding them, and pasted Word or PDF text often does (`\v`, `\f`), so the client drops them
 * instead of sending a mutation the user could not fix. Returns the same object when nothing changes.
 */
export function withoutControlText<T extends ClientMessage>(message: T): T {
  let cleaned: T | null = null;
  for (const field of TEXT_FIELDS) {
    const value = (message as Record<string, unknown>)[field];
    if (typeof value !== "string") continue;
    const stripped = stripControlCharacters(value);
    if (stripped === value) continue;
    cleaned ??= { ...message };
    (cleaned as Record<string, unknown>)[field] = stripped;
  }
  return cleaned ?? message;
}
