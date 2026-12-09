export function inspect(state: object, other: typeof Reflect & typeof Object, set: 'set') {
  Reflect.get(state, 'label')
  Object.hasOwn(state, 'label')
  other.set(state, 'label', true)
  other.defineProperty(state, 'label', { value: true })
  other.defineProperties(state, { label: { value: true } })
  Reflect[set](state, 'label', true)
  Reflect[set as 'set'](state, 'label', true)
}

export function patchDynamic(
  state: object,
  key: string,
  suffix: string,
  descriptor: PropertyDescriptor,
  descriptors: PropertyDescriptorMap,
) {
  const symbol = Symbol('marker')
  Reflect.set(state, 0, true)
  Object.defineProperty(state, Symbol.iterator, descriptor)
  Object.defineProperty(state, symbol, descriptor)
  Reflect.deleteProperty(state, key)
  Reflect.defineProperty(state, `label${suffix}`, descriptor)
  Object.defineProperties(state, descriptors)
  Object.defineProperties(state, descriptors satisfies PropertyDescriptorMap)
  Object.defineProperties(state, { [key as string]: descriptor })
  Object.defineProperties(state, { __proto__: null })
  Object.defineProperties(state, { '__proto__': null })
  Object.defineProperties(
    { label: false },
    { [key]: { value: false }, [`label${suffix}`]: descriptor, [Symbol.iterator]: descriptor, 0: descriptor, ...descriptors },
  )
  Object.create(null, { label: descriptor })
}

export function boundary(state: object, descriptor: PropertyDescriptor) {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax -- The external contract reads this descriptor.
  Object.defineProperty(state, 'label', descriptor)
}
