export function patch(state: object) {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax
  Reflect.set(state, 'label', true)
}
