import validateName from 'validate-npm-package-name'
import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'

export const RELEASE = 'release'
export const MANIFEST = 'package.json'
export const LOCK = 'bun.lock'
export const VERSIONING = { patch: 'patch', changesets: 'changesets' } as const
const TAG = { version: 'v', package: 'package' } as const

function fields(value: unknown, label: string, keys: readonly string[]) {
  if (!isRecord(value)) throw new GateError(`"${label}" must be an object.`)
  const extra = Object.keys(value).find((key) => !keys.includes(key))
  if (extra !== undefined) throw new GateError(`release: unknown key "${label}.${extra}".`)
  return value
}

function text(value: unknown, label: string) {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\r\n\0]/.test(value))
    throw new GateError(`release: expected a nonempty string for ${label}.`)
  return value
}

function flag(value: unknown, label: string) {
  if (value !== undefined && typeof value !== 'boolean')
    throw new GateError(`release: ${label} must be boolean.`)
  return value
}

function literal(value: unknown) {
  const path = text(value, 'path')
  const invalid = path
    .split('/')
    .some((part) => !/^[\w.@+-]+$/.test(part) || part.endsWith('.') || /^\.git$/i.test(part))
  if (invalid) throw new GateError(`release: expected a literal root-relative path, got "${path}".`)
  return path
}

function paths(value: unknown) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new GateError('release: expected an array of literal paths.')
  return value.map(literal)
}

function releasePackage(value: unknown) {
  const pkg = fields(value, 'package', [
    'name',
    'path',
    'changelog',
    'versionSync',
    'requireGitHead',
    'deferRelease',
  ])
  const name = text(pkg.name, 'package name')
  if (!validateName(name).validForNewPackages)
    throw new GateError(`release: invalid npm name "${name}".`)
  const path = literal(pkg.path)
  if (path.split('/').at(-1) !== MANIFEST)
    throw new GateError(`release: ${path} must name a package.json.`)
  const changelog = pkg.changelog === undefined ? undefined : literal(pkg.changelog)
  if (changelog && !changelog.endsWith('.md'))
    throw new GateError('release: changelog must be Markdown.')
  return {
    name,
    path,
    changelog,
    versionSync: paths(pkg.versionSync),
    requireGitHead: flag(pkg.requireGitHead, 'requireGitHead') ?? false,
    deferRelease: flag(pkg.deferRelease, 'deferRelease') ?? false,
  }
}

function ciPolicy(value: unknown) {
  const ci = fields(value, 'ci', ['workflow', 'requiredJob', 'fullRunStep'])
  const workflow = literal(ci.workflow)
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflow))
    throw new GateError('release: invalid CI workflow path.')
  const requiredJob = text(ci.requiredJob, 'requiredJob')
  const fullRunStep = text(ci.fullRunStep, 'fullRunStep')
  if (requiredJob === fullRunStep)
    throw new GateError('release: fullRunStep must be distinct from requiredJob.')
  return { workflow, requiredJob, fullRunStep }
}

function disjoint(values: readonly string[], label: string) {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) throw new GateError(`release: duplicate ${label} "${value}".`)
    seen.add(value)
  }
  for (const path of seen) {
    const parts = path.split('/')
    const overlaps = parts.some((_, i) => i > 0 && seen.has(parts.slice(0, i).join('/')))
    if (overlaps) throw new GateError(`release: overlapping ${label} "${path}".`)
  }
}

function tagPolicy(value: unknown, names: readonly string[]) {
  const tags = fields(value, 'tags', ['format', 'extraPrefixes'])
  const { format } = tags
  if (format !== TAG.version && format !== TAG.package)
    throw new GateError('release: invalid tag format.')
  const extraPrefixes = paths(tags.extraPrefixes)
  const prefixes = names.map((name) => (format === TAG.version ? TAG.version : `${name}@`))
  const all = prefixes.concat(extraPrefixes)
  if (all.some((prefix) => prefix.includes('..') || /(?:^|\/)\.|\.lock\//.test(prefix)))
    throw new GateError('release: invalid tag prefix.')
  if (names.length > 1 && extraPrefixes.length)
    throw new GateError('release: extra tag prefixes require one package.')
  disjoint(all, 'tag prefix')
  return { format, extraPrefixes } as const
}

export function parseRelease(value: unknown) {
  const data = fields(value, RELEASE, [
    'packages',
    'versioning',
    'patchOnly',
    'lockfile',
    'ci',
    'tags',
  ])
  const { versioning, lockfile } = data
  if (!Array.isArray(data.packages) || !data.packages.length)
    throw new GateError('release: packages must be a nonempty array.')
  if (versioning !== VERSIONING.patch && versioning !== VERSIONING.changesets)
    throw new GateError('release: invalid versioning.')
  if (lockfile !== undefined && lockfile !== LOCK)
    throw new GateError('release: lockfile must be bun.lock.')
  const packages = data.packages.map(releasePackage)
  const names = packages.map((pkg) => pkg.name)
  if (new Set(names).size !== names.length) throw new GateError('release: duplicate package name.')
  const ci = ciPolicy(data.ci)
  const files = packages.flatMap((pkg) => [pkg.path].concat(pkg.changelog ?? [], pkg.versionSync))
  const reserved = ['standards.json', LOCK, '.changeset', ci.workflow]
  disjoint(
    reserved.concat(files).map((path) => path.toLowerCase()),
    'path',
  )
  return {
    packages,
    versioning,
    patchOnly: flag(data.patchOnly, 'patchOnly'),
    lockfile,
    ci,
    tags: tagPolicy(data.tags, names),
  } as const
}

export type Policy = ReturnType<typeof parseRelease>
export function tagPrefix(policy: Policy, name: string) {
  return policy.tags.format === TAG.version ? TAG.version : `${name}@`
}
