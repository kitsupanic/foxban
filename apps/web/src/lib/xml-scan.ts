const XML_SKIPPABLE = {
  comment: ["<!--", "-->"],
  cdata: ["<![CDATA[", "]]>"],
  pi: ["<?", "?>"],
} as const;

/**
 * Where the comment, CDATA section or processing instruction that opens at
 * `at` ends (the source's end when it is unterminated), or -1 when none of
 * `kinds` opens there. The SVG scanners use it to step over markup whose
 * contents must not be read as tags.
 */
export function skipXmlMarkup(source: string, at: number, kinds: readonly (keyof typeof XML_SKIPPABLE)[]): number {
  for (const kind of kinds) {
    const [open, close] = XML_SKIPPABLE[kind];
    if (source.startsWith(open, at)) {
      const end = source.indexOf(close, at + open.length);
      return end === -1 ? source.length : end + close.length;
    }
  }
  return -1;
}
