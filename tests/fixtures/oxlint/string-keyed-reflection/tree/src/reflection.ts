export function intercept(state: { admitConnect(admit: () => void): void }) {
  Reflect.set(state, 'admitConnect', (admit: () => void) => admit())
}

export function patch(state: object, descriptor: PropertyDescriptor, descriptors: PropertyDescriptorMap) {
  Reflect.deleteProperty(state, 'label')
  Reflect.defineProperty(state, `label`, descriptor)
  Object['defineProperty'](state, 'label', descriptor)
  Object.defineProperties(state, { ...descriptors, label: descriptor })
  Object.defineProperties(state, { 'other-label': descriptor })
  Object.defineProperties(state, { ['computed-label']: descriptor })
  Object['defineProperties'](state, { [`static-label`]: descriptor })
}

export function patchOwned(state: { navigator: object; WebAssembly: object }, descriptor: PropertyDescriptor) {
  Reflect['set'](state.navigator, 'locked', false)
  Object.defineProperty(state.WebAssembly, 'buffer', descriptor)
}
