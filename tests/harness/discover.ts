import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { loadCase, type FixtureCase } from './case.ts'

/** Every directory under `root` that holds a `case.json` is one fixture case. Cases don't nest. */
export function discoverCases(root: string): FixtureCase[] {
  const dirs = caseDirs(root, undefined).toSorted()
  if (dirs.length === 0) throw new Error(`no fixture cases under ${root}`)
  return dirs.map((dir) => loadCase(dir, relative(root, dir)))
}

function caseDirs(dir: string, enclosingCase: string | undefined): string[] {
  const isCase = existsSync(join(dir, 'case.json'))
  if (isCase && enclosingCase !== undefined) {
    throw new Error(`fixture case ${dir} is nested inside case ${enclosingCase}`)
  }
  const owner = isCase ? dir : enclosingCase
  const children = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !(isCase && entry.name === 'tree'))
    .flatMap((entry) => caseDirs(join(dir, entry.name), owner))
  return isCase ? [dir].concat(children) : children
}
