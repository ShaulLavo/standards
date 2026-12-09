export class Cache {
  seen?: Set<string>
  #entries?: Map<string, string>

  get(key: string) {
    this.seen ??= new Set()
    this.#entries ??= new Map()
    return this.#entries.get(key)
  }
}

export function ensure(state: { cache?: WeakMap<object, string>; seen?: WeakSet<object>; keys?: string[] }) {
  // The owner is a plain object, not a class instance.
  state.cache ??= new WeakMap()
  state['seen'] ??= new WeakSet()
  state.keys ??= []
}
