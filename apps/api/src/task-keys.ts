type TaskKeyMention = { boardKey: string; taskNumber: number };

/**
 * A board key (2-10 letters or digits, starting with a letter), a hyphen and a task
 * number, not touching other letters or digits. So `kr-42-fix` and `fix/KR-42_login`
 * name KR-42, while `KR-420`, `KR-42x` and `XKR-42` do not (the last names board XKR).
 * A dot then a digit continues a version number (`api-1.9.0`), so it is no key; `KR-42.` and `kr-42.fix` still are.
 * A leading zero is not a task number.
 */
const TASK_KEY = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9]|\.[0-9])/g;

/** More keys than this in one pull request are ignored, so one text cannot link a card on every board. */
export const MAX_TASK_KEYS = 20;

function* mentions(texts: ReadonlyArray<string | null | undefined>): Generator<TaskKeyMention> {
  for (const text of texts) {
    for (const [, boardKey, number] of text?.matchAll(TASK_KEY) ?? [])
      yield { boardKey: boardKey!.toUpperCase(), taskNumber: Number(number) };
  }
}

/** Every distinct board key the texts name, uppercased and not capped: what to look up before `extractTaskKeys` filters by real boards. */
export function extractBoardKeys(texts: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(Array.from(mentions(texts), (mention) => mention.boardKey))];
}

/**
 * The distinct task keys the texts name, uppercased, in order of first appearance, at most `MAX_TASK_KEYS`.
 * With `boardKeys` (the keys of real boards), only keys of those boards are kept, and only they count toward the cap,
 * so key-shaped noise (UTF-8, SHA-256, node-20) cannot crowd out a real key.
 */
export function extractTaskKeys(
  texts: ReadonlyArray<string | null | undefined>,
  boardKeys?: ReadonlySet<string>,
): TaskKeyMention[] {
  const found = new Map<string, TaskKeyMention>();
  for (const mention of mentions(texts)) {
    if (boardKeys && !boardKeys.has(mention.boardKey)) continue;
    const key = `${mention.boardKey}-${mention.taskNumber}`;
    if (!found.has(key) && found.size < MAX_TASK_KEYS) found.set(key, mention);
  }
  return [...found.values()];
}
