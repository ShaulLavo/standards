export function ensure(state: { map?: Map<string, string>; keys?: string[] }) {
  state.map ??= new Map() as Map<string, string>
  state.keys ??= ((([] as string[]) satisfies string[])!) as string[]
  state.map ??= <Map<string, string>>new Map()
  state.keys! ??= []
}
