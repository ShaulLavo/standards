import { Shape } from './shape'
import { unit } from './shape'
import type { Kind } from './shape'

async function save(): Promise<void> {}

export function floating(): void {
  save()
  // Fire-and-forget with an explicit reason stays allowed.
  void save()
}

export function misused(values: readonly number[]): number[] {
  return values.filter(async (value) => value > unit)
}

export function exhaustive(kind: Kind): number {
  switch (kind) {
    case 'circle':
      return 1
    case 'square':
      return 2
  }
  return 0
}

export function fallback(label: string | undefined): string {
  return label || 'none'
}

export function describe(shape: Shape, owner: object): string {
  return `${shape.kind}: ${String(owner)}`
}

export type Lazy = typeof import('./shape')

export function loose(value: any): number {
  return Number(value)
}

export function ordered(sizes: readonly number[], owned: number[]): number[] {
  owned.sort((a, b) => a - b)
  owned.reverse()
  const sorted = sizes.slice().sort((a, b) => a - b)
  return sorted.concat([...owned].reverse())
}

export function each(sizes: readonly number[], seen: Set<number>): void {
  sizes.forEach((size) => seen.add(size))
}

export function lonely(a: boolean, b: boolean): number {
  let total = 0
  if (a) {
    total = 1
  } else {
    if (b) total = 2
  }
  return total
}

export function spread(sizes: readonly number[]): number[] {
  return sizes.reduce<number[]>((all, size) => [...all, size], [])
}
