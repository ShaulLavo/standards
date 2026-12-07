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

export interface ParsedValueFlag {
  readonly name: string
  readonly value: string
  readonly advance: number
}

/** Parses one `--flag value` or `--flag=value` option whose name belongs to `allowed`. */
export function readValueFlag(
  arg: string,
  next: string | undefined,
  allowed: ReadonlySet<string>,
  options: { readonly allowWhitespace?: boolean; readonly allowLeadingDash?: boolean } = {},
): ParsedValueFlag | undefined {
  const eq = arg.indexOf('=')
  const name = eq === -1 ? arg : arg.slice(0, eq)
  if (!allowed.has(name)) return undefined
  const value = eq === -1 ? next : arg.slice(eq + 1)
  if (eq === -1 && !options.allowLeadingDash && value !== undefined && value.startsWith('-')) {
    throw new GateError(`${name} needs a value (got option "${value}").`)
  }
  const empty =
    value === undefined || (options.allowWhitespace ? value === '' : value.trim() === '')
  if (empty) throw new GateError(`${name} needs a value.`)
  return { name, value, advance: eq === -1 ? 1 : 0 }
}
