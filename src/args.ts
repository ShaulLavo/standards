import { GateError } from './gate.ts'

/** Flags an adapter refuses because they would weaken or bypass what it enforces. */
export interface RejectedFlags {
  readonly flags: readonly string[]
  readonly reason: string
}

/**
 * How a tool reads option names.
 * `getopt`: case-sensitive `--name[=value]`, and `-abc` groups of single-letter flags.
 * `tsc`: case-insensitive names behind one or two dashes, so `-noCheck`, `--nocheck` and `--NOCHECK` are one option.
 *   tsc has no `--name=value` form; it reads `--project=x` as an unknown option, and so does this parser.
 */
export type FlagSyntax = 'getopt' | 'tsc'

/** Throws on the first argument that can invoke a rejected flag. */
export function rejectArgs(
  args: readonly string[],
  rejected: readonly RejectedFlags[],
  syntax: FlagSyntax = 'getopt',
): void {
  for (const arg of args) {
    const names = optionNames(arg, syntax)
    const match = rejected.find((entry) =>
      entry.flags.some((flag) => names.includes(canonical(flag, syntax))),
    )
    if (match) throw new GateError(`rejected argument ${arg}: ${match.reason}.`)
  }
}

/** The canonical option names an argument can invoke; empty for a value or positional argument. */
export function optionNames(arg: string, syntax: FlagSyntax): string[] {
  if (!arg.startsWith('-') || arg === '-' || arg === '--') return []
  if (syntax === 'tsc') return [canonical(arg, syntax)]
  if (arg.startsWith('--')) return [arg.split('=')[0] ?? arg]
  // A group such as `-np` sets every letter in it. A short flag's inline value (`-cfile`) is read the same
  // way, which can reject an argument that only carries a value; pass such values as separate arguments.
  return Array.from(arg.slice(1), (letter) => `-${letter}`)
}

function canonical(flag: string, syntax: FlagSyntax): string {
  if (syntax === 'getopt') return flag
  return flag.replace(/^-{1,2}/, '').toLowerCase()
}
