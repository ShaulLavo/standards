import { posix } from 'node:path'
import { assembleReleasePlan } from '@changesets/assemble-release-plan'
import { validateConfig } from '@changesets/config'
import { parseChangesetFile } from '@changesets/parse'
import { shouldSkipPackage } from '@changesets/should-skip-package'
import type { Package, Packages, PackageJSON, ReleasePlan } from '@changesets/types'
import { MANIFEST, VERSIONING, type Policy } from '../config/release.ts'
import { GateError } from '../gate.ts'
import type { Tree } from './git.ts'
import { json, type Manifests } from './inputs.ts'

const CONFIG = '.changeset/config.json'
const PRE = '.changeset/pre.json'
const IGNORED = /^(?:AGENTS|CLAUDE|GEMINI)\.md$/
export const NONE = 'none'

export function patchOnly(policy: Policy, version: string) {
  return policy.patchOnly ?? version.startsWith('0.')
}

function workspace(manifests: Manifests): Packages {
  const packages: Package[] = []
  let rootPackage: Package | undefined
  for (const [path, manifest] of manifests) {
    const pkg = {
      dir: posix.resolve('/', posix.dirname(path)),
      packageJson: manifest as PackageJSON,
    }
    if (path === MANIFEST && manifests.size > 1) rootPackage = pkg
    else packages.push(pkg)
  }
  return { rootDir: '/', packages, rootPackage, tool: { type: rootPackage ? 'bun' : 'root' } }
}

function entries(base: Tree) {
  const changesets = []
  for (const path of base.files.keys()) {
    const name = path.slice('.changeset/'.length)
    if (
      !/^\.changeset\/[^./][^/]*\.md$/.test(path) ||
      /^readme\.md$/i.test(name) ||
      IGNORED.test(name)
    )
      continue
    const content = base.read(path)
    if (!/^\s*---\s*\r?\n/.test(content)) throw new GateError(`Malformed changeset ${path}.`)
    changesets.push({ ...parseChangesetFile(content), id: name.slice(0, -3) })
  }
  return changesets
}

export function changesets(base: Tree, policy: Policy, manifests: Manifests) {
  if (base.files.has(PRE)) throw new GateError(`Prereleases are unsupported: ${PRE}.`)
  const packages = workspace(manifests)
  const parsed = validateConfig(json(base.read(CONFIG), CONFIG), packages)
  if (parsed.errors) throw new GateError(parsed.errors.join('\n'))
  if (parsed.warnings.length) throw new GateError(parsed.warnings.join('\n'))
  const { config } = parsed
  if (config.commit)
    throw new GateError('Disable automatic Changesets commits before preparing a release.')
  const changes = entries(base)
  const skipped = new Set(
    packages.packages
      .filter((pkg) =>
        shouldSkipPackage(pkg, {
          ignore: config.ignore,
          allowPrivatePackages: config.privatePackages.version,
        }),
      )
      .map((pkg) => pkg.packageJson.name),
  )
  const consumed = changes.filter((change) => !change.releases.some((r) => skipped.has(r.name)))
  const versions = new Map(
    packages.packages.map((pkg) => [pkg.packageJson.name, pkg.packageJson.version]),
  )
  for (const { name, type } of consumed.flatMap((change) => change.releases)) {
    const version = versions.get(name)
    if (version && patchOnly(policy, version) && type !== VERSIONING.patch && type !== NONE)
      throw new GateError(`Forbidden ${type} intent for patch-only ${name}.`)
  }
  const plan = assembleReleasePlan(changes, packages, config, undefined)
  return { plan, consumed: consumed.map((c) => `.changeset/${c.id}.md`), config }
}

export type Changes = ReturnType<typeof changesets>

/** The CLI and Git may enumerate files in a different order. Preserve every other plan field. */
export function ordered(plan: ReleasePlan) {
  const changesets = plan.changesets.toSorted((a, b) => a.id.localeCompare(b.id))
  const releases = plan.releases.map((r) => ({ ...r, changesets: r.changesets.toSorted() }))
  releases.sort((a, b) => a.name.localeCompare(b.name))
  return { ...plan, changesets, releases }
}
