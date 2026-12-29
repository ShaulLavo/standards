export function order(items: Set<number>, record: Record<string, number>) {
  const sorted = Array.from(items, String).toSorted()
  const reversed = Object.keys(record).toReversed()
  const numeric = Array.from(items).toSorted((a, b) => a - b);
  return [sorted, reversed, numeric]
}
