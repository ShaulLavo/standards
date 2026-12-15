import { posix } from 'node:path'
import { gt, inc, satisfies } from 'semver'
import { MANIFEST, VERSIONING, tagPrefix, type Policy } from '../config/release.ts'
import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { changesets, NONE, patchOnly, type Changes } from './changesets.ts'
import type { Tree } from './git.ts'
import { manifests, stable, type Manifests } from './inputs.ts'
import { expectedLock, PEERS, RANGES } from './lock.ts'

const WORKSPACE = 'workspace:'
const RANGE = /^(workspace:)?(\^|~|>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/

function releasePackages(policy: Policy, inputs: Manifests, changes?: Changes) {
  const bumps = changes?.plan.releases.filter((r) => r.type !== NONE)
  const packages = []
  for (const pkg of policy.packages) {
    const { name, path, requireGitHead, deferRelease } = pkg
    const manifest = inputs.get(path)
    if (!manifest || manifest.name !== name)
      throw new GateError(`Expected workspace ${name} at ${path}.`)
    const previousVersion = stable(manifest.version, path)
    const bump = bumps?.find((r) => r.name === name)
    if (bumps && !bump) continue
    const next = inc(previousVersion, VERSIONING.patch)
    const version = stable(bump ? bump.newVersion : next, name)
    if (bump && bump.oldVersion !== previousVersion)
      throw new GateError(`Wrong base version for ${name}.`)
    if (!gt(version, previousVersion) || (patchOnly(policy, previousVersion) && version !== next))
      throw new GateError(`Unexpected release for ${name}: ${previousVersion} to ${version}.`)
    const primaryTag = tagPrefix(policy, name) + version
    const extraTags = policy.tags.extraPrefixes.map((prefix) => prefix + version)
    packages.push({
      name,
      previousVersion,
      version,
      directory: posix.dirname(path),
      requireGitHead,
      deferRelease,
      primaryTag,
      extraTags,
    })
  }
  if (bumps && packages.length !== bumps.length)
    throw new GateError('Release plan includes undeclared packages.')
  if (!packages.length) throw new GateError('Release plan contains zero version bumps.')
  return packages
}

type Bump = ReturnType<typeof releasePackages>[number]

function updateRange(range: string, field: string, bump: Bump, changes?: Changes) {
  const match = RANGE.exec(range)
  if (!match || match[3] !== bump.previousVersion) return range
  const prefix = match[1] ?? ''
  const operator = match[2] ?? ''
  const config = changes?.config
  if (config?.bumpVersionsWithWorkspaceProtocolOnly && prefix !== WORKSPACE) return range
  if (config && satisfies(bump.version, operator + bump.previousVersion)) {
    const release = changes.plan.releases.find((r) => r.name === bump.name)
    const peer =
      config.___experimentalUnsafeOptions_WILL_CHANGE_IN_PATCH
        .onlyUpdatePeerDependentsWhenOutOfRange
    if (
      field === PEERS
        ? peer
        : release?.type === VERSIONING.patch &&
          config.updateInternalDependencies !== VERSIONING.patch
    )
      return range
  }
  return prefix + operator + bump.version
}

function updateField(
  deps: Record<string, unknown>,
  field: string,
  packages: readonly Bump[],
  changes?: Changes,
) {
  for (const bump of packages) {
    const old = deps[bump.name]
    if (typeof old === 'string') deps[bump.name] = updateRange(old, field, bump, changes)
  }
}

function updateDependencies(
  manifest: Record<string, unknown>,
  packages: readonly Bump[],
  changes?: Changes,
) {
  for (const field of RANGES) {
    const deps = manifest[field]
    if (!isRecord(deps)) continue
    updateField(deps, field, packages, changes)
  }
}

function sync(text: string, { previousVersion, version }: Bump, path: string) {
  const pattern = new RegExp(
    `(?<![0-9.])${previousVersion.replaceAll('.', '\\.')}(?![0-9A-Za-z.+-])`,
    'g',
  )
  const result = text.replace(pattern, version)
  if (result === text) throw new GateError(`No complete ${previousVersion} token in ${path}.`)
  return result
}

export function releasePlan(base: Tree, policy: Policy, inputs = manifests(base)) {
  const changes =
    policy.versioning === VERSIONING.changesets ? changesets(base, policy, inputs) : undefined
  const packages = releasePackages(policy, inputs, changes)
  const overlap = policy.packages.flatMap((pkg) => pkg.versionSync).find((path) => inputs.has(path))
  if (overlap) throw new GateError(`Sync path overlaps workspace manifest ${overlap}.`)
  const expected = structuredClone(inputs)
  const synced = new Map<string, string>()
  const logs = new Set<string>()
  for (const [path, manifest] of expected) {
    const bump = packages.find((pkg) => pkg.name === manifest.name)
    if (bump) manifest.version = bump.version
    if (
      !changes ||
      path === MANIFEST ||
      changes.plan.releases.some((r) => r.name === manifest.name)
    )
      updateDependencies(manifest, packages, changes)
  }
  for (const pkg of policy.packages) {
    const bump = packages.find((p) => p.name === pkg.name)
    if (!bump) continue
    if (pkg.changelog && base.files.has(pkg.changelog)) base.read(pkg.changelog)
    if (pkg.changelog) logs.add(pkg.changelog)
    for (const path of pkg.versionSync) synced.set(path, sync(base.read(path), bump, path))
  }
  const lock = policy.lockfile ? expectedLock(base, inputs, expected) : undefined
  return { policy, packages, inputs, expected, synced, logs, changes, lock }
}
export type Plan = ReturnType<typeof releasePlan>
