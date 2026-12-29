import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { globSync } from 'tinyglobby'
import { GateError } from './gate.ts'
import { isRecord, readRecord } from './files.ts'

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

export interface WorkspacePackage {
  /** Relative to the workspace root; `.` is the root package. */
  readonly dir: string
  readonly name: string
  readonly manifest: Record<string, unknown>
}

/** The package in `cwd` plus every package its `workspaces` field selects. */
export function workspacePackages(cwd: string): WorkspacePackage[] {
  const rootPath = join(cwd, 'package.json')
  if (!existsSync(rootPath)) return []
  const root = readRecord(rootPath)
  const members = memberDirs(cwd, workspacePatterns(root, rootPath)).map((dir) => {
    const manifest = readRecord(join(cwd, dir, 'package.json'))
    return { dir, name: packageName(manifest, dir), manifest }
  })
  return [{ dir: '.', name: packageName(root, '.'), manifest: root }].concat(members)
}

/** A root project takes precedence. Otherwise only declared workspaces own projects. */
export function tsconfigPaths(cwd: string): string[] {
  const root = 'tsconfig.json'
  if (existsSync(join(cwd, root))) return [root]
  return workspacePackages(cwd)
    .filter((pkg) => pkg.dir !== '.')
    .map((pkg) => join(pkg.dir, root))
    .filter((file) => existsSync(join(cwd, file)))
}

export function dependencyNames(manifest: Record<string, unknown>): string[] {
  return DEPENDENCY_FIELDS.flatMap((field) => {
    const deps = manifest[field]
    return isRecord(deps) ? Object.keys(deps) : []
  })
}

export function dependsOn(manifest: Record<string, unknown>, name: string): boolean {
  return dependencyNames(manifest).includes(name)
}

function workspacePatterns(root: Record<string, unknown>, path: string): string[] {
  const field = root.workspaces
  if (field === undefined) return []
  const patterns = isRecord(field) ? field.packages : field
  if (patterns === undefined) return []
  if (!Array.isArray(patterns) || !patterns.every((item) => typeof item === 'string')) {
    throw new GateError(`${path}: "workspaces" must be a list of glob patterns.`)
  }
  return patterns
}

function memberDirs(cwd: string, patterns: readonly string[]): string[] {
  if (patterns.length === 0) return []
  const include = patterns.filter((pattern) => !pattern.startsWith('!'))
  const exclude = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) => pattern.slice(1))
  return globSync(include, {
    cwd,
    onlyDirectories: true,
    ignore: exclude.concat('**/node_modules/**'),
  })
    .map((dir) => dir.replace(/\/$/, ''))
    .filter((dir) => dir !== '' && dir !== '.' && existsSync(join(cwd, dir, 'package.json')))
    .toSorted()
}

function packageName(manifest: Record<string, unknown>, dir: string): string {
  return typeof manifest.name === 'string' ? manifest.name : dir
}
