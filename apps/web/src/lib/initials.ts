const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const firstGrapheme = (text: string): string => graphemes.segment(text)[Symbol.iterator]().next().value?.segment ?? "";

/**
 * Up to two initials from the member's name, e.g. "Ada Lovelace" → "AL". Each is one whole grapheme (a flag or
 * a family emoji stays whole), and uppercasing that grows it ("ß" → "SS", "ﬁ" → "FI") keeps its first one.
 * Invisible characters (zero-width spaces, joiners, controls) start no word.
 */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((word) => word.replace(/^[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]+/u, ""))
    .filter((word) => word !== "")
    .slice(0, 2)
    .map((word) => firstGrapheme(firstGrapheme(word).toUpperCase()))
    .join("");
}
