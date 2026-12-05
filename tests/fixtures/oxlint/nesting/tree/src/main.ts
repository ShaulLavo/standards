export function pick(a: number, b: boolean): string {
  if (a > 0) {
    if (a > 1) {
      if (a > 2) {
        if (b) return 'deep'
      }
    }
  }
  return a > 5 ? 'big' : a > 2 ? 'mid' : 'small'
}
