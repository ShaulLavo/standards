import { posix } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { LOCK, MANIFEST, type Policy } from '../config/release.ts'
import { STANDARDS_FILE } from '../config/standards.ts'
import { isRecord } from '../files.ts'
import { checkModes, type Tree } from './git.ts'
import { json, object, stable, type Manifests } from './inputs.ts'
import { RANGES, type Plan } from './plan.ts'

export class Finding extends Error {}

function same(actual: unknown, expected: unknown, path: string) {
  if (!equal(actual, expected)) throw new Finding(`Unexpected contents of ${path}.`)
}

export function versionChanged(policy: Policy, inputs: Manifests, head: Tree) {
  let changed = false
  for (const { path, name } of policy.packages) {
    const before = inputs.get(path)
    const after = json(head.read(path), path)
    if (!before || before.name !== name || after.name !== name)
      throw new Finding(`Expected ${name} at ${path}.`)
    if (stable(before.version, path) !== stable(after.version, path)) changed = true
  }
  return changed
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
    if (!isRecord(ranges) || !isRecord(before) || !isRecord(after)) continue
    const updates = Object.entries(before).filter(([name, old]) => old !== after[name])
    for (const [name, old] of updates) {
      same(ranges[name], old, `${LOCK} ${name}`)
      ranges[name] = after[name]
    }
  }
}

function verifyLock(base: Tree, head: Tree, plan: Plan) {
  const lock = json(base.read(LOCK), LOCK)
  const workspaces = object(lock.workspaces, LOCK)
  object(lock.packages, LOCK)
  for (const [path, next] of plan.expected) {
    const prev = plan.inputs.get(path)
    if (!prev || equal(prev, next)) continue
    const key = path === MANIFEST ? '' : posix.dirname(path)
    const row = object(workspaces[key], `${LOCK} workspace ${key}`)
    same(row.name, prev.name, LOCK)
    if (prev.version !== next.version && (key !== '' || row.version !== undefined)) {
      same(row.version, prev.version, LOCK)
      row.version = next.version
    }
    lockRanges(row, prev, next)
  }
  same(json(head.read(LOCK), LOCK), lock, LOCK)
}

function verifyManifest(head: Tree, path: string, plan: Plan, changed: Set<string>) {
  const next = plan.expected.get(path)
  if (equal(plan.inputs.get(path), next)) return
  same(json(head.read(path), path), next, path)
  changed.delete(path)
}

function verifyChangesets(head: Tree, plan: Plan, changed: Set<string>) {
  for (const path of plan.changes?.consumed ?? []) {
    if (head.files.has(path)) throw new Finding(`Expected deletion of ${path}.`)
    changed.delete(path)
  }
  for (const path of changed) {
    if (path.startsWith('.changeset/') || path === STANDARDS_FILE || plan.inputs.has(path))
      throw new Finding(`Unexpected change at ${path}.`)
  }
}

/** Remaining paths require full CI. They cannot relax the plan or its identity checks. */
export function verify(base: Tree, head: Tree, paths: Set<string>, plan: Plan) {
  const changed = new Set(paths)
  for (const path of changed) checkModes(base, head, path)
  for (const path of plan.inputs.keys()) verifyManifest(head, path, plan, changed)
  if (plan.policy.lockfile) {
    verifyLock(base, head, plan)
    changed.delete(LOCK)
  }
  for (const [path, expected] of plan.synced) {
    same(head.read(path), expected, path)
    changed.delete(path)
  }
  for (const path of plan.logs) {
    if (!changed.has(path)) continue
    if (!head.read(path).trim() || head.read(path).includes('\0'))
      throw new Finding(`Invalid Markdown at ${path}.`)
    changed.delete(path)
  }
  verifyChangesets(head, plan, changed)
  return Array.from(changed, (path) => `Unexpected change at ${path}.`)
}
