import { posix } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { LOCK, MANIFEST } from '../config/release.ts'
import { isRecord } from '../files.ts'
import { GateError, isCount } from '../gate.ts'
import type { Tree } from './git.ts'
import { json, object, type Manifests } from './inputs.ts'

export const PEERS = 'peerDependencies'
export const RANGES = ['dependencies', 'devDependencies', 'optionalDependencies', PEERS]

function check(actual: unknown, expected: unknown, path: string) {
  if (actual !== expected) throw new GateError(`Base ${LOCK} disagrees with ${path}.`)
}

function lockRanges(
  row: Record<string, unknown>,
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
) {
  for (const field of RANGES) {
    const ranges = row[field]
    const before = prev[field]
    const after = next[field]
    if (!isRecord(before) || !isRecord(after)) continue
    const updates = Object.entries(before).filter(([name, old]) => old !== after[name])
    if (!updates.length) continue
    const locked = object(ranges, `${LOCK} ${field}`)
    for (const [name, old] of updates) {
      check(locked[name], old, name)
      locked[name] = after[name]
    }
  }
}

export function expectedLock(base: Tree, inputs: Manifests, expected: Manifests) {
  const lock = json(base.read(LOCK), LOCK)
  if (!isCount(lock.lockfileVersion) || !lock.lockfileVersion)
    throw new GateError('Missing Bun lockfile version.')
  const workspaces = object(lock.workspaces, LOCK)
  object(lock.packages, LOCK)
  for (const [path, next] of expected) {
    const prev = inputs.get(path)
    if (!prev || equal(prev, next)) continue
    const key = path === MANIFEST ? '' : posix.dirname(path)
    const row = object(workspaces[key], `${LOCK} workspace ${key}`)
    check(row.name, prev.name, path)
    if (prev.version !== next.version && (key !== '' || row.version !== undefined)) {
      check(row.version, prev.version, path)
      row.version = next.version
    }
    lockRanges(row, prev, next)
  }
  return lock
}
