import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { type SemVer, parse as parseLooseSemver, rcompare } from 'semver'
import {
  STANDARDS_CONFIG,
  checkMinVersion,
  compareSemver,
  parseSemver,
  validateMinVersionConfig,
} from '../compatibility.ts'
import { readRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { PACKAGE_VERSION, runProcess } from '../package.ts'

export const DEFAULT_TEMPLATE = 'https://github.com/ShaulLavo/standards.git'
const PINNED_COPIER = '9.19.1'
const MIN_COPIER = '9.6.0'
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/
const REMOTE_URL_PREFIX = /^(?:https?:\/\/|file:\/\/|ssh:\/\/|git:\/\/|git\+|gh:|gl:)/
const SCP_GIT_URL = /^[^/\s@]+@[^/\s:]+:.+$/
const TWO_PART_TAG = /^v?(\d+)\.(\d+)$/

interface NewOptions {
  readonly dir: string
  readonly preset: string | undefined
  readonly name: string | undefined
  readonly description: string | undefined
  readonly template: string | undefined
  readonly vcsRef: string | undefined
  readonly packageSpec: string
  readonly noInstall: boolean
}

type TemplateTarget =
  | { readonly kind: 'local-dir'; readonly path: string; readonly display: string }
  | {
      readonly kind: 'local-git'
      readonly path: string
      readonly gitUrl: string
      readonly display: string
    }
  | { readonly kind: 'remote-git'; readonly gitUrl: string; readonly display: string }

const PRESETS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'ts-library': {
    languages: '["ts"]',
    ts_runtime: 'nodenext',
    react: 'false',
    surface: 'library',
    visibility: 'public',
    hooks: 'true',
    adopt_configs_only: 'false',
  },
}

interface CommandRecord {
  readonly command: string
  readonly result: string
}

/**
 * `standards new <dir> [--preset ts-library]`: scaffolds a new project from the task-free Copier
 * template, checks prerequisites and `.standards.json` minimum version, initializes Git, and
 * installs dependencies.
 */
export async function newProject(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseArgs(args)
  checkPrerequisites(cwd)
  const targetDir = validateTargetDir(cwd, options.dir)
  const projectName = options.name ?? basename(targetDir)
  validatePackageName(projectName)

  const templateSource = options.template ?? DEFAULT_TEMPLATE
  const templateTarget = resolveTemplateTarget(cwd, templateSource)
  const vcsRef = resolveTemplateRevision(
    templateTarget,
    options.vcsRef,
    options.template === undefined,
  )
  checkTemplateMinVersion(templateTarget, vcsRef)

  const ran: CommandRecord[] = []
  await renderIntoTarget({ cwd, options, templateSource, vcsRef, projectName, targetDir })
  const displayArgs = buildCopierArgs({ options, templateSource, vcsRef, projectName, targetDir })
  ran.push({ command: formatCommand('copier', displayArgs), result: 'rendered template' })

  if (!existsSync(join(targetDir, '.git'))) {
    const gitInit = await runProcess('git', 'git', ['init', '-q'], targetDir)
    if (gitInit.exitCode !== 0) {
      throw new GateError(`git init failed: ${(gitInit.stderr + gitInit.stdout).trim()}`)
    }
    ran.push({ command: 'git init -q', result: 'initialized empty Git repository' })
  }

  if (!options.noInstall) {
    const install = await runProcess('bun', 'bun', ['install'], targetDir)
    if (install.exitCode !== 0) {
      throw new GateError(
        `bun install failed with exit code ${install.exitCode}:\n${(install.stderr + install.stdout).trim()}`,
      )
    }
    ran.push({ command: 'bun install', result: 'installed dependencies and wrote bun.lock' })
  }

  printSummary(targetDir, ran, options.noInstall)
  return EXIT.pass
}

/** Validates an npm package name before rendering a template. */
function validatePackageName(name: string): void {
  if (name.length === 0 || name.length > 214 || !NPM_PACKAGE_NAME.test(name)) {
    throw new GateError(
      `invalid package name "${name}": must be a lowercase npm package name (1-214 chars, no spaces, uppercase, control characters, or leading "." or "_").`,
    )
  }
}

async function renderIntoTarget(input: {
  readonly cwd: string
  readonly options: NewOptions
  readonly templateSource: string
  readonly vcsRef: string | undefined
  readonly projectName: string
  readonly targetDir: string
}): Promise<void> {
  mkdirSync(dirname(input.targetDir), { recursive: true })
  const stagingDir = mkdtempSync(join(dirname(input.targetDir), '.standards-new-'))
  try {
    const copierArgs = buildCopierArgs({
      options: input.options,
      templateSource: input.templateSource,
      vcsRef: input.vcsRef,
      projectName: input.projectName,
      targetDir: stagingDir,
    })
    await runCopier(input.cwd, copierArgs, input.options.preset !== undefined)
    requireRenderedMinVersion(stagingDir)
    moveStagingToTarget(stagingDir, input.targetDir)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

function requireRenderedMinVersion(dir: string): void {
  const manifestPath = join(dir, STANDARDS_CONFIG)
  if (!existsSync(manifestPath)) {
    throw new GateError(`rendered template is missing ${STANDARDS_CONFIG}.`)
  }
  checkMinVersion(dir)
}

function moveStagingToTarget(stagingDir: string, targetDir: string): void {
  if (existsSync(targetDir)) rmdirSync(targetDir)
  renameSync(stagingDir, targetDir)
}

interface MutableFlags {
  preset: string | undefined
  name: string | undefined
  description: string | undefined
  template: string | undefined
  vcsRef: string | undefined
  packageSpec: string | undefined
}

function parseArgs(args: readonly string[]): NewOptions {
  let dir: string | undefined
  let noInstall = false
  const flags: MutableFlags = {
    preset: undefined,
    name: undefined,
    description: undefined,
    template: undefined,
    vcsRef: undefined,
    packageSpec: undefined,
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--no-install') {
      noInstall = true
      continue
    }
    const flag = readValueFlag(arg, args[index + 1])
    if (flag) {
      index += flag.advance
      applyFlag(flags, flag.name, flag.value)
      continue
    }
    if (arg.startsWith('-')) {
      throw new GateError(
        `rejected argument ${arg}: standards new accepts <dir> [--preset ts-library] [--name <name>] [--description <text>] [--template <ref-or-path>] [--vcs-ref <ref>] [--package <spec>] [--no-install].`,
      )
    }
    if (dir !== undefined) {
      throw new GateError(`unexpected argument ${arg}: standards new takes one target <dir>.`)
    }
    dir = arg
  }

  if (dir === undefined) {
    throw new GateError(
      'missing <dir>: usage: standards new <dir> [--preset ts-library] [--name <name>] [--description <text>].',
    )
  }

  return {
    dir,
    preset: flags.preset,
    name: flags.name,
    description: flags.description,
    template: flags.template,
    vcsRef: flags.vcsRef,
    packageSpec: flags.packageSpec ?? PACKAGE_VERSION,
    noInstall,
  }
}

function applyFlag(flags: MutableFlags, name: string, value: string): void {
  if (name === '--preset') {
    flags.preset = requireUnique(flags.preset, name, validatePreset(value))
    return
  }
  if (name === '--name') {
    flags.name = requireUnique(flags.name, name, value)
    return
  }
  if (name === '--description') {
    flags.description = requireUnique(flags.description, name, value)
    return
  }
  if (name === '--template') {
    flags.template = requireUnique(flags.template, name, value)
    return
  }
  if (name === '--vcs-ref') {
    flags.vcsRef = requireUnique(flags.vcsRef, name, value)
    return
  }
  flags.packageSpec = requireUnique(flags.packageSpec, name, value)
}

const VALUE_FLAGS = new Set([
  '--preset',
  '--name',
  '--description',
  '--template',
  '--vcs-ref',
  '--package',
])

function readValueFlag(
  arg: string,
  next: string | undefined,
): { readonly name: string; readonly value: string; readonly advance: number } | undefined {
  const eq = arg.indexOf('=')
  const name = eq === -1 ? arg : arg.slice(0, eq)
  if (!VALUE_FLAGS.has(name)) return undefined
  const value = eq === -1 ? next : arg.slice(eq + 1)
  if (value === undefined || value === '') {
    throw new GateError(`${name} needs a value.`)
  }
  return { name, value, advance: eq === -1 ? 1 : 0 }
}

function requireUnique(existing: string | undefined, flag: string, value: string): string {
  if (existing !== undefined) throw new GateError(`duplicate ${flag} flag.`)
  return value
}

function validatePreset(value: string): string {
  if (value in PRESETS) return value
  const valid = Object.keys(PRESETS).join(', ')
  throw new GateError(`unknown preset "${value}". Supported presets: ${valid}.`)
}

function checkPrerequisites(cwd: string): void {
  const problems: string[] = []
  const copierError = checkCopierPrerequisite(cwd)
  if (copierError) problems.push(copierError)
  if (!probeTool('bun', cwd).ok) {
    problems.push('bun is missing from PATH. Install Bun: curl -fsSL https://bun.sh/install | bash')
  }
  if (!probeTool('git', cwd).ok) {
    problems.push(
      'git is missing from PATH. Install Git from https://git-scm.com or your system package manager.',
    )
  }
  if (problems.length > 0) {
    throw new GateError(`missing prerequisites:\n  - ${problems.join('\n  - ')}`)
  }
}

function checkCopierPrerequisite(cwd: string): string | undefined {
  const copier = probeTool('copier', cwd)
  if (!copier.ok) {
    return `copier is missing from PATH. Install the pinned release: uv tool install copier==${PINNED_COPIER} (or: pipx install copier==${PINNED_COPIER})`
  }
  return checkCopierVersion(copier.output)
}

function probeTool(
  command: string,
  cwd: string,
): { readonly ok: boolean; readonly output: string } {
  const result = spawnSync(command, ['--version'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error || result.status !== 0) return { ok: false, output: '' }
  return { ok: true, output: (result.stdout + result.stderr).trim() }
}

function checkCopierVersion(output: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+)\b/.exec(output)
  const found = match?.[1]
  const parsed = found ? parseSemver(found) : undefined
  const required = parseSemver(MIN_COPIER)
  if (!parsed || !required) {
    return `could not parse copier version from "${output}". Install copier ${PINNED_COPIER}: uv tool install copier==${PINNED_COPIER}`
  }
  if (compareSemver(parsed, required) < 0) {
    return `copier ${found} is older than ${MIN_COPIER}. Install copier ${PINNED_COPIER}: uv tool install copier==${PINNED_COPIER}`
  }
  return undefined
}

function validateTargetDir(cwd: string, dir: string): string {
  const target = resolve(cwd, dir)
  if (!existsSync(target)) return target
  if (!statSync(target).isDirectory()) {
    throw new GateError(`${target} exists and is not a directory.`)
  }
  if (readdirSync(target).length > 0) {
    throw new GateError(
      `${target} is not empty. standards new is for new projects only; adopt an existing repository by hand (docs/repo-contract.md#adoption).`,
    )
  }
  return target
}

function resolveTemplateTarget(cwd: string, source: string): TemplateTarget {
  if (isRemoteGitSource(source)) {
    return { kind: 'remote-git', gitUrl: normalizeGitUrl(source), display: source }
  }
  const localDir = resolve(cwd, source)
  if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
    throw new GateError(`template "${source}" does not exist as a directory or Git URL.`)
  }
  const gitCheck = spawnSync('git', ['-C', localDir, 'rev-parse', '--git-dir'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (gitCheck.status === 0) {
    return { kind: 'local-git', path: localDir, gitUrl: localDir, display: source }
  }
  return { kind: 'local-dir', path: localDir, display: source }
}

function isRemoteGitSource(source: string): boolean {
  return REMOTE_URL_PREFIX.test(source) || SCP_GIT_URL.test(source)
}

function normalizeGitUrl(source: string): string {
  if (source.startsWith('git+')) return source.slice(4)
  if (source.startsWith('gh:')) return `https://github.com/${source.slice(3)}.git`
  if (source.startsWith('gl:')) return `https://gitlab.com/${source.slice(3)}.git`
  return source
}

function resolveTemplateRevision(
  target: TemplateTarget,
  explicitVcsRef: string | undefined,
  usingDefaultTemplate: boolean,
): string | undefined {
  if (explicitVcsRef !== undefined) return explicitVcsRef
  if (usingDefaultTemplate) return `v${PACKAGE_VERSION}`
  if (target.kind === 'local-dir') return undefined
  return resolveLatestVersionTag(target.gitUrl, target.display)
}

function resolveLatestVersionTag(gitUrl: string, display: string): string {
  const ls = spawnSync('git', ['ls-remote', '--tags', '--refs', '--', gitUrl], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (ls.status !== 0) {
    throw new GateError(
      `failed to inspect template tags for ${display}: ${(ls.stderr + ls.stdout).trim()}`,
    )
  }
  const candidates = ls.stdout
    .split('\n')
    .flatMap((line) => parseTagCandidate(line))
    .toSorted((left, right) => rcompare(left.version, right.version))
  return candidates[0]?.tag ?? 'HEAD'
}

function parseTagCandidate(line: string): { readonly tag: string; readonly version: SemVer }[] {
  const tab = line.indexOf('\t')
  if (tab === -1) return []
  const ref = line.slice(tab + 1).trim()
  if (!ref.startsWith('refs/tags/')) return []
  const tag = ref.slice('refs/tags/'.length)
  const version = parseReleaseTag(tag)
  if (!version) return []
  return [{ tag, version }]
}

function parseReleaseTag(tag: string): SemVer | undefined {
  const parsed = parseLooseSemver(tag, false)
  if (parsed) return parsed.prerelease.length === 0 ? parsed : undefined
  const twoPart = TWO_PART_TAG.exec(tag)
  if (!twoPart) return undefined
  return parseLooseSemver(`${twoPart[1]}.${twoPart[2]}.0`, false) ?? undefined
}

function checkTemplateMinVersion(target: TemplateTarget, vcsRef: string | undefined): void {
  if (target.kind === 'local-dir') {
    const configPath = join(target.path, 'template', STANDARDS_CONFIG)
    if (!existsSync(configPath)) {
      throw new GateError(`template ${target.display} is missing template/${STANDARDS_CONFIG}.`)
    }
    validateMinVersionConfig(readRecord(configPath), configPath)
    return
  }
  const ref = vcsRef ?? 'HEAD'
  if (target.kind === 'local-git') {
    const raw = readGitTemplateManifest(target.path, ref, target.display)
    validateRawTemplateManifest(raw, `${ref}:template/${STANDARDS_CONFIG}`)
    return
  }
  const raw = readRemoteTemplateManifest(target.gitUrl, ref, target.display)
  validateRawTemplateManifest(raw, `${ref}:template/${STANDARDS_CONFIG}`)
}

function readGitTemplateManifest(repoDir: string, ref: string, display: string): string {
  const shown = spawnSync('git', ['-C', repoDir, 'show', `${ref}:template/${STANDARDS_CONFIG}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (shown.status !== 0) {
    const detail = (shown.stderr + shown.stdout).trim()
    throw new GateError(
      `template ${display} (${ref}) is missing template/${STANDARDS_CONFIG}: ${detail}`,
    )
  }
  return shown.stdout
}

function readRemoteTemplateManifest(gitUrl: string, ref: string, display: string): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'standards-preflight-'))
  try {
    const init = spawnSync('git', ['-C', tempDir, 'init', '-q'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (init.status !== 0) {
      throw new GateError(`git init failed during preflight: ${(init.stderr + init.stdout).trim()}`)
    }
    const fetched = spawnSync(
      'git',
      ['-C', tempDir, 'fetch', '--quiet', '--depth', '1', '--no-tags', '--', gitUrl, ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (fetched.status !== 0) {
      throw new GateError(
        `failed to fetch template ${display} at ${ref}: ${(fetched.stderr + fetched.stdout).trim()}`,
      )
    }
    return readGitTemplateManifest(tempDir, 'FETCH_HEAD', `${display} (${ref})`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function validateRawTemplateManifest(raw: string, label: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new GateError(`cannot parse ${label}.`)
  }
  validateMinVersionConfig(parsed, label)
}

function buildCopierArgs(input: {
  readonly options: NewOptions
  readonly templateSource: string
  readonly vcsRef: string | undefined
  readonly projectName: string
  readonly targetDir: string
}): string[] {
  const args: string[] = ['copy']
  if (input.options.preset !== undefined) args.push('--defaults')
  if (input.vcsRef !== undefined) args.push('--vcs-ref', input.vcsRef)
  const data = presetData(input.options.preset, input.projectName, input.options)
  for (const [key, value] of Object.entries(data)) {
    args.push('--data', `${key}=${value}`)
  }
  args.push(copierTemplateSource(input.templateSource), input.targetDir)
  return args
}

function copierTemplateSource(source: string): string {
  if (source.startsWith('file://') && !source.endsWith('.git')) {
    return `git+${source}`
  }
  return source
}

function presetData(
  preset: string | undefined,
  projectName: string,
  options: NewOptions,
): Record<string, string> {
  const base: Record<string, string> = preset ? { ...PRESETS[preset] } : {}
  base.name = projectName
  base.standards_package = options.packageSpec
  if (options.description !== undefined) base.description = options.description
  return base
}

async function runCopier(
  cwd: string,
  args: readonly string[],
  nonInteractive: boolean,
): Promise<void> {
  if (nonInteractive) {
    const run = await runProcess('copier', 'copier', args, cwd)
    if (run.exitCode !== 0) {
      throw new GateError(
        `copier copy failed with exit code ${run.exitCode}:\n${(run.stderr + run.stdout).trim()}`,
      )
    }
    return
  }
  const child = spawn('copier', args, { cwd, stdio: 'inherit' })
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
  if (code === null) throw new GateError(`copier was killed by ${signal ?? 'a signal'}.`)
  if (code !== 0) throw new GateError(`copier copy failed with exit code ${code}.`)
}

function formatCommand(command: string, args: readonly string[]): string {
  return [command].concat(args).join(' ')
}

function printSummary(targetDir: string, ran: readonly CommandRecord[], noInstall: boolean): void {
  const lines = [`Created project in ${targetDir}`, '', 'Commands run:']
    .concat(ran.map((entry) => `  - ${entry.command} (${entry.result})`))
    .concat(['', 'Next steps:', `  cd ${targetDir}`])
    .concat(noInstall ? ['  bun install'] : [])
    .concat(['  bun run check', '  git add . && git commit -m "Initial commit"'])
    .concat(
      existsSync(join(targetDir, 'lefthook.yml'))
        ? ['  lefthook install   # optional: enable local pre-commit and pre-push hooks']
        : [],
    )
  process.stdout.write(`${lines.join('\n')}\n`)
}
