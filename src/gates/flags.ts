import { GateError } from '../gate.ts'

/** Collects the values of one repeatable `--name <value>` flag and rejects every other argument. */
export function repeatedFlag(args: readonly string[], name: string, gate: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg.startsWith(`${name}=`)) {
      values.push(arg.slice(name.length + 1))
      continue
    }
    const value = args[index + 1]
    if (arg !== name)
      throw new GateError(
        `rejected argument ${arg}: standards ${gate} only accepts ${name} <value>.`,
      )
    if (value === undefined || value === '') throw new GateError(`${name} needs a value.`)
    values.push(value)
    index += 1
  }
  return values
}
