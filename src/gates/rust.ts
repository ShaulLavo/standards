import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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

/**
 * `standards rust`: checks Rust formatting (`cargo fmt --all --check`), locked Clippy with
 * warnings and unreasoned `#[allow]` denied (`-D warnings -D clippy::allow_attributes_without_reason`),
 * and unused dependencies via pinned `cargo-machete` with offline metadata (`CARGO_NET_OFFLINE=true`).
 */
export async function rust(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseArgs(cwd, args)
  assertManifestExists(options.manifestPath)
  const manifestDir = dirname(options.manifestPath)

  const machete = await resolveMachete(options.macheteBin, cwd)
  try {
    await verifyMacheteVersion(machete.bin, cwd)
    const failures = await runRustChecks(cwd, options, manifestDir, machete.bin)
    return emitResult(options.targets.length, failures)
  } finally {
    if (machete.tempDir) rmSync(machete.tempDir, { recursive: true, force: true })
  }
}

async function runRustChecks(
  cwd: string,
  options: RustOptions,
  manifestDir: string,
  macheteBin: string,
): Promise<readonly SectionFailure[]> {
  const failures: SectionFailure[] = []
  const fmtFailure = await runRustfmt(cwd, options.manifestPath)
  if (fmtFailure) failures.push(fmtFailure)

  const clippyFailures = await runClippyTargets(cwd, options)
  failures.push(...clippyFailures)
  if (clippyFailures.length > 0) return failures

  // Locked Clippy validates Cargo.lock before cargo-machete runs offline metadata.
  const macheteFailure = await runMachete(macheteBin, manifestDir, cwd)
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

/** Extracts the version token from `cargo-machete --version` output (`0.9.2` or `cargo-machete 0.9.2`). */
export function parseMacheteVersion(stdout: string): string {
  const trimmed = stdout.trim()
  if (trimmed.startsWith('cargo-machete ')) return trimmed.slice('cargo-machete '.length).trim()
  return trimmed
}

async function runRustfmt(cwd: string, manifestPath: string): Promise<SectionFailure | undefined> {
  const run = await runProcess(
    'cargo fmt',
    'cargo',
    ['fmt', '--manifest-path', manifestPath, '--all', '--check'],
    cwd,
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
  cwd: string,
  options: RustOptions,
): Promise<readonly SectionFailure[]> {
  const failures: SectionFailure[] = []
  for (const target of options.targets) {
    const args = buildClippyArgs(options, target)
    const run = await runProcess('cargo clippy', 'cargo', args, cwd)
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

async function runMachete(
  bin: string,
  manifestDir: string,
  cwd: string,
): Promise<SectionFailure | undefined> {
  const env = { ...process.env, CARGO_NET_OFFLINE: 'true' }
  const run = await runProcess('cargo-machete', bin, ['--with-metadata', manifestDir], cwd, env)
  if (run.exitCode === 0) return undefined
  const output = combinedOutput(run)
  if (run.exitCode === 1) {
    return { label: `cargo-machete ${CARGO_MACHETE_VERSION}`, output }
  }
  throw new GateError(`cargo-machete failed with exit code ${run.exitCode}:\n${output}`)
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
  jobs: string | undefined
  macheteBin: string | undefined
}

/** Parses `standards rust` CLI flags. Exported for unit tests. */
export function parseArgs(cwd: string, args: readonly string[]): RustOptions {
  const flags: MutableRustFlags = {
    manifestPath: undefined,
    targets: [],
    packages: [],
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
  const targets: (string | undefined)[] = []
  for (const raw of rawTargets) {
    if (seen.has(raw)) throw new GateError(`duplicate --target "${raw}".`)
    seen.add(raw)
    targets.push(raw === 'host' ? undefined : raw)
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
