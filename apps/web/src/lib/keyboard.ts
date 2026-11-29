// True while the key press belongs to an IME composition (Japanese, Chinese,
// Korean input): the Enter that confirms a candidate or the Escape that drops
// one must not also submit or cancel the field. Safari reports the confirming
// Enter after composition ends, with only keyCode 229 to tell it apart.
export function isComposing(event: {
  keyCode: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing: boolean };
}): boolean {
  return (event.nativeEvent?.isComposing ?? event.isComposing ?? false) || event.keyCode === 229;
}
