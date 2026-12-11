export type Kind = 'circle' | 'square' | 'triangle'

export interface Shape {
  readonly kind: Kind
  readonly size: number
}

export const unit = 1
