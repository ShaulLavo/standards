import { GateError } from './gate.ts'

/** Flags an adapter refuses because they would weaken or bypass what it enforces. */
export interface RejectedFlags {
  readonly flags: readonly string[]
  readonly reason: string
}

/** Throws on the first argument that matches a rejected flag, in `--flag`, `--flag=value` or `-xvalue` form. */
export function rejectArgs(args: readonly string[], rejected: readonly RejectedFlags[]): void {
  for (const arg of args) {
    const match = rejected.find((entry) => entry.flags.some((flag) => matches(arg, flag)))
    if (match) throw new GateError(`rejected argument ${arg}: ${match.reason}.`)
  }
}

function matches(arg: string, flag: string): boolean {
  if (arg === flag || arg.startsWith(`${flag}=`)) return true
  // A short flag can carry its value directly, as in `-cfile.json`.
  return isShort(flag) && !arg.startsWith('--') && arg.startsWith(flag)
}

function isShort(flag: string): boolean {
  return flag.length === 2 && flag.startsWith('-') && flag !== '--'
}
