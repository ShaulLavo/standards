/**
 * `standards codequality`: runs pinned cccc 1.10.2 with optional Git base comparison and
 * diff-anchored function matching.
 * Ported from waffle-computer/kernel (`scripts/codequality.ts`, commits `bae48ee` and `03b5e11`).
 */
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { stringify } from 'smol-toml'
import {
  summarizeBreakdowns,
  summarizeHotspots,
  type BreakdownGroup,
  type Breakdowns,
} from '../codequality/breakdown.ts'
import { summarizeChanges } from '../codequality/changes.ts'
import { readGitComparison, readLineMaps } from '../codequality/git.ts'
import {
  renderCodequalityDetails,
  renderCodequalityReport,
  renderCodequalitySummary,
  type Comparison,
} from '../codequality/render.ts'
import { mergeReports, type Report } from '../codequality/report.ts'
import {
  excludedFor,
  loadStandards,
  SECTION,
  section,
  type Standards,
} from '../config/standards.ts'
import { EXIT, GateError } from '../gate.ts'
import { excludeMatcher, type Excluded } from '../config/exclude.ts'
import { listRegularFiles } from '../files.ts'
import { extractBinary, platformTool, verifiedArchive } from '../native-tool.ts'
import {
  MAX_DETAILS_CHARS,
  MAX_DETAILS_LINES,
  recordGateNote,
  type ComplexityScopeKind,
  type ComplexitySnapshot,
} from '../report.ts'

const execute = promisify(execFile)
const MAX_BUFFER = 64 * 1024 * 1024
const TIMEOUT_MS = 60_000

const DEFAULT_LANGUAGES = ['es', 'rust', 'go']

// cccc's own scope: generated, vendored and minified code is not hand-written complexity.
/** Bytes of file names per cccc run: far below Linux's and macOS's argument limits. */
const ARGUMENT_BYTES = 128 * 1024

const BUILT_IN_EXCLUDE = [
  '**/dist/**',
  '**/build/**',
  '**/target/**',
  '**/.build/**',
  '**/.turbo/**',
  '**/.next/**',
  '**/.astro/**',
  '**/.wrangler/**',
  '**/coverage/**',
  '**/vendor/**',
  '**/third-party/**',
  '**/third_party/**',
  '**/upstream/**',
  '**/generated/**',
  '**/*.min.js',
  '**/*.min.mjs',
  '**/*.min.cjs',
]
// cccc settings a project may set; `exclude` comes from standards.json.
const CCCC_KEYS = new Set(['languages'])

const OWNED_KEYS: Readonly<Record<string, string>> = {
  exclude: 'list excluded paths in the top-level "exclude"',
}

const USAGE = `Usage: standards codequality [--base <git-ref>] [--json] [--report-dir <dir>]

Measures source complexity with pinned cccc from the standards.json directory, using its "codequality"
section; scores are advisory, analyzer/parse errors fail closed.
`

interface ParsedOptions {
  readonly base?: string
  readonly json: boolean
  readonly reportDir?: string
  readonly help: boolean
}

function parseCodequalityArgs(args: readonly string[]): ParsedOptions {
  try {
    const { values } = parseArgs({
      args: Array.from(args),
      options: {
        base: { type: 'string' },
        json: { type: 'boolean', default: false },
        'report-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    })
    return {
      base: values.base,
      json: Boolean(values.json),
      reportDir: values['report-dir'],
      help: Boolean(values.help),
    }
  } catch (error) {
    throw new GateError(error instanceof Error ? error.message : String(error))
  }
}

async function runCommand(
  binary: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execute(binary, Array.from(args), {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: TIMEOUT_MS,
    signal,
  })
}

function findExecutableOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

async function resolveAnalyzer(
  expectedVersion: string,
  cwd: string,
  tempDir: string,
  signal: AbortSignal,
): Promise<string> {
  const override = process.env.CCCC?.trim()
  let binary: string
  if (override) {
    const found = /[/\\]/.test(override) ? override : findExecutableOnPath(override)
    if (!found) {
      throw new GateError(`CCCC="${override}" was not found on PATH.`)
    }
    binary = resolve(found)
  } else {
    const tool = platformTool('cccc')
    const archive = await verifiedArchive(tool)
    binary = extractBinary(archive, tool, tempDir)
  }

  let versionOut: string
  try {
    const result = await runCommand(binary, ['--version'], cwd, signal)
    versionOut = result.stdout.trim()
  } catch (error) {
    throw new GateError(
      `failed to verify cccc ${expectedVersion}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (versionOut !== `cccc ${expectedVersion}`) {
    throw new GateError(`expected cccc ${expectedVersion}; received "${versionOut}".`)
  }
  return binary
}

/**
 * cccc's config from the `codequality` section over the default languages, with cccc's own exclusions.
 * The shared `exclude` list selects the files handed to cccc instead: cccc also matches each pattern
 * against the bare file name and doesn't extend a directory pattern to its contents.
 */
function ccccConfig(standards: Standards): string {
  const data = section(standards, SECTION.codequality, OWNED_KEYS)
  const unknown = Object.keys(data).find((key) => !CCCC_KEYS.has(key))
  if (unknown !== undefined)
    throw new GateError(
      `${standards.path}: "codequality.${unknown}" is not a cccc setting standards passes on (${Array.from(CCCC_KEYS).join(', ')}).`,
    )
  const config = Object.assign({ languages: DEFAULT_LANGUAGES }, data, {
    exclude: BUILT_IN_EXCLUDE,
  })
  return `${stringify(config)}\n`
}

async function scanDirectory(
  binary: string,
  directory: string,
  config: string,
  excluded: Excluded,
  signal: AbortSignal,
): Promise<Report> {
  const files = listRegularFiles(directory).filter((file) => !excluded(file))
  if (files.length === 0)
    throw new GateError(`the top-level "exclude" leaves no files to analyze in ${directory}.`)
  const outputs: string[] = []
  for (const chunk of argumentChunks(files)) {
    const { stdout, stderr } = await runCommand(
      binary,
      ['--config', config, '--no-cache', '--jobs', '4', '--'].concat(chunk),
      directory,
      signal,
    )
    // cccc can return success after skipping an unreadable file. Never publish that as a clean scan.
    if (stderr.trim()) throw new GateError(`incomplete code quality analysis:\n${stderr.trim()}`)
    outputs.push(stdout)
  }
  try {
    return mergeReports(outputs)
  } catch (error) {
    throw new GateError(error instanceof Error ? error.message : String(error))
  }
}

/** Splits `files` into argument lists well inside the operating system's limit for one process. */
function argumentChunks(files: readonly string[]): string[][] {
  const chunks: string[][] = [[]]
  let size = 0
  for (const file of files) {
    const last = chunks[chunks.length - 1] ?? []
    if (size + file.length + 1 > ARGUMENT_BYTES && last.length > 0) {
      chunks.push([file])
      size = file.length + 1
      continue
    }
    last.push(file)
    size += file.length + 1
  }
  return chunks
}

async function removeCheckout(root: string, checkout: string, temporary: string): Promise<void> {
  const signal = AbortSignal.timeout(30_000)
  const result = await runCommand('git', ['worktree', 'list', '--porcelain', '-z'], root, signal)
  if (result.stdout.split('\0').includes(`worktree ${checkout}`)) {
    await runCommand('git', ['worktree', 'remove', '--force', checkout], root, signal)
  }
  // If Git cannot remove its registration, retain the path for explicit recovery.
  await rm(temporary, { recursive: true, force: true })
}

async function compareBase<T>(
  binary: string,
  root: string,
  config: string,
  excluded: Excluded,
  mergeBase: string,
  signal: AbortSignal,
  inspect: (report: Report, checkout: string) => Promise<T>,
): Promise<{ readonly report: Report; readonly inspected: T }> {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'standards-codequality-base-')))
  const checkout = join(temporary, 'base')
  let result: { readonly report: Report; readonly inspected: T } | undefined
  const errors: string[] = []
  try {
    await runCommand(
      'git',
      ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', checkout, mergeBase],
      root,
      signal,
    )
    const report = await scanDirectory(binary, checkout, config, excluded, signal)
    result = { report, inspected: await inspect(report, checkout) }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  try {
    await removeCheckout(root, checkout, temporary)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    errors.push(`could not clean up code quality checkout ${checkout}: ${detail}`)
  }
  if (errors.length > 0) throw new GateError(errors.join('\n'))
  if (!result) throw new GateError('base analysis did not produce a report.')
  return result
}

async function saveReports(directory: string, json: string, markdown: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'codequality.json'), `${json}\n`)
  await writeFile(join(directory, 'codequality.md'), `${markdown}\n`)
}

function summarizeNote(version: string, current: Report, comparison?: Comparison): string {
  const { file_count, function_count, cognitive } = current.summary
  const tail = `max cognitive ${cognitive.max}, P95 ${cognitive.p95}`
  if (!comparison) {
    return `cccc ${version}: ${file_count} files, ${function_count} functions (${tail})`
  }
  const { files, matched, currentOnly, baseOnly } = comparison.changes
  return `cccc ${version}: ${files.length} changed paths (${matched.length} matched, ${currentOnly.length} current-only, ${baseOnly.length} base-only); ${tail}`
}

/** Runs `standards codequality` and returns 0 on valid advisory scan or throws GateError on failure. */
export async function codequality(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseCodequalityArgs(args)
  if (options.help) {
    process.stdout.write(USAGE)
    return EXIT.pass
  }
  if (options.base === '') throw new GateError('--base requires a Git revision.')

  const standards = loadStandards(cwd)

  const tool = platformTool('cccc')
  const stopped = new AbortController()
  const stop = () => stopped.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  const tempDir = await mkdtemp(join(tmpdir(), 'standards-codequality-'))
  try {
    return await executeCodequality(cwd, standards, options, tool.version, tempDir, stopped.signal)
  } catch (error) {
    if (error instanceof GateError) throw error
    throw new GateError(error instanceof Error ? error.message : String(error))
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function executeCodequality(
  cwd: string,
  standards: Standards,
  options: ParsedOptions,
  expectedVersion: string,
  tempDir: string,
  signal: AbortSignal,
): Promise<number> {
  const root = standards.root
  const git = async (gitArgs: readonly string[]) =>
    (await runCommand('git', ['--no-pager'].concat(gitArgs), root, signal)).stdout
  // Read the work tree before writing anything, since TMPDIR may sit inside it.
  const metadata =
    options.base !== undefined ? await readGitComparison(git, options.base) : undefined
  const binary = await resolveAnalyzer(expectedVersion, root, tempDir, signal)
  const config = join(tempDir, 'cccc.toml')
  await writeFile(config, ccccConfig(standards))
  const excluded = excludeMatcher(excludedFor(standards, SECTION.codequality))
  const current = await scanDirectory(binary, root, config, excluded, signal)

  let comparison: Comparison | undefined
  if (metadata !== undefined) {
    const readCurrent = (relPath: string) => readFile(join(root, relPath), 'utf8')
    const { report: base, inspected: files } = await compareBase(
      binary,
      root,
      config,
      excluded,
      metadata.mergeBase,
      signal,
      (report, checkout) => {
        const readBase = (relPath: string) => readFile(join(checkout, relPath), 'utf8')
        return readLineMaps(git, readBase, readCurrent, metadata, current, report)
      },
    )
    comparison = {
      base,
      changes: summarizeChanges(base, current, files),
      sources: metadata.sources,
    }
  }

  const currentBreakdowns = summarizeBreakdowns(current)
  const reportPayload = comparison
    ? {
        current,
        ...comparison,
        mergeBase: metadata?.mergeBase,
        breakdowns: {
          current: currentBreakdowns,
          base: summarizeBreakdowns(comparison.base),
        },
      }
    : current

  const json = JSON.stringify(reportPayload)
  if (options.reportDir !== undefined) {
    await saveReports(
      resolve(cwd, options.reportDir),
      json,
      renderCodequalityReport(current, comparison),
    )
  }

  recordGateNote({
    summary: summarizeNote(expectedVersion, current, comparison),
    details: renderCodequalityDetails(current, comparison, MAX_DETAILS_LINES, MAX_DETAILS_CHARS),
    metrics: {
      inputs: current.summary.file_count,
      unit: 'files',
      complexity: buildComplexitySnapshots(current, currentBreakdowns),
      hotspots: summarizeHotspots(current),
    },
  })
  const output = options.json ? json : renderCodequalitySummary(current, comparison)
  process.stdout.write(`${output}\n`)
  return EXIT.pass
}

function buildComplexitySnapshots(current: Report, breakdowns: Breakdowns): ComplexitySnapshot[] {
  const overall: ComplexitySnapshot = {
    scopeKind: 'overall',
    scopeName: 'all',
    files: current.summary.file_count,
    functions: current.summary.function_count,
    cognitiveMax: current.summary.cognitive.max,
    cognitiveMedian: current.summary.cognitive.median,
    cognitiveP95: current.summary.cognitive.p95,
    cyclomaticMax: current.summary.cyclomatic.max,
    cyclomaticMedian: current.summary.cyclomatic.median,
    cyclomaticP95: current.summary.cyclomatic.p95,
  }
  return [overall].concat(
    mapBreakdownSnapshots('area', breakdowns.areas),
    mapBreakdownSnapshots('language', breakdowns.languages),
    mapBreakdownSnapshots('module', breakdowns.modules),
  )
}

function mapBreakdownSnapshots(
  scopeKind: Exclude<ComplexityScopeKind, 'overall'>,
  groups: readonly BreakdownGroup[],
): ComplexitySnapshot[] {
  return groups.map((group) => ({
    scopeKind,
    scopeName: group.label,
    files: group.fileCount,
    functions: group.functionCount,
    cognitiveMax: group.cognitive.max,
    cognitiveMedian: group.cognitive.median,
    cognitiveP95: group.cognitive.p95,
    cyclomaticMax: group.cyclomatic.max,
    cyclomaticMedian: group.cyclomatic.median,
    cyclomaticP95: group.cyclomatic.p95,
  }))
}
