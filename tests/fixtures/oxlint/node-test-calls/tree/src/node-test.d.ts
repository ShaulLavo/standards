// The node:test signatures from @types/node that matter here.
declare module 'node:test' {
  export function test(name: string, fn: () => Promise<void>): Promise<void>
  export function describe(name: string, fn: () => void): Promise<void>
}
