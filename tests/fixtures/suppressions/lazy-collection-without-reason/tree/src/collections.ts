export function ensure(state: { keys?: string[] }) {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax
  return (state.keys ??= [])
}
