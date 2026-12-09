export function fakeBrowser(descriptor: PropertyDescriptor, href: string) {
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href } })
  Object.defineProperties(navigator, { locks: descriptor })
  Reflect.defineProperty(globalThis.navigator, 'locks', descriptor)
  Reflect.defineProperty(window['navigator'], 'locks', descriptor)
  Reflect.defineProperty(window[`navigator`], 'locks', descriptor)
  Reflect.defineProperty(self, 'crossOriginIsolated', descriptor)
  Reflect.set(window, 'location', { href })
  Reflect.defineProperty(document, 'cookie', descriptor)
}

export function fakeRuntime(descriptor: PropertyDescriptor) {
  Reflect.defineProperty(process, 'platform', descriptor)
  Object.defineProperty(performance, 'now', descriptor)
  Object.defineProperty(crypto, 'randomUUID', descriptor)
  Object.defineProperty(Atomics, 'load', descriptor)
  Reflect.deleteProperty(WebAssembly, 'compileStreaming')
  Object.defineProperty(WebAssembly.Memory, 'testHook', descriptor)
  Object.defineProperty(globalThis.WebAssembly.Memory, 'testHook', descriptor)
  Reflect.defineProperty(SharedArrayBuffer, 'isView', descriptor)
  Object.defineProperty(Promise, 'resolve', descriptor)
  Object.defineProperty(Error, 'prepareStackTrace', descriptor)
}

export function fakePrototypes(descriptor: PropertyDescriptor) {
  Object.defineProperty(WebAssembly.Memory.prototype, 'buffer', descriptor)
  Object.defineProperty(Object.prototype, 'value', descriptor)
  Object.defineProperties(Map.prototype, { get: descriptor, set: descriptor })
  Object.defineProperty(Map[`prototype`], 'size', descriptor)
  Object.defineProperty(Map['prototype' as const], 'label', descriptor)
  Object.defineProperty(Map.prototype!, 'label', descriptor)
  Object.defineProperty((Map.prototype as object satisfies object)!, 'label', descriptor)
  Reflect.defineProperty(ReadableStream['prototype'], 'values', descriptor)
  Reflect.set(Object.prototype, 'label', 1)
  Reflect.set(Object.prototype, 'label', 1, globalThis)
  Reflect.set(Object.prototype, 'label', 1, globalThis!)
  Reflect.set(Object.prototype, 'label', 1, (<object>(globalThis satisfies object))!)
}
