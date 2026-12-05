import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { loadCase, type FixtureCase } from './case.ts'

/** Every directory under `root` that holds a `case.json` is one fixture case. */
export function discoverCases(root: string): FixtureCase[] {
  const dirs = caseDirs(root).toSorted()
  if (dirs.length === 0) throw new Error(`no fixture cases under ${root}`)
  return dirs.map((dir) => loadCase(dir, relative(root, dir)))
}

function caseDirs(dir: string): string[] {
  if (existsSync(join(dir, 'case.json'))) return [dir]
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'tree')
    .flatMap((entry) => caseDirs(join(dir, entry.name)))
}
