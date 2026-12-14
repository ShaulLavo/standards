import { posix } from 'node:path'
import picomatch from 'picomatch'
import { parseSemver } from '../compatibility.ts'
import { LOCK, MANIFEST } from '../config/release.ts'
import { parseStandards, STANDARDS_FILE, textProblem } from '../config/standards.ts'
import { isRecord, parseJsonc } from '../files.ts'
import { GateError } from '../gate.ts'
import type { Tree } from './git.ts'

export function object(value: unknown, label: string) {
  if (!isRecord(value)) throw new GateError(`Expected a JSON object for ${label}.`)
  return value
}

export function json(text: string, path: string) {
  const problem = textProblem(text)
  if (problem) throw new GateError(`${path} ${problem}.`)
  if (path === LOCK || path === STANDARDS_FILE) return object(parseJsonc(text, path), path)
  try {
    return object(JSON.parse(text), path)
  } catch (error) {
    throw new GateError(`Cannot parse ${path}: ${String(error)}`)
  }
}

export function policyFrom(base: Tree) {
  const config = json(base.read(STANDARDS_FILE), STANDARDS_FILE)
  const { release } = parseStandards(STANDARDS_FILE, config)
  if (!release) throw new GateError('Missing release policy in standards.json.')
  return release
}

export function stable(version: unknown, label: string) {
  if (
    typeof version !== 'string' ||
    parseSemver(version)?.version !== version ||
    version.includes('-')
  )
    throw new GateError(`Expected a canonical stable version for ${label}.`)
  return version
}

function matcher(workspaces: unknown) {
  const patterns = isRecord(workspaces) ? workspaces.packages : workspaces
  if (
    !Array.isArray(patterns) ||
    !patterns.length ||
    !patterns.every((s): s is string => typeof s === 'string' && s.length > 0)
  )
    throw new GateError('Expected workspace patterns in package.json.')
  const normalized = patterns.map((pattern) => pattern.replace(/\/+$/, ''))
  if (normalized.some((pattern) => !pattern || pattern === '!'))
    throw new GateError('Empty workspace pattern in package.json.')
  const include = normalized.filter((s) => !s.startsWith('!'))
  if (!include.length) throw new GateError('Expected a positive workspace pattern in package.json.')
  const ignore = normalized.filter((s) => s.startsWith('!')).map((s) => s.slice(1))
  return picomatch(include, { ignore })
}

export function manifests(base: Tree) {
  const root = json(base.read(MANIFEST), MANIFEST)
  const packages = new Map([[MANIFEST, root]])
  if (root.workspaces === undefined) return packages
  const matches = matcher(root.workspaces)
  const names = new Set<unknown>([root.name])
  for (const path of base.files.keys()) {
    if (!path.endsWith('/' + MANIFEST) || !matches(posix.dirname(path))) continue
    const pkg = json(base.read(path), path)
    if (typeof pkg.name !== 'string' || !pkg.name || names.has(pkg.name))
      throw new GateError(`Missing or duplicate workspace name in ${path}.`)
    names.add(pkg.name)
    packages.set(path, pkg)
  }
  if (packages.size === 1) throw new GateError('No workspace manifests matched.')
  return packages
}
export type Manifests = ReturnType<typeof manifests>
