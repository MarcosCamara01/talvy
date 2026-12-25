/** Cuts a text to `maxChars`. Half an emoji is not valid Unicode, and a model API can refuse the whole request for it. */
export function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  const head = value.slice(0, maxChars <= 1 ? maxChars : maxChars - 1).replace(/[\uD800-\uDBFF]$/, "");
  return maxChars <= 1 ? head : `${head}…`;
}
