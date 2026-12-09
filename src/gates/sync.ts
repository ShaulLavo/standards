import { relative } from 'node:path'
import { writeOxfmtConfig } from '../adapters/oxfmt.ts'
import { writeOxlintConfig } from '../adapters/oxlint.ts'
import { loadStandards } from '../config/standards.ts'
import { EXIT, GateError } from '../gate.ts'

/**
 * `standards sync`: writes the root configs generated from standards.json that oxlint, oxfmt and
 * their editor plugins discover by location. Gates regenerate them on every run; this keeps editors
 * current after a clone or an edit, and gives scripts that call the tools directly a fresh config.
 */
export function sync(cwd: string, args: readonly string[]): number {
  if (args.length > 0)
    throw new GateError(`rejected argument ${args[0]}: standards sync takes no arguments.`)
  const standards = loadStandards(cwd)
  const written = [writeOxlintConfig(standards).path, writeOxfmtConfig(standards).path]
  const lines = written.map((path) => `  ${relative(standards.root, path)}`)
  process.stdout.write(`standards sync: generated from ${standards.path}\n${lines.join('\n')}\n`)
  return EXIT.pass
}
