export function ensure(state: { map?: Map<string, string> }) {
  state.map ??= new globalThis.Map()
}
