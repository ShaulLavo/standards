import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { isRecord, readRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { PACKAGE_ROOT } from '../package.ts'
import { workspacePackages } from '../workspace.ts'

const PACKAGE_NAME = '@shaulavo/standards'

const OWNED_TOOLS = [
  'oxlint',
  'oxfmt',
  'knip',
  'jscpd',
  'unknot',
  'publint',
  'oxc-plugin-react-compiler',
] as const

const SHARED_TSCONFIG_PRESET =
  /^@shaulavo\/standards\/config\/tsconfig\/(?:base|bun|dom|nodenext)(?:\.json)?$/

const RENOVATE_PRESETS = new Set([
  'github>ShaulLavo/standards//renovate/default',
  'github>ShaulLavo/standards//renovate/default.json',
])

const SHA_PINNED_ACTION = /^[^/\s]+\/[^/\s]+(?:\/[^\s@]+)?@[0-9a-f]{40}$/
const BLOCK_SCALAR = /^(?:-\s+)?[A-Za-z0-9_.-]+\s*:\s*[|>][+-]?\d*\s*(?:#.*)?$/
const USES_LINE = /^(?:-\s+)?uses\s*:\s*(.+)$/

export interface ContractCheck {
  readonly label: string
  readonly run: (cwd: string) => string
}

/** Observable repo-contract checks run by `standards doctor`. Every failure names its rule anchor. */
export const CONTRACT_CHECKS: readonly ContractCheck[] = [
  { label: 'check-script', run: checkScript },
  { label: 'agents-doc', run: agentsDoc },
  { label: 'owned-tools', run: ownedTools },
  { label: 'tsconfig-preset', run: tsconfigPreset },
  { label: 'workflow-pins', run: workflowPins },
  { label: 'renovate', run: renovateConfig },
]

function isSelfCheckout(cwd: string): boolean {
  const path = join(cwd, 'package.json')
  if (!existsSync(path)) return false
  const manifest = readRecord(path)
  return manifest.name === PACKAGE_NAME
}

function checkScript(cwd: string): string {
  const path = join(cwd, 'package.json')
  if (!existsSync(path)) {
    throw new GateError('missing package.json (docs/repo-contract.md#entry-points).')
  }
  const manifest = readRecord(path)
  const scripts = manifest.scripts
  const check = isRecord(scripts) ? scripts.check : undefined
  if (typeof check !== 'string' || check.trim() === '') {
    throw new GateError('package.json has no "check" script (docs/repo-contract.md#entry-points).')
  }
  return 'package.json defines a "check" script'
}

function agentsDoc(cwd: string): string {
  const agentsPath = join(cwd, 'AGENTS.md')
  if (!existsSync(agentsPath)) {
    throw new GateError('missing AGENTS.md (docs/repo-contract.md#entry-points).')
  }
  const content = readFileSync(agentsPath, 'utf8')
  if (!/^## Verification map\s*$/m.test(content)) {
    throw new GateError(
      'AGENTS.md has no "## Verification map" section (docs/repo-contract.md#entry-points).',
    )
  }
  const claudePath = join(cwd, 'CLAUDE.md')
  const stat = lstatSync(claudePath, { throwIfNoEntry: false })
  if (!stat?.isSymbolicLink()) {
    throw new GateError(
      'CLAUDE.md must be a symlink pointing to AGENTS.md (docs/repo-contract.md#entry-points).',
    )
  }
  const target = readlinkSync(claudePath)
  if (resolve(cwd, target) !== resolve(cwd, 'AGENTS.md')) {
    throw new GateError(
      `CLAUDE.md links to "${target}", not AGENTS.md (docs/repo-contract.md#entry-points).`,
    )
  }
  return 'AGENTS.md has a Verification map and CLAUDE.md symlinks to it'
}

function ownedTools(cwd: string): string {
  if (isSelfCheckout(cwd)) {
    return `this is ${PACKAGE_NAME}, which owns the pinned tool dependencies`
  }
  const duplicates = workspacePackages(cwd).flatMap((pkg) => {
    const found = duplicatedTools(pkg.manifest)
    if (found.length === 0) return []
    const label = pkg.dir === '.' ? 'package.json' : `${pkg.dir}/package.json`
    return [`${label} (${found.join(', ')})`]
  })
  if (duplicates.length > 0) {
    throw new GateError(
      `direct dependencies duplicate tools owned by ${PACKAGE_NAME}: ${duplicates.join('; ')}. Remove them so versions come from ${PACKAGE_NAME} (docs/repo-contract.md#shared-config).`,
    )
  }
  return `no direct dependencies duplicate tools owned by ${PACKAGE_NAME}`
}

function duplicatedTools(manifest: Record<string, unknown>): string[] {
  const fields = [manifest.dependencies, manifest.devDependencies].filter(isRecord)
  const names = new Set(fields.flatMap((deps) => Object.keys(deps)))
  return OWNED_TOOLS.filter((tool) => names.has(tool))
}

function tsconfigPreset(cwd: string): string {
  const path = join(cwd, 'tsconfig.json')
  if (!existsSync(path)) {
    throw new GateError('missing tsconfig.json (docs/repo-contract.md#shared-config).')
  }
  const self = isSelfCheckout(cwd)
  const matched = findSharedTsconfig(path, self, new Set())
  if (!matched) {
    throw new GateError(
      'tsconfig.json must extend a @shaulavo/standards/config/tsconfig/* preset (docs/repo-contract.md#shared-config).',
    )
  }
  return `tsconfig.json extends ${matched}`
}

function findSharedTsconfig(path: string, self: boolean, seen: Set<string>): string | undefined {
  const real = realpathSync(path)
  if (seen.has(real)) return undefined
  seen.add(real)
  const config = readRecord(real)
  const entries = extendsList(config.extends, path)
  const dir = resolve(real, '..')
  for (const entry of entries) {
    if (matchesSharedTsconfig(dir, entry, self)) return entry
    const next = localTsconfigTarget(dir, entry)
    if (!next) continue
    const nested = findSharedTsconfig(next, self, seen)
    if (nested) return nested
  }
  return undefined
}

function localTsconfigTarget(dir: string, entry: string): string | undefined {
  if (!entry.startsWith('.')) return undefined
  const direct = resolve(dir, entry)
  if (existsSync(direct)) return direct
  const withJson = `${direct}.json`
  return existsSync(withJson) ? withJson : undefined
}

function extendsList(value: unknown, path: string): string[] {
  if (value === undefined) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value
  throw new GateError(
    `${path}: "extends" must be a string or list of strings (docs/repo-contract.md#shared-config).`,
  )
}

function matchesSharedTsconfig(cwd: string, entry: string, self: boolean): boolean {
  if (!self && SHARED_TSCONFIG_PRESET.test(entry)) return true
  if (!entry.startsWith('.')) return false
  const candidate = resolve(cwd, entry)
  if (!existsSync(candidate)) return false
  const shippedDir = realpathSync(join(PACKAGE_ROOT, 'config', 'tsconfig')) + sep
  return realpathSync(candidate).startsWith(shippedDir)
}

function workflowPins(cwd: string): string {
  const workflowsDir = join(cwd, '.github', 'workflows')
  if (!existsSync(workflowsDir)) {
    return 'no workflow files (private repo or local-only checks)'
  }
  const files = readdirSync(workflowsDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .toSorted()
  if (files.length === 0) {
    return 'no workflow files (private repo or local-only checks)'
  }
  const refs = files.flatMap((file) =>
    extractWorkflowUses(readFileSync(join(workflowsDir, file), 'utf8')).map((entry) => ({
      file: `.github/workflows/${file}`,
      line: entry.line,
      value: entry.value,
    })),
  )
  const unpinned = refs.filter((entry) => !isPinnedActionRef(entry.value))
  if (unpinned.length > 0) {
    const details = unpinned.map((entry) => `${entry.file}:${entry.line} (${entry.value})`)
    throw new GateError(
      `workflow actions must be pinned by full 40-hex SHA: ${details.join(', ')} (docs/repo-contract.md#ci).`,
    )
  }
  return `checked ${refs.length} action reference${refs.length === 1 ? '' : 's'} across ${files.length} workflow file${files.length === 1 ? '' : 's'}`
}

/** Extracts `uses:` references from a workflow YAML file, skipping comments and block scalars. */
export function extractWorkflowUses(
  content: string,
): { readonly line: number; readonly value: string }[] {
  const results: { readonly line: number; readonly value: string }[] = []
  const lines = content.split('\n')
  let blockIndent: number | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? ''
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const indent = raw.length - raw.trimStart().length
    if (blockIndent !== undefined && indent > blockIndent) continue
    blockIndent = undefined
    if (trimmed.startsWith('#')) continue
    if (BLOCK_SCALAR.test(trimmed)) {
      blockIndent = indent
      continue
    }
    const match = USES_LINE.exec(trimmed)
    if (!match) continue
    results.push({ line: index + 1, value: parseYamlScalar(match[1] ?? '') })
  }
  return results
}

function parseYamlScalar(raw: string): string {
  const value = raw.trim()
  if (value.startsWith("'") && value.indexOf("'", 1) > 0) {
    return value.slice(1, value.indexOf("'", 1))
  }
  if (value.startsWith('"') && value.indexOf('"', 1) > 0) {
    return value.slice(1, value.indexOf('"', 1))
  }
  return value.replace(/\s+#.*$/, '').trim()
}

function isPinnedActionRef(ref: string): boolean {
  if (ref.startsWith('./') || ref.startsWith('$/')) return true
  return SHA_PINNED_ACTION.test(ref)
}

function renovateConfig(cwd: string): string {
  const path = join(cwd, 'renovate.json')
  if (!existsSync(path)) {
    throw new GateError(
      'missing renovate.json extending "github>ShaulLavo/standards//renovate/default" (docs/repo-contract.md#staying-current).',
    )
  }
  const config = readRecord(path)
  const list = config.extends
  const ok =
    Array.isArray(list) &&
    list.some((item) => typeof item === 'string' && RENOVATE_PRESETS.has(item))
  if (!ok) {
    throw new GateError(
      'renovate.json must extend "github>ShaulLavo/standards//renovate/default" (docs/repo-contract.md#staying-current).',
    )
  }
  return 'renovate.json extends github>ShaulLavo/standards//renovate/default'
}
