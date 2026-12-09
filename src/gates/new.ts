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
import { basename, dirname, join, resolve } from 'node:path'
import validateNpmPackageName from 'validate-npm-package-name'
import { compareSemver, parseSemver } from '../compatibility.ts'
import { STANDARDS_FILE, parseStandards } from '../config/standards.ts'
import { readRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { PACKAGE_VERSION, runProcess } from '../package.ts'
import { readValueFlag } from './flags.ts'

export const DEFAULT_TEMPLATE = 'https://github.com/ShaulLavo/standards.git'
const PINNED_COPIER = '9.19.1'
const MIN_COPIER = '9.6.0'
const MIN_RUST_STANDARDS_VERSION = '0.2.2'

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
  'go-library': {
    languages: '["go"]',
    surface: 'library',
    visibility: 'public',
    hooks: 'true',
    adopt_configs_only: 'false',
  },
  'rust-library': {
    languages: '["rust"]',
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
 * template, checks prerequisites and the `standards.json` minimum version, initializes Git, and
 * installs dependencies.
 */
export async function newProject(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseArgs(args)
  const templateSource = options.template ?? DEFAULT_TEMPLATE
  const vcsRef =
    options.vcsRef ?? (options.template === undefined ? `v${PACKAGE_VERSION}` : undefined)
  assertRustPresetSupported(options.preset, options.packageSpec, options.template, vcsRef)
  checkPrerequisites(cwd, options.preset)
  const targetDir = validateTargetDir(cwd, options.dir)
  const projectName = options.name ?? basename(targetDir)
  validatePackageName(projectName)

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
    await installDependencies(targetDir, ran)
  }

  printSummary(targetDir, ran, options.noInstall)
  return EXIT.pass
}

async function installDependencies(targetDir: string, ran: CommandRecord[]): Promise<void> {
  if (existsSync(join(targetDir, 'package.json'))) {
    if (!probeTool('bun', targetDir).ok) {
      throw new GateError(
        'bun is missing from PATH. Install Bun: curl -fsSL https://bun.sh/install | bash (or pass --no-install).',
      )
    }
    const install = await runProcess('bun', 'bun', ['install'], targetDir)
    if (install.exitCode !== 0) {
      throw new GateError(
        `bun install failed with exit code ${install.exitCode}:\n${(install.stderr + install.stdout).trim()}`,
      )
    }
    ran.push({ command: 'bun install', result: 'installed dependencies and wrote bun.lock' })
  }
  if (existsSync(join(targetDir, 'go.mod'))) {
    if (!probeTool('go', targetDir, ['version']).ok) {
      throw new GateError(
        'go is missing from PATH. Install Go from https://go.dev/dl/ or pass --no-install.',
      )
    }
    const tidy = await runProcess('go', 'go', ['mod', 'tidy'], targetDir)
    if (tidy.exitCode !== 0) {
      throw new GateError(
        `go mod tidy failed with exit code ${tidy.exitCode}:\n${(tidy.stderr + tidy.stdout).trim()}`,
      )
    }
    ran.push({ command: 'go mod tidy', result: 'downloaded Go dependencies and wrote go.sum' })
  }
  if (!existsSync(join(targetDir, 'Cargo.toml'))) return
  if (!probeTool('cargo', targetDir).ok) {
    throw new GateError(
      'cargo is missing from PATH. Install Rust from https://rustup.rs/ or pass --no-install.',
    )
  }
  const lock = await runProcess('cargo', 'cargo', ['generate-lockfile'], targetDir)
  if (lock.exitCode !== 0) {
    throw new GateError(
      `cargo generate-lockfile failed with exit code ${lock.exitCode}:\n${(lock.stderr + lock.stdout).trim()}`,
    )
  }
  ran.push({ command: 'cargo generate-lockfile', result: 'generated Cargo.lock' })
}

/** Validates an npm package name for a new package before rendering a template. */
function validatePackageName(name: string): void {
  const result = validateNpmPackageName(name)
  if (result.validForNewPackages) return
  const reasons = (result.errors ?? []).concat(result.warnings ?? [])
  throw new GateError(`invalid package name "${name}": ${reasons.join('; ')}.`)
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
  if (!existsSync(join(dir, 'package.json'))) return
  const manifestPath = join(dir, STANDARDS_FILE)
  if (!existsSync(manifestPath)) {
    throw new GateError(`rendered template is missing ${STANDARDS_FILE}.`)
  }
  // The staging directory is not a Git repository yet, so the staged file is validated directly.
  parseStandards(manifestPath, readRecord(manifestPath))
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
    const flag = readValueFlag(arg, args[index + 1], VALUE_FLAGS, {
      allowWhitespace: true,
      allowLeadingDash: true,
    })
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

function requireUnique(existing: string | undefined, flag: string, value: string): string {
  if (existing !== undefined) throw new GateError(`duplicate ${flag} flag.`)
  return value
}

function validatePreset(value: string): string {
  if (value in PRESETS) return value
  const valid = Object.keys(PRESETS).join(', ')
  throw new GateError(`unknown preset "${value}". Supported presets: ${valid}.`)
}

const RUST_SEMVER_SPEC =
  /^[\^~]?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function assertRustPresetSupported(
  preset: string | undefined,
  packageSpec: string,
  template: string | undefined,
  vcsRef: string | undefined,
): void {
  if (preset !== 'rust-library') return
  const required = parseSemver(MIN_RUST_STANDARDS_VERSION)
  if (!required) return
  if (!isRustCapablePackageSpec(packageSpec, required)) {
    throw new GateError(
      `preset "rust-library" requires @shaulavo/standards >= ${MIN_RUST_STANDARDS_VERSION} or a file:<tarball> spec (got "${packageSpec}"). Before ${MIN_RUST_STANDARDS_VERSION} is released, pass --package file:<tarball> --template <checkout> --vcs-ref HEAD.`,
    )
  }
  if (template !== undefined || vcsRef === undefined || !/^v\d+\.\d+\.\d+$/.test(vcsRef)) return
  const refVersion = parseSemver(vcsRef.slice(1))
  if (refVersion && compareSemver(refVersion, required) < 0) {
    throw new GateError(
      `preset "rust-library" requires a template ref >= v${MIN_RUST_STANDARDS_VERSION} (got "${vcsRef}"). Before ${MIN_RUST_STANDARDS_VERSION} is released, pass --package file:<tarball> --template <checkout> --vcs-ref HEAD.`,
    )
  }
}

function isRustCapablePackageSpec(
  packageSpec: string,
  required: NonNullable<ReturnType<typeof parseSemver>>,
): boolean {
  if (packageSpec.startsWith('file:') && packageSpec.length > 'file:'.length) return true
  if (!RUST_SEMVER_SPEC.test(packageSpec)) return false
  const parsed = parseSemver(packageSpec.replace(/^[\^~]/, ''))
  return parsed !== undefined && compareSemver(parsed, required) >= 0
}

function checkPrerequisites(cwd: string, preset: string | undefined): void {
  const problems: string[] = []
  const copierError = checkCopierPrerequisite(cwd)
  if (copierError) problems.push(copierError)
  if ((preset === 'ts-library' || preset === 'rust-library') && !probeTool('bun', cwd).ok) {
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
  versionArgs: readonly string[] = ['--version'],
): { readonly ok: boolean; readonly output: string } {
  const result = spawnSync(command, versionArgs, {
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
): Promise<string> {
  if (nonInteractive) {
    const run = await runProcess('copier', 'copier', args, cwd)
    if (run.exitCode !== 0) {
      throw new GateError(
        `copier copy failed with exit code ${run.exitCode}:\n${(run.stderr + run.stdout).trim()}`,
      )
    }
    return run.stderr + run.stdout
  }
  const child = spawn('copier', args, { cwd, stdio: 'inherit' })
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
  if (code === null) throw new GateError(`copier was killed by ${signal ?? 'a signal'}.`)
  if (code !== 0) throw new GateError(`copier copy failed with exit code ${code}.`)
  return ''
}

function formatCommand(command: string, args: readonly string[]): string {
  return [command].concat(args).join(' ')
}

function printSummary(targetDir: string, ran: readonly CommandRecord[], noInstall: boolean): void {
  const hasTs = existsSync(join(targetDir, 'package.json'))
  const hasGo = existsSync(join(targetDir, 'go.mod'))
  const hasRust = existsSync(join(targetDir, 'Cargo.toml'))
  const installSteps: string[] = []
  if (noInstall && hasTs) installSteps.push('  bun install')
  if (noInstall && hasGo) installSteps.push('  go mod tidy')
  if (noInstall && hasRust) installSteps.push('  cargo generate-lockfile')
  const checkCommand = hasTs ? '  bun run check' : '  ./scripts/check.sh'
  const lines = [`Created project in ${targetDir}`, '', 'Commands run:']
    .concat(ran.map((entry) => `  - ${entry.command} (${entry.result})`))
    .concat(['', 'Next steps:', `  cd ${targetDir}`])
    .concat(installSteps)
    .concat([checkCommand, '  git add . && git commit -m "Initial commit"'])
    .concat(
      existsSync(join(targetDir, 'lefthook.yml'))
        ? ['  lefthook install   # optional: enable local pre-commit and pre-push hooks']
        : [],
    )
  process.stdout.write(`${lines.join('\n')}\n`)
}
