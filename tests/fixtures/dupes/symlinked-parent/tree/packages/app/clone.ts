export function measure(value: number): number {
  const doubled = value * 2
  const shifted = doubled + 7
  const scaled = shifted / 3
  const clamped = Math.min(scaled, 100)
  const rounded = Math.round(clamped)
  return rounded + doubled + shifted
}
