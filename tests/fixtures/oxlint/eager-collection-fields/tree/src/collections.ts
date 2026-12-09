export class Cache {
  seen = new Set<string>()
  keys: string[] = []
}

export function collect() {
  let local: string[] | undefined
  local ??= []
  return local
}

export function adapt(state: { cache?: Map<string, string> }) {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax -- The caller owns this object and cannot initialize its cache.
  return (state.cache ??= new Map())
}

export function update(
  state: { keys?: string[]; date?: Date; timestamp?: Date },
  normalize: (keys: string[]) => string[],
) {
  state.keys ||= []
  state.keys &&= []
  state.date ??= new Date()
  state.timestamp ??= new globalThis.Date()
  state.keys ??= normalize([]) as string[]
}
