export function describe(items: string[], limit: number): string {
  const shown = items.slice(0, limit).map((item) => item.trim().toLowerCase())
  const hidden = Math.max(0, items.length - shown.length)
  if (hidden === 0) return shown.join(', ')
  return `${shown.join(', ')} and ${hidden} more`
}
