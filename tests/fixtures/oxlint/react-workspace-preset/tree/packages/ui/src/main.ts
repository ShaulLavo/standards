import { useState } from 'react'

export function Counter(props: { readonly on: boolean }): number {
  if (props.on) {
    const [count] = useState(0)
    return count
  }
  return 0
}
