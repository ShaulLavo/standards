import ignore from 'ignore'
import { verdict } from '../gate.ts'
import { listFiles } from '../files.ts'
import { repeatedFlag } from './flags.ts'

const JAVASCRIPT = /\.(?:js|mjs|cjs)$/

/**
 * `standards source [--allow <pattern>]...`: hand-written code is TypeScript. Fails on any tracked or
 * untracked `.js`, `.mjs` or `.cjs` file outside the allowed patterns (.gitignore syntax), and on an empty scan.
 */
export function source(cwd: string, args: readonly string[]): number {
  const allowed = ignore().add(repeatedFlag(args, '--allow', 'source'))
  const files = listFiles(cwd)
  const found = files.filter((file) => JAVASCRIPT.test(file) && !allowed.ignores(file))
  const report = found.map((file) => `${file}: hand-written code must be TypeScript`).join('\n')
  return verdict('source', {
    tool: 'source',
    inputs: files.length,
    unit: 'files',
    findings: found.length,
    report,
  })
}
