import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { LineCounter, type YAMLMap, isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { isRecord, readRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { PACKAGE_ROOT } from '../package.ts'
import { dependencyNames, tsconfigPaths, workspacePackages } from '../workspace.ts'

const PACKAGE_NAME = '@shaulavo/standards'

const OWNED_TOOLS = [
  'oxlint',
  'oxlint-tsgolint',
  'oxfmt',
  'knip',
  'jscpd',
  'publint',
  'oxc-plugin-react-compiler',
  'oxlint-plugin-eslint',
  'fast-check',
] as const

const RETIRED_TOOLS = ['unknot'] as const

const SHARED_TSCONFIG_PRESET =
  /^@shaulavo\/standards\/config\/tsconfig\/(?:base|bun|dom|nodenext)(?:\.json)?$/

const RENOVATE_PRESETS = new Set([
  'github>ShaulLavo/standards//renovate/default',
  'github>ShaulLavo/standards//renovate/default.json',
])

const SHA_PINNED_ACTION = /^[^/\s]+\/[^/\s]+(?:\/[^\s@]+)?@[0-9a-f]{40}$/
const VERSION_COMMENT = /^(?:tag=)?v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export interface WorkflowUse {
  readonly line: number
  readonly value: string
  readonly comment: string | undefined
}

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
  const packages = workspacePackages(cwd)
  const duplicates = matchingPackages(packages, OWNED_TOOLS)
  const retired = matchingPackages(packages, RETIRED_TOOLS)
  const problems: string[] = []
  if (duplicates.length > 0) {
    problems.push(
      `direct dependencies duplicate tools owned by ${PACKAGE_NAME}: ${duplicates.join('; ')}. Remove them so versions come from ${PACKAGE_NAME}`,
    )
  }
  if (retired.length > 0) {
    problems.push(
      `direct dependencies include retired tools replaced by ${PACKAGE_NAME} native binaries: ${retired.join('; ')}. Remove them`,
    )
  }
  if (problems.length > 0) {
    throw new GateError(`${problems.join('; ')} (docs/repo-contract.md#shared-config).`)
  }
  return `no direct dependencies duplicate or conflict with tools owned by ${PACKAGE_NAME}`
}

function matchingPackages(
  packages: ReturnType<typeof workspacePackages>,
  tools: readonly string[],
): string[] {
  return packages.flatMap((pkg) => {
    const names = new Set(dependencyNames(pkg.manifest))
    const found = tools.filter((tool) => names.has(tool))
    if (found.length === 0) return []
    const label = pkg.dir === '.' ? 'package.json' : `${pkg.dir}/package.json`
    return [`${label} (${found.join(', ')})`]
  })
}

function tsconfigPreset(cwd: string): string {
  const configs = tsconfigPaths(cwd)
  if (!configs.length) {
    throw new GateError('missing tsconfig.json (docs/repo-contract.md#shared-config).')
  }
  const self = isSelfCheckout(cwd)
  return configs
    .map((file) => {
      const matched = findSharedTsconfig(join(cwd, file), self, new Set())
      if (!matched) {
        throw new GateError(
          `${file} must extend a @shaulavo/standards/config/tsconfig/* preset (docs/repo-contract.md#shared-config).`,
        )
      }
      return `${file} extends ${matched}`
    })
    .join('; ')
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
  const refs = files.flatMap((file) => {
    const relPath = `.github/workflows/${file}`
    return extractWorkflowUses(readFileSync(join(workflowsDir, file), 'utf8'), relPath).map(
      (entry) => ({ file: relPath, entry }),
    )
  })
  const violations = refs.flatMap(({ file, entry }) => {
    const reason = workflowPinProblem(entry)
    return reason === undefined ? [] : [`${file}:${entry.line} (${entry.value}: ${reason})`]
  })
  if (violations.length > 0) {
    throw new GateError(
      `workflow actions must be pinned by full 40-hex SHA with a version comment: ${violations.join(', ')} (docs/repo-contract.md#ci).`,
    )
  }
  return `checked ${refs.length} action reference${refs.length === 1 ? '' : 's'} across ${files.length} workflow file${files.length === 1 ? '' : 's'}`
}

/** Parses a workflow YAML file and returns job-level and step-level `uses` references. */
export function extractWorkflowUses(content: string, file = 'workflow'): WorkflowUse[] {
  const lineCounter = new LineCounter()
  const doc = parseDocument(content, { lineCounter })
  if (doc.errors.length > 0) {
    const first = doc.errors[0]
    const location = first?.linePos ? `:${first.linePos[0].line}` : ''
    throw new GateError(
      `${file}${location}: malformed workflow YAML: ${first?.message ?? 'parse error'} (docs/repo-contract.md#ci).`,
    )
  }
  if (doc.contents === null) return []
  if (!isMap(doc.contents)) {
    throw new GateError(`${file}: workflow must be a YAML mapping (docs/repo-contract.md#ci).`)
  }
  const jobs = doc.contents.get('jobs', true)
  if (jobs === undefined || jobs === null) return []
  if (!isMap(jobs)) {
    throw new GateError(
      `${file}: workflow "jobs" must be a YAML mapping (docs/repo-contract.md#ci).`,
    )
  }
  return jobs.items.flatMap((job) => extractJobUses(job.value, lineCounter, file))
}

function extractJobUses(jobNode: unknown, lineCounter: LineCounter, file: string): WorkflowUse[] {
  if (!isMap(jobNode)) return []
  const direct = extractUsesFromMap(jobNode, lineCounter, file)
  const steps = jobNode.get('steps', true)
  if (!isSeq(steps)) return direct
  const stepUses = steps.items.flatMap((step) =>
    isMap(step) ? extractUsesFromMap(step, lineCounter, file) : [],
  )
  return direct.concat(stepUses)
}

function extractUsesFromMap(map: YAMLMap, lineCounter: LineCounter, file: string): WorkflowUse[] {
  const results: WorkflowUse[] = []
  for (const pair of map.items) {
    if (!isScalar(pair.key) || pair.key.value !== 'uses') continue
    const line = nodeLine(pair.value, pair.key, lineCounter)
    if (!isScalar(pair.value) || typeof pair.value.value !== 'string') {
      throw new GateError(
        `${file}:${line}: workflow "uses" value must be a string (docs/repo-contract.md#ci).`,
      )
    }
    const rawComment = pair.value.comment ?? (map.flow ? map.comment : undefined)
    const comment = typeof rawComment === 'string' ? rawComment.trim() : undefined
    results.push({ line, value: pair.value.value.trim(), comment })
  }
  return results
}

function nodeLine(value: unknown, key: unknown, lineCounter: LineCounter): number {
  const range =
    (isScalar(value) ? value.range : undefined) ?? (isScalar(key) ? key.range : undefined)
  if (!range) return 1
  return lineCounter.linePos(range[0]).line
}

/** Returns the pin violation reason for a workflow `uses` entry, or `undefined` when valid. */
export function workflowPinProblem(entry: WorkflowUse): string | undefined {
  if (entry.value.startsWith('./') || entry.value.startsWith('$/')) return undefined
  if (!SHA_PINNED_ACTION.test(entry.value)) return 'not pinned to a full 40-hex SHA'
  if (entry.comment === undefined || !VERSION_COMMENT.test(entry.comment)) {
    return 'missing trailing version comment (e.g. # v1.2.3)'
  }
  return undefined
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
