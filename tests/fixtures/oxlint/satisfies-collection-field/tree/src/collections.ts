export function ensure(state: { keys?: string[] }) {
  state.keys ??= [] satisfies string[]
}
