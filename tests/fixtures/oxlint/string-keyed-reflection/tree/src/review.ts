export function patch(state: { labels?: string[] }, d: PropertyDescriptor, __proto__: PropertyDescriptor) {
  globalThis.Reflect.set(state, 'label', true)
  Object[`defineProperty`](state, 'label', d)
  globalThis[`Object`].defineProperty(state, 'label', d)
  Object.defineProperties(state, { label: d } satisfies PropertyDescriptorMap)
  Reflect.set(state, 'label' as const, true)
  Reflect.deleteProperty(state, <string>'label')
  Reflect.defineProperty(state, 'label'!, d)
  Object.defineProperty(state, ('label' as string) satisfies string, d)
  Object.defineProperties(state, ((<PropertyDescriptorMap>{ label: d }) as PropertyDescriptorMap)!)
  Reflect.set(Object.prototype, 'label', 1, state)
  Object.defineProperties(state, { ['__proto__']: d })
  Object.defineProperties(state, { __proto__ })
  state.labels ??= []
}
