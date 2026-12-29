export function order(items: number[], record: Record<string, number>) {
  const sorted: readonly number[] = Array.from(items).toSorted((a, b) => a - b)
  const reversed = Array.from(items).toReversed().join()
  const values = Object.values(record).toSorted(), first = values[0]
  const pairs = (Object.entries(record).toReversed())
  const commented = Array.from(items) /* keep */.toSorted()
  const captured = Array.from(items).toSorted(() => captured.length)
  return [
    sorted, reversed, first, pairs, commented, captured,
    Array.from(items).map(String).toSorted(),
    [1, 2].filter(Boolean).toReversed(),
    [...items].flatMap(String).toSorted(),
    Object.keys(record).slice(1).toReversed(),
    [1].concat([2]).toSorted(),
  ]
}

export function borrowed(items: number[], custom: { map(): number[] }) {
  const snapshot = Array.from(items)
  return [items.toSorted(), snapshot.toReversed(), custom.map().toSorted()]
}

export function shadowed(Array: ArrayConstructor, Object: ObjectConstructor, items: number[]) {
  return [Array.from(items).toSorted(), Object.keys(items).toReversed()]
}

export function methods(values: readonly number[], extras: number[]) {
  const mapped = values.map(String).toSorted()
  const subset = extras.filter(Boolean).toReversed()
  const sparse = [1].concat(extras).toReversed()
  return [mapped, subset, sparse]
}
