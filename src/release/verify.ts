import { isDeepStrictEqual as equal } from 'node:util'
import { LOCK, type Policy } from '../config/release.ts'
import { STANDARDS_FILE } from '../config/standards.ts'
import { checkModes, type Tree } from './git.ts'
import { json, stable, type Manifests } from './inputs.ts'
import type { Plan } from './plan.ts'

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

function verifyManifest(head: Tree, path: string, plan: Plan, changed: Set<string>) {
  const next = plan.expected.get(path)
  if (equal(plan.inputs.get(path), next)) return
  same(json(head.read(path), path), next, path)
  changed.delete(path)
}

function releaseOwned(path: string, plan: Plan) {
  if (plan.inputs.has(path) || plan.synced.has(path) || plan.logs.has(path)) return true
  return path === plan.policy.lockfile || path === STANDARDS_FILE || path.startsWith('.changeset/')
}

function verifyChangesets(head: Tree, plan: Plan, changed: Set<string>) {
  for (const path of plan.changes?.consumed ?? []) {
    if (head.files.has(path)) throw new Finding(`Expected deletion of ${path}.`)
    changed.delete(path)
  }
  for (const path of changed) {
    if (releaseOwned(path, plan)) throw new Finding(`Unexpected change at ${path}.`)
  }
}

/** Remaining paths require full CI. They cannot relax the plan or its identity checks. */
export function verify(base: Tree, head: Tree, paths: Set<string>, plan: Plan) {
  const changed = new Set(paths)
  for (const path of changed) {
    if (releaseOwned(path, plan)) checkModes(base, head, path)
  }
  for (const path of plan.inputs.keys()) verifyManifest(head, path, plan, changed)
  if (plan.lock) {
    same(json(head.read(LOCK), LOCK), plan.lock, LOCK)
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
