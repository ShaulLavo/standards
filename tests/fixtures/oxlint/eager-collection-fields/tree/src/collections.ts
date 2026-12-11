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
  state: { keys?: string[]; list: string[] | false; date?: Date; timestamp?: Date },
  normalize: (keys: string[]) => string[],
) {
  state.list ||= []
  state.list &&= []
  state.date ??= new Date()
  state.timestamp ??= new globalThis.Date()
  state.timestamp ??= new globalThis['Date']()
  state.keys ??= normalize([]) as string[]
  state.keys ??= ['first']
}

export function resolve(
  state: { date?: Date; cache?: Map<string, string> | WeakMap<object, string> },
  other: { Map: new () => Date },
  Map: 'Map' | 'WeakMap',
) {
  state.date ??= new other.Map()
  state.cache ??= new globalThis[Map]()
}

export function collectFrom(keys?: string[]) {
  keys! ??= []
  return keys
}
