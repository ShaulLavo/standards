import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { extractBinary, platformTool, verifiedArchive } from '../native-tool.ts'
import { runProcess, type ToolRun } from '../package.ts'
import { recordGateNote } from '../report.ts'
import { readValueFlag } from './flags.ts'
import { CARGO_MACHETE_VERSION } from './tools.ts'

const POSITIVE_INT = /^[1-9]\d*$/
const VALUE_FLAGS = new Set([
  '--manifest-path',
  '--target',
  '-p',
  '--package',
  '-j',
  '--jobs',
  '--machete-bin',
])
const CLIPPY_FLAGS = ['-D', 'warnings', '-D', 'clippy::allow_attributes_without_reason'] as const
const USAGE =
  'standards rust [--manifest-path <Cargo.toml>] [--target <host|triple>]... [-p|--package <spec>]... [-j|--jobs <n>] [--machete-bin <path>]'

interface RustOptions {
  readonly manifestPath: string
  readonly targets: readonly (string | undefined)[]
  readonly packages: readonly string[]
  readonly jobs: string | undefined
  readonly macheteBin: string | undefined
}

interface SectionFailure {
  readonly label: string
  readonly output: string
}

interface WorkspacePackageMetadata {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly manifestPath: string
}

/**
 * `standards rust`: checks Rust formatting (`cargo fmt --all --check`), locked Clippy with
 * warnings and unreasoned `#[allow]` denied (`-D warnings -D clippy::allow_attributes_without_reason`),
 * locked `cargo metadata --all-features` to resolve workspace members and ensure optional and
 * cross-platform lockfile crates are cached, and unused dependencies across the selected workspace
 * members via pinned `cargo-machete` with `CARGO_NET_OFFLINE=true`.
 */
export async function rust(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseArgs(cwd, args)
  assertManifestExists(options.manifestPath)
  const projectDir = dirname(options.manifestPath)

  const machete = await resolveMachete(options.macheteBin, cwd)
  try {
    await verifyMacheteVersion(machete.bin, projectDir)
    const failures = await runRustChecks(projectDir, options, machete.bin)
    return emitResult(options.targets.length, failures)
  } finally {
    if (machete.tempDir) rmSync(machete.tempDir, { recursive: true, force: true })
  }
}

async function runRustChecks(
  projectDir: string,
  options: RustOptions,
  macheteBin: string,
): Promise<readonly SectionFailure[]> {
  const failures: SectionFailure[] = []
  const fmtFailure = await runRustfmt(projectDir, options.manifestPath)
  if (fmtFailure) failures.push(fmtFailure)

  const clippyFailures = await runClippyTargets(projectDir, options)
  failures.push(...clippyFailures)
  if (clippyFailures.length > 0) return failures

  // Locked metadata resolves the exact workspace members and ensures cross-platform lockfile crates
  // are cached so offline cargo-machete analyzes every selected member without touching nested crates.
  const memberManifests = await resolveMemberManifests(projectDir, options)
  const macheteFailure = await runMachete(macheteBin, memberManifests, projectDir)
  if (macheteFailure) failures.push(macheteFailure)
  return failures
}

interface ResolvedMachete {
  readonly bin: string
  readonly tempDir: string | undefined
}

async function resolveMachete(
  explicitBin: string | undefined,
  cwd: string,
): Promise<ResolvedMachete> {
  const override = explicitBin ?? nonEmptyEnv(process.env.STANDARDS_CARGO_MACHETE_BIN)
  if (override !== undefined) {
    const bin =
      override.includes('/') || override.includes('\\') ? resolve(cwd, override) : override
    return { bin, tempDir: undefined }
  }
  const tool = platformTool('cargo-machete')
  const archive = await verifiedArchive(tool)
  const tempDir = mkdtempSync(join(tmpdir(), 'standards-cargo-machete-'))
  try {
    const bin = extractBinary(archive, tool, tempDir)
    return { bin, tempDir }
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true })
    throw error
  }
}

async function verifyMacheteVersion(bin: string, cwd: string): Promise<void> {
  const run = await runProcess('cargo-machete', bin, ['--version'], cwd)
  if (run.exitCode !== 0) {
    const detail = combinedOutput(run)
    throw new GateError(
      `cargo-machete --version failed with exit code ${run.exitCode}${detail ? `:\n${detail}` : '.'}`,
    )
  }
  const actual = parseMacheteVersion(run.stdout)
  if (actual !== CARGO_MACHETE_VERSION) {
    throw new GateError(
      `cargo-machete binary at ${bin} reported version "${actual || '<empty>'}", expected pinned version "${CARGO_MACHETE_VERSION}".`,
    )
  }
}

/** Extracts the version token from `cargo-machete --version` output (`0.10.1` or `cargo-machete 0.10.1`). */
export function parseMacheteVersion(stdout: string): string {
  const trimmed = stdout.trim()
  if (trimmed.startsWith('cargo-machete ')) return trimmed.slice('cargo-machete '.length).trim()
  return trimmed
}

async function runRustfmt(
  projectDir: string,
  manifestPath: string,
): Promise<SectionFailure | undefined> {
  const run = await runProcess(
    'cargo fmt',
    'cargo',
    ['fmt', '--manifest-path', manifestPath, '--all', '--check'],
    projectDir,
  )
  if (run.exitCode === 0) return undefined
  const output = combinedOutput(run)
  if (isMissingCargoSubcommand(output, 'fmt') || isMissingRustupComponent(output, 'rustfmt')) {
    throw new GateError(`cargo fmt is unavailable:\n${output}`)
  }
  if (run.exitCode === 1) {
    return { label: 'cargo fmt', output: output || 'rustfmt reported formatting differences.' }
  }
  throw new GateError(`cargo fmt failed with exit code ${run.exitCode}:\n${output}`)
}

async function runClippyTargets(
  projectDir: string,
  options: RustOptions,
): Promise<readonly SectionFailure[]> {
  const failures: SectionFailure[] = []
  for (const target of options.targets) {
    const args = buildClippyArgs(options, target)
    const run = await runProcess('cargo clippy', 'cargo', args, projectDir)
    if (run.exitCode === 0) continue
    const output = combinedOutput(run)
    if (isMissingCargoSubcommand(output, 'clippy') || isMissingRustupComponent(output, 'clippy')) {
      throw new GateError(`cargo clippy is unavailable:\n${output}`)
    }
    if (run.exitCode === 101) {
      const label = target ? `cargo clippy (${target})` : 'cargo clippy'
      failures.push({ label, output })
      continue
    }
    throw new GateError(`cargo clippy failed with exit code ${run.exitCode}:\n${output}`)
  }
  return failures
}

/** Builds the locked `cargo clippy` argument list for one target. Exported for unit tests. */
export function buildClippyArgs(options: RustOptions, target: string | undefined): string[] {
  const scope =
    options.packages.length > 0 ? options.packages.flatMap((pkg) => ['-p', pkg]) : ['--workspace']
  const targetArgs = target ? ['--target', target] : []
  const jobArgs = options.jobs ? ['-j', options.jobs] : []
  return ['clippy', '--locked', '--manifest-path', options.manifestPath].concat(
    scope,
    ['--all-targets', '--no-deps'],
    targetArgs,
    jobArgs,
    ['--'],
    CLIPPY_FLAGS,
  )
}

async function resolveMemberManifests(
  projectDir: string,
  options: RustOptions,
): Promise<readonly string[]> {
  // cargo-machete 0.10.1 runs `cargo metadata --all-features`, so prepare metadata with the same
  // feature scope before invoking machete offline.
  const run = await runProcess(
    'cargo metadata',
    'cargo',
    [
      'metadata',
      '--locked',
      '--all-features',
      '--format-version',
      '1',
      '--manifest-path',
      options.manifestPath,
    ],
    projectDir,
  )
  if (run.exitCode !== 0) {
    throw new GateError(
      `cargo metadata --locked --all-features failed with exit code ${run.exitCode}:\n${combinedOutput(run)}`,
    )
  }
  const members = parseWorkspaceMembers(run.stdout)
  const selected = await selectRequestedMembers(projectDir, options, members)
  const manifests = Array.from(new Set(selected.map((member) => member.manifestPath)))
  manifests.sort()
  if (manifests.length === 0) {
    throw new GateError(`cargo metadata found no workspace members for ${options.manifestPath}.`)
  }
  return manifests
}

function parseWorkspaceMembers(stdout: string): readonly WorkspacePackageMetadata[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new GateError('cargo metadata printed malformed JSON.')
  }
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.workspace_members) ||
    !Array.isArray(parsed.packages)
  ) {
    throw new GateError('cargo metadata output is missing workspace_members or packages.')
  }
  const memberIds = new Set(
    parsed.workspace_members.filter((entry): entry is string => typeof entry === 'string'),
  )
  const members: WorkspacePackageMetadata[] = []
  for (const pkg of parsed.packages) {
    const entry = readWorkspacePackage(pkg)
    if (entry && memberIds.has(entry.id)) members.push(entry)
  }
  return members
}

function readWorkspacePackage(value: unknown): WorkspacePackageMetadata | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.version !== 'string' ||
    typeof value.manifest_path !== 'string'
  ) {
    return undefined
  }
  return {
    id: value.id,
    name: value.name,
    version: value.version,
    manifestPath: value.manifest_path,
  }
}

async function selectRequestedMembers(
  projectDir: string,
  options: RustOptions,
  members: readonly WorkspacePackageMetadata[],
): Promise<readonly WorkspacePackageMetadata[]> {
  if (options.packages.length === 0) return members
  const firstTarget = options.targets[0]
  const targetArgs = firstTarget ? ['--target', firstTarget] : []
  const args = [
    'tree',
    '--locked',
    '--offline',
    '--manifest-path',
    options.manifestPath,
    '--depth',
    '0',
    '--prefix',
    'none',
    '--format',
    '{p}',
  ].concat(
    targetArgs,
    options.packages.flatMap((pkg) => ['-p', pkg]),
  )
  const run = await runProcess('cargo tree', 'cargo', args, projectDir)
  if (run.exitCode !== 0) {
    throw new GateError(`cargo tree could not resolve requested packages:\n${combinedOutput(run)}`)
  }
  const selectedLines = new Set(
    run.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  )
  const selected = members.filter((member) => {
    const dir = dirname(member.manifestPath)
    return (
      selectedLines.has(`${member.name} v${member.version} (${dir})`) ||
      selectedLines.has(`${member.name} v${member.version} (proc-macro) (${dir})`)
    )
  })
  if (selected.length === 0) {
    throw new GateError(
      `requested packages (${options.packages.join(', ')}) did not match any workspace member.`,
    )
  }
  return selected
}

async function runMachete(
  bin: string,
  memberManifests: readonly string[],
  projectDir: string,
): Promise<SectionFailure | undefined> {
  const env = { ...process.env, CARGO_NET_OFFLINE: 'true' }
  const args = ['--with-metadata'].concat(memberManifests)
  const run = await runProcess('cargo-machete', bin, args, projectDir, env)
  const output = combinedOutput(run)
  if (hasMacheteAnalysisError(run.stderr)) {
    throw new GateError(`cargo-machete could not complete analysis:\n${output}`)
  }
  if (run.exitCode === 0) return undefined
  if (run.exitCode === 1) {
    return { label: `cargo-machete ${CARGO_MACHETE_VERSION}`, output }
  }
  throw new GateError(`cargo-machete failed with exit code ${run.exitCode}:\n${output}`)
}

/** Detects per-manifest analysis errors that cargo-machete logs to stderr before exiting 0. */
export function hasMacheteAnalysisError(stderr: string): boolean {
  return (
    stderr.includes('error when handling ') ||
    stderr.includes('`cargo metadata` exited with an error') ||
    /^error:/m.test(stderr)
  )
}

function emitResult(targetCount: number, failures: readonly SectionFailure[]): number {
  const targetLabel = `${targetCount} target${targetCount === 1 ? '' : 's'}`
  if (failures.length === 0) {
    const summary = `cargo fmt, clippy (${targetLabel}), cargo-machete ${CARGO_MACHETE_VERSION}`
    recordGateNote({ summary })
    process.stdout.write(`standards rust: ${summary} passed.\n`)
    return EXIT.pass
  }
  const labels = failures.map((failure) => failure.label)
  const report = failures
    .map((failure) => `--- ${failure.label} ---\n${failure.output}`)
    .join('\n\n')
  const summary = `failed: ${labels.join(', ')}`
  recordGateNote({ summary, excerpt: report })
  process.stdout.write(`${report}\nstandards rust: ${summary}.\n`)
  return EXIT.findings
}

interface MutableRustFlags {
  manifestPath: string | undefined
  readonly targets: string[]
  readonly packages: string[]
  readonly seenPackages: Set<string>
  jobs: string | undefined
  macheteBin: string | undefined
}

/** Parses `standards rust` CLI flags. Exported for unit tests. */
export function parseArgs(cwd: string, args: readonly string[]): RustOptions {
  const flags: MutableRustFlags = {
    manifestPath: undefined,
    targets: [],
    packages: [],
    seenPackages: new Set(),
    jobs: undefined,
    macheteBin: undefined,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    const parsed = readValueFlag(arg, args[index + 1], VALUE_FLAGS)
    if (!parsed) {
      throw new GateError(`rejected argument ${arg}: usage: ${USAGE}`)
    }
    index += parsed.advance
    applyFlag(flags, parsed.name, parsed.value)
  }
  const targets = resolveTargets(flags.targets)
  return {
    manifestPath: resolve(cwd, flags.manifestPath ?? 'Cargo.toml'),
    targets,
    packages: flags.packages,
    jobs: flags.jobs,
    macheteBin: flags.macheteBin,
  }
}

function resolveTargets(rawTargets: readonly string[]): readonly (string | undefined)[] {
  if (rawTargets.length === 0) return [undefined]
  const seen = new Set<string>()
  const targets: string[] = []
  for (const raw of rawTargets) {
    const normalized = raw === 'host' ? 'host-tuple' : raw
    if (seen.has(normalized)) throw new GateError(`duplicate --target "${raw}".`)
    seen.add(normalized)
    targets.push(normalized)
  }
  return targets
}

function applyFlag(flags: MutableRustFlags, name: string, value: string): void {
  if (name === '--manifest-path') {
    if (flags.manifestPath !== undefined) throw new GateError('duplicate --manifest-path flag.')
    flags.manifestPath = value
    return
  }
  if (name === '--target') {
    flags.targets.push(value)
    return
  }
  if (name === '-p' || name === '--package') {
    if (flags.seenPackages.has(value)) throw new GateError(`duplicate --package "${value}".`)
    flags.seenPackages.add(value)
    flags.packages.push(value)
    return
  }
  if (name === '-j' || name === '--jobs') {
    if (flags.jobs !== undefined) throw new GateError('duplicate --jobs flag.')
    if (!POSITIVE_INT.test(value)) {
      throw new GateError(`invalid ${name} "${value}": expected a positive integer.`)
    }
    flags.jobs = value
    return
  }
  if (flags.macheteBin !== undefined) throw new GateError('duplicate --machete-bin flag.')
  flags.macheteBin = value
}

function assertManifestExists(manifestPath: string): void {
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new GateError(`Cargo manifest not found: ${manifestPath}.`)
  }
}

function combinedOutput(run: ToolRun): string {
  return [run.stdout.trim(), run.stderr.trim()].filter((part) => part.length > 0).join('\n')
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isMissingCargoSubcommand(output: string, subcommand: string): boolean {
  return (
    output.includes(`no such command: \`${subcommand}\``) ||
    output.includes(`no such subcommand: \`${subcommand}\``)
  )
}

function isMissingRustupComponent(output: string, component: string): boolean {
  return (
    output.includes(`'cargo-${component}' is not installed`) ||
    output.includes(`component '${component}'`)
  )
}
