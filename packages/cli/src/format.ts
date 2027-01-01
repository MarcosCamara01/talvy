/** Formats a list of names as English prose (`a, b and c`, or `a, b and N more` when truncated). */
export function joinNames(names: readonly string[], limit?: number): string {
  const shown = limit !== undefined ? names.slice(0, limit) : [...names];
  const hidden = names.length - shown.length;
  if (hidden > 0) {
    return `${shown.join(", ")} and ${hidden} more`;
  }
  const last = shown.pop() ?? "";
  return shown.length === 0 ? last : `${shown.join(", ")} and ${last}`;
}
