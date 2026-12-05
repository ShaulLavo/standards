export function score(values: number[]): number {
  let total = 0
  for (const value of values) {
    if (value > 10) total += value * 2
    else total += value
  }
  const scaled = total * 3 + 7
  return scaled - values.length
}
