export function patch(state: { labels?: string[] }) {
  Reflect.set(state, 'label', true)
  state.labels ??= []
}
