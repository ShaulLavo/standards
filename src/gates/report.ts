import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { dirname, resolve } from 'node:path'
import { parseArgs as parseCliArgs } from 'node:util'
import { isRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { validateRepo } from '../merge/github.ts'
import {
  GATE_STATUS,
  MAX_COMMENT_CHARS,
  REPORT_STATUS,
  gateStatusFromExit,
  isReportOwnedComment,
  readReportDir,
  renderReport,
  writeGateRecord,
  type GateMetrics,
  type GateRecord,
  type GateStatus,
  type ReportStatus,
} from '../report.ts'
import { ingestReport, type IngestOutcome } from '../report-ingest.ts'
import {
  envProducerAttempt,
  envProducerJob,
  isCacheStatus,
  validateGateMetrics,
  type CacheStatus,
} from '../report-metrics.ts'
import { createTestTelemetryCollector, type TestTelemetryResult } from '../report-tests.ts'
import {
  collectEnvSecrets,
  createLogScanner,
  redactSecrets,
  scanLogFile,
  type LogScanResult,
  type LogScanner,
} from '../report-warnings.ts'

interface ReportOptions {
  readonly status: ReportStatus
  readonly dir?: string
  readonly summaryFile?: string
  readonly comment: boolean
  readonly repo?: string
  readonly pr?: number
  readonly sha?: string
  readonly runUrl?: string
  readonly marker: string
  readonly ingestUrl?: string
  readonly ingestAudience?: string
  readonly reportSource?: string
  readonly ingestToken?: string
  readonly baselineTimings?: string
}

interface PullRequestEvent {
  readonly pr?: number
  readonly sha?: string
  readonly baseRepo?: string
  readonly isFork: boolean
}

interface UpsertCommentInput {
  readonly apiUrl: string
  readonly repo: string
  readonly pr: number
  readonly expectedHeadSha: string
  readonly marker: string
  readonly body: string
  readonly token: string
}

const VALID_STATUSES = new Set<string>(['success', 'failure', 'cancelled'])
const MARKER_PATTERN = /^[a-z0-9._-]{1,64}$/
const PR_NUMBER = /^[1-9]\d*$/
const PR_EVENTS = new Set(['pull_request', 'pull_request_target'])
const NEXT_LINK_PATTERN = /<([^>]+)>;\s*rel="next"/
const MAX_COMMENT_PAGES = 50
const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_SERVER_URL = 'https://github.com'
const POST_EXIT_DRAIN_MS = 2_000
const USAGE =
  'usage: standards report --status <success|failure|cancelled> [--dir <path>] [--summary-file <path>] [--comment] [--repo <owner/repo>] [--pr <number>] [--sha <sha>] [--run-url <url>] [--marker <id>] [--baseline-timings <path>] [--ingest-url <url>] [--ingest-audience <aud>] [--report-source <id>] [--ingest-token <token>]'
const RECORD_USAGE =
  'usage: standards report record --gate <name> --status <pass|findings|failed> --summary <text> [--duration-ms <n>] [--exit-code <n>] [--details <md> | --details-file <path>] [--excerpt <text> | --excerpt-file <path>] [--log-file <path>] [--cache <hit|miss|partial>] [--metrics-json <json> | --metrics-file <path>] [--producer-job <job>] [--producer-attempt <n>] [--dir <path>]'
const RUN_USAGE =
  'usage: standards report run --gate <name> [--summary <text>] [--fail-on-warnings] [--cache <hit|miss|partial>] [--dir <path>] [--producer-job <job>] [--producer-attempt <n>] -- <command> [args...]'

/**
 * `standards report`: summarizes recorded gate results into a Markdown step summary and/or
 * sticky pull request comment, optionally ingests structured metrics, runs a wrapped command
 * via `standards report run`, or records a custom gate row via `standards report record`.
 */
export async function report(cwd: string, args: readonly string[]): Promise<number> {
  if (args[0] === 'run') return runReportedCommand(cwd, args.slice(1))
  if (args[0] === 'record') return recordCustomGate(cwd, args.slice(1))
  const options = parseArgs(args)
  const env = process.env
  const event = readPullRequestEvent(env)
  const dir = options.dir ?? nonEmpty(env.STANDARDS_REPORT_DIR)
  const summaryFile = options.summaryFile ?? nonEmpty(env.GITHUB_STEP_SUMMARY)
  const repo = options.repo ?? envRepo(env)
  const serverUrl = trimTrailingSlashes(nonEmpty(env.GITHUB_SERVER_URL) ?? DEFAULT_SERVER_URL)
  const runUrl = options.runUrl ?? defaultRunUrl(env)
  const pr = options.pr ?? event.pr
  const eventRepo = event.baseRepo ?? envRepo(env)
  const eventMatchesTarget =
    pr !== undefined &&
    pr === event.pr &&
    repo !== undefined &&
    eventRepo !== undefined &&
    repo.toLowerCase() === eventRepo.toLowerCase()
  const expectedHeadSha = options.sha ?? (eventMatchesTarget ? event.sha : undefined)
  const sha = expectedHeadSha ?? nonEmpty(env.GITHUB_SHA)

  const localBaselines =
    options.baselineTimings !== undefined
      ? readBaselineTimingsFile(cwd, options.baselineTimings)
      : undefined

  const loaded = readReportDir(dir)
  for (const problem of loaded.invalid) {
    process.stderr.write(`standards report: invalid record ${problem.file}: ${problem.reason}.\n`)
  }

  const ingestOutcome = await maybeIngestReport(options, loaded.gates, env)
  const baselineGateP50Ms =
    localBaselines ?? (ingestOutcome?.ok === true ? ingestOutcome.baselineGateP50Ms : undefined)

  const renderInput = {
    status: options.status,
    marker: options.marker,
    gates: loaded.gates,
    invalid: loaded.invalid,
    sha,
    repo,
    serverUrl,
    runUrl,
    baselineGateP50Ms,
    currentAttempt: envProducerAttempt(env),
  }
  const summaryMarkdown = renderReport(renderInput)

  if (summaryFile !== undefined) {
    mkdirSync(dirname(summaryFile), { recursive: true })
    appendFileSync(summaryFile, summaryMarkdown)
  }

  if (options.comment) {
    await maybeUpsertComment({
      env,
      event,
      repo,
      pr,
      expectedHeadSha,
      marker: options.marker,
      renderInput,
    })
  }

  return EXIT.pass
}

function readBaselineTimingsFile(cwd: string, filePath: string): Readonly<Record<string, number>> {
  const fullPath = resolve(cwd, filePath)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  } catch (error) {
    throw new GateError(
      `cannot read --baseline-timings ${fullPath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  if (!isRecord(parsed)) {
    throw new GateError(`invalid --baseline-timings ${fullPath}: expected a JSON object.`)
  }
  const out = Object.create(null) as Record<string, number>
  for (const [gate, value] of Object.entries(parsed)) {
    if (gate.trim() === '' || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new GateError(
        `invalid --baseline-timings entry "${gate}": expected a non-negative finite number.`,
      )
    }
    Object.defineProperty(out, gate, {
      value: Math.round(value),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return out
}

type ResolvedIngestOption =
  | { readonly kind: 'ok'; readonly value: string | undefined }
  | { readonly kind: 'blank'; readonly reason: string }

async function maybeIngestReport(
  options: ReportOptions,
  gates: readonly GateRecord[],
  env: NodeJS.ProcessEnv,
): Promise<IngestOutcome | undefined> {
  const ingestUrl = resolveIngestFlag(options.ingestUrl, env.STANDARDS_INGEST_URL, '--ingest-url')
  if (ingestUrl.kind === 'blank') {
    warnSkipIngest(ingestUrl.reason)
    return undefined
  }
  if (ingestUrl.value === undefined) return undefined

  const audience = resolveIngestFlag(
    options.ingestAudience,
    env.STANDARDS_INGEST_AUDIENCE,
    '--ingest-audience',
  )
  if (audience.kind === 'blank') {
    warnSkipIngest(audience.reason)
    return undefined
  }
  const reportSource = resolveIngestFlag(
    options.reportSource,
    env.STANDARDS_REPORT_SOURCE,
    '--report-source',
  )
  if (reportSource.kind === 'blank') {
    warnSkipIngest(reportSource.reason)
    return undefined
  }
  const token = resolveIngestFlag(options.ingestToken, undefined, '--ingest-token')
  if (token.kind === 'blank') {
    warnSkipIngest(token.reason)
    return undefined
  }

  return ingestReport({
    ingestUrl: ingestUrl.value,
    audience: audience.value,
    token: token.value,
    reportSource: reportSource.value ?? envProducerJob(env) ?? 'default',
    status: options.status,
    gates,
    env,
  })
}

function resolveIngestFlag(
  flagValue: string | undefined,
  envValue: string | undefined,
  flag: string,
): ResolvedIngestOption {
  if (flagValue !== undefined) {
    const trimmed = nonEmpty(flagValue)
    if (trimmed === undefined) return { kind: 'blank', reason: `blank ${flag}` }
    return { kind: 'ok', value: trimmed }
  }
  return { kind: 'ok', value: nonEmpty(envValue) }
}

function warnSkipIngest(reason: string): void {
  process.stderr.write(
    `standards report: warning: skipping metrics ingest (${reason}); continuing.\n`,
  )
}

interface MaybeCommentInput {
  readonly env: NodeJS.ProcessEnv
  readonly event: PullRequestEvent
  readonly repo: string | undefined
  readonly pr: number | undefined
  readonly expectedHeadSha: string | undefined
  readonly marker: string
  readonly renderInput: {
    readonly status: ReportStatus
    readonly marker: string
    readonly gates: readonly GateRecord[]
    readonly invalid: readonly { readonly file: string; readonly reason: string }[]
    readonly sha?: string
    readonly repo?: string
    readonly serverUrl?: string
    readonly runUrl?: string
    readonly baselineGateP50Ms?: Readonly<Record<string, number>>
    readonly currentAttempt?: number
  }
}

async function maybeUpsertComment(input: MaybeCommentInput): Promise<void> {
  if (input.pr === undefined) {
    process.stdout.write('standards report: skipping PR comment (not a pull request).\n')
    return
  }
  if (input.repo === undefined) {
    process.stdout.write('standards report: skipping PR comment (missing repository).\n')
    return
  }
  const token = nonEmpty(input.env.GITHUB_TOKEN)
  if (input.event.isFork || token === undefined) {
    process.stdout.write(
      'standards report: skipping PR comment: fork PR or missing GITHUB_TOKEN.\n',
    )
    return
  }
  if (input.expectedHeadSha === undefined) {
    process.stderr.write(
      `standards report: warning: skipping PR #${input.pr} comment (missing expected head SHA; pass --sha or run on a matching pull_request event); continuing.\n`,
    )
    return
  }
  const apiUrl = trimTrailingSlashes(nonEmpty(input.env.GITHUB_API_URL) ?? DEFAULT_API_URL)
  const commentMarkdown = renderReport({ ...input.renderInput, maxChars: MAX_COMMENT_CHARS })
  await upsertStickyComment({
    apiUrl,
    repo: input.repo,
    pr: input.pr,
    expectedHeadSha: input.expectedHeadSha,
    marker: input.marker,
    body: commentMarkdown,
    token,
  })
}

interface RunOptions {
  readonly gate: string
  readonly summary?: string
  readonly failOnWarnings: boolean
  readonly cache?: CacheStatus
  readonly dir?: string
  readonly producerJob?: string
  readonly producerAttempt?: number
  readonly command: string
  readonly commandArgs: readonly string[]
}

const RUN_PARSE_OPTIONS = {
  gate: { type: 'string' },
  summary: { type: 'string' },
  'fail-on-warnings': { type: 'boolean' },
  cache: { type: 'string' },
  dir: { type: 'string' },
  'producer-job': { type: 'string' },
  'producer-attempt': { type: 'string' },
} as const

interface SpawnOutcome {
  readonly kind: 'exited' | 'signaled' | 'spawn-error'
  readonly exitCode?: number
  readonly signal?: NodeJS.Signals
  readonly errorDetail?: string
  readonly scan?: LogScanResult
  readonly tests?: TestTelemetryResult
}

interface ResolvedRunOutcome {
  readonly returnCode: number
  readonly record: Omit<GateRecord, 'kind'>
  readonly stderrNote?: string
}

/**
 * Runs a wrapped command while streaming stdout/stderr live, extracting warnings/runtime errors
 * and a bounded failure excerpt, enforcing optional `--fail-on-warnings`, and recording the gate.
 */
export async function runReportedCommand(
  cwd: string,
  args: readonly string[],
  drainGraceMs = POST_EXIT_DRAIN_MS,
): Promise<number> {
  const options = parseRunArgs(args)
  const dir = options.dir ?? nonEmpty(process.env.STANDARDS_REPORT_DIR)
  const startedAt = Date.now()
  const spawnResult = await executeWrappedCommand(
    cwd,
    options.command,
    options.commandArgs,
    drainGraceMs,
  )
  const durationMs = Math.max(0, Date.now() - startedAt)
  const resolved = resolveRunOutcome(options, spawnResult, durationMs)
  if (resolved.stderrNote !== undefined) {
    safeWriteStderr(resolved.stderrNote)
  }
  if (dir !== undefined) {
    tryWriteRunRecord(dir, resolved.record)
  }
  return resolved.returnCode
}

function parseRunArgs(args: readonly string[]): RunOptions {
  const separator = args.indexOf('--')
  if (separator === -1) {
    throw new GateError(`missing "-- <command>": ${RUN_USAGE}.`)
  }
  const flagArgs = args.slice(0, separator)
  const commandSlice = args.slice(separator + 1)
  const [command, ...commandArgs] = commandSlice
  if (command === undefined || command.trim() === '') {
    throw new GateError(`missing command after "--": ${RUN_USAGE}.`)
  }
  const parsed = parseRunFlags(flagArgs)
  const gate = requireNonBlankWithUsage(parsed.gate, '--gate', RUN_USAGE)
  const summary = optionalNonBlankWithUsage(parsed.summary, '--summary', RUN_USAGE)
  const cache = parsed.cache !== undefined ? parseCacheArg(parsed.cache) : undefined
  const dir = optionalNonBlankWithUsage(parsed.dir, '--dir', RUN_USAGE)
  const producerJob = optionalNonBlankWithUsage(parsed['producer-job'], '--producer-job', RUN_USAGE)
  const producerAttempt =
    parsed['producer-attempt'] !== undefined
      ? parsePositiveInt(parsed['producer-attempt'], '--producer-attempt')
      : undefined
  return {
    gate,
    summary,
    failOnWarnings: parsed['fail-on-warnings'] === true,
    cache,
    dir,
    producerJob,
    producerAttempt,
    command,
    commandArgs,
  }
}

function parseRunFlags(args: readonly string[]): {
  readonly gate?: string
  readonly summary?: string
  readonly 'fail-on-warnings'?: boolean
  readonly cache?: string
  readonly dir?: string
  readonly 'producer-job'?: string
  readonly 'producer-attempt'?: string
} {
  let parsed: ReturnType<
    typeof parseCliArgs<{
      options: typeof RUN_PARSE_OPTIONS
      allowPositionals: false
      strict: true
      tokens: true
    }>
  >
  try {
    parsed = parseCliArgs({
      args: Array.from(args),
      options: RUN_PARSE_OPTIONS,
      allowPositionals: false,
      strict: true,
      tokens: true,
    })
  } catch (error) {
    throw new GateError(`${error instanceof Error ? error.message : String(error)}: ${RUN_USAGE}.`)
  }
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    markFlagSeen(seen, `--${token.name}`)
    if (token.name !== 'fail-on-warnings' && (token.value === undefined || token.value === '')) {
      throw new GateError(`--${token.name} needs a value.`)
    }
  }
  return parsed.values
}

function executeWrappedCommand(
  cwd: string,
  command: string,
  commandArgs: readonly string[],
  drainGraceMs: number,
): Promise<SpawnOutcome> {
  return new Promise((resolveRun) => {
    const testCollector = createTestTelemetryCollector()
    const scanner = createLogScanner({ subscribers: [testCollector] })
    let child: ChildProcess
    try {
      child = spawn(command, commandArgs, {
        cwd,
        stdio: ['inherit', 'pipe', 'pipe'],
        shell: false,
      })
    } catch (error) {
      resolveRun({
        kind: 'spawn-error',
        errorDetail: error instanceof Error ? error.message : String(error),
      })
      return
    }

    let settled = false
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let drainTimer: ReturnType<typeof setTimeout> | undefined

    const forwardSigint = () => forwardSignal(child, 'SIGINT')
    const forwardSigterm = () => forwardSignal(child, 'SIGTERM')
    process.on('SIGINT', forwardSigint)
    process.on('SIGTERM', forwardSigterm)

    const detachStdout = attachPipeStream(child.stdout, process.stdout, 'stdout', scanner)
    const detachStderr = attachPipeStream(child.stderr, process.stderr, 'stderr', scanner)

    const cleanup = () => {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer)
        drainTimer = undefined
      }
      process.off('SIGINT', forwardSigint)
      process.off('SIGTERM', forwardSigterm)
      detachStdout()
      detachStderr()
    }

    const finish = (outcome: SpawnOutcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolveRun(outcome)
    }

    child.once('error', (error: Error) => {
      finish({ kind: 'spawn-error', errorDetail: error.message })
    })

    child.once('exit', (code, signal) => {
      if (settled) return
      exitCode = code
      exitSignal = signal
      drainTimer = setTimeout(() => {
        scanner.markIncomplete('pipe drain timed out after child exit')
        child.stdout?.destroy()
        child.stderr?.destroy()
        const scan = scanner.finalize()
        finish(
          finalizeExitOutcome(
            exitCode,
            exitSignal,
            scan,
            testCollector.finalize(scan.scanIncompleteReason !== undefined),
          ),
        )
      }, drainGraceMs)
      drainTimer.unref()
    })

    child.once('close', (code, signal) => {
      const finalCode = code ?? exitCode
      const finalSignal = signal ?? exitSignal
      const scan = scanner.finalize()
      finish(
        finalizeExitOutcome(
          finalCode,
          finalSignal,
          scan,
          testCollector.finalize(scan.scanIncompleteReason !== undefined),
        ),
      )
    })
  })
}

function forwardSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    // Child already exited.
  }
}

const brokenPipeGuarded = new WeakSet<NodeJS.WritableStream>()

function guardBrokenPipe(stream: NodeJS.WritableStream): void {
  if (brokenPipeGuarded.has(stream)) return
  brokenPipeGuarded.add(stream)
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
    throw error
  })
}

function safeWriteStderr(text: string): void {
  guardBrokenPipe(process.stderr)
  try {
    process.stderr.write(text)
  } catch {
    // A closed stderr consumer should not replace the wrapped command's exit code.
  }
}

/** Streams child stdout/stderr to a destination while scanning and preserving backpressure. */
export function attachPipeStream(
  src: NodeJS.ReadableStream | null,
  dest: NodeJS.WritableStream,
  streamName: 'stdout' | 'stderr',
  scanner: LogScanner,
): () => void {
  guardBrokenPipe(dest)
  if (src === null) {
    scanner.endStream(streamName)
    return () => {}
  }
  let waitingDrain = false
  let destClosed = false
  let srcEnded = false
  const onDrain = () => {
    waitingDrain = false
    if (!srcEnded) src.resume()
  }
  const clearDrain = () => {
    if (!waitingDrain) return
    waitingDrain = false
    dest.off('drain', onDrain)
  }
  const onDestClosed = () => {
    destClosed = true
    clearDrain()
    if (!srcEnded) src.resume()
  }
  const onData = (chunk: Buffer | string) => {
    scanner.pushChunk(streamName, chunk)
    if (destClosed) return
    let ok = false
    try {
      ok = dest.write(chunk)
    } catch {
      onDestClosed()
      return
    }
    if (ok) return
    src.pause()
    if (!waitingDrain) {
      waitingDrain = true
      dest.once('drain', onDrain)
    }
  }
  const onEnd = () => {
    srcEnded = true
    clearDrain()
    scanner.endStream(streamName)
  }
  dest.on('error', onDestClosed)
  dest.once('close', onDestClosed)
  src.on('data', onData)
  src.once('end', onEnd)
  src.once('close', clearDrain)
  return () => {
    clearDrain()
    dest.off('error', onDestClosed)
    dest.off('close', onDestClosed)
    src.off('data', onData)
    src.off('end', onEnd)
    src.off('close', clearDrain)
  }
}

function finalizeExitOutcome(
  code: number | null,
  signal: NodeJS.Signals | null,
  scan: LogScanResult,
  tests: TestTelemetryResult,
): SpawnOutcome {
  if (code !== null) {
    return { kind: 'exited', exitCode: code, scan, tests }
  }
  return { kind: 'signaled', signal: signal ?? 'SIGTERM', scan, tests }
}

function signalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = osConstants.signals[signal]
  return typeof signalNumber === 'number' && signalNumber > 0 ? 128 + signalNumber : EXIT.failed
}

function resolveRunOutcome(
  options: RunOptions,
  spawnResult: SpawnOutcome,
  durationMs: number,
): ResolvedRunOutcome {
  const base = {
    gate: options.gate,
    durationMs,
    timestamp: Date.now(),
    producerJob: options.producerJob ?? envProducerJob(),
    producerAttempt: options.producerAttempt ?? envProducerAttempt(),
  }
  if (spawnResult.kind === 'spawn-error') {
    const secrets = collectEnvSecrets()
    const command = redactSecrets(options.command, secrets)
    const detail = redactSecrets(spawnResult.errorDetail ?? 'unknown error', secrets)
    return {
      returnCode: EXIT.failed,
      stderrNote: `standards report run: cannot spawn ${command}: ${detail}.\n`,
      record: {
        ...base,
        status: GATE_STATUS.failed,
        exitCode: EXIT.failed,
        summary: `failed to spawn ${command}: ${detail}`,
        excerpt: detail,
      },
    }
  }

  const scan = spawnResult.scan ?? { totalWarnings: 0, droppedOversizedLines: 0 }
  const testResult = spawnResult.tests
  const incomplete = scan.scanIncompleteReason
  const includeWarningsMetric = incomplete === undefined || scan.totalWarnings > 0
  const metrics = buildScannedMetrics(
    options.cache !== undefined ? { cache: options.cache } : undefined,
    scan,
    testResult,
    includeWarningsMetric,
  )
  if (testResult?.slowestOmittedDueToCap === true) {
    safeWriteStderr(
      `standards report run: note: omitted slowest test files for ${options.gate} (exceeded 2000 tracked files).\n`,
    )
  }
  const warningsFields = {
    ...(scan.totalWarnings > 0 && scan.warningsText !== undefined
      ? { warnings: scan.warningsText }
      : {}),
    ...(metrics !== undefined ? { metrics } : {}),
  }

  if (spawnResult.kind === 'signaled') {
    const sig = spawnResult.signal ?? 'SIGTERM'
    const code = signalExitCode(sig)
    return {
      returnCode: code,
      record: {
        ...base,
        status: GATE_STATUS.failed,
        exitCode: code,
        summary: `killed by ${sig}`,
        ...(scan.excerpt !== undefined ? { excerpt: scan.excerpt } : {}),
        ...warningsFields,
      },
    }
  }

  const exitCode = spawnResult.exitCode ?? EXIT.failed
  if (exitCode !== 0) {
    return {
      returnCode: exitCode,
      record: {
        ...base,
        status: gateStatusFromExit(exitCode),
        exitCode,
        summary: `failed (exit ${exitCode})`,
        ...(scan.excerpt !== undefined ? { excerpt: scan.excerpt } : {}),
        ...warningsFields,
      },
    }
  }

  if (options.failOnWarnings && scan.totalWarnings > 0) {
    const unit = scan.totalWarnings === 1 ? 'warning' : 'warnings'
    return {
      returnCode: EXIT.findings,
      stderrNote: `standards report run: ${options.gate} failed warning policy (${scan.totalWarnings} ${unit}).\n`,
      record: {
        ...base,
        status: GATE_STATUS.findings,
        exitCode: EXIT.findings,
        summary: options.summary ?? 'warnings denied',
        ...warningsFields,
      },
    }
  }

  if (options.failOnWarnings && incomplete !== undefined) {
    return {
      returnCode: EXIT.failed,
      stderrNote: `standards report run: ${options.gate} failed closed (incomplete warning scan: ${incomplete}).\n`,
      record: {
        ...base,
        status: GATE_STATUS.failed,
        exitCode: EXIT.failed,
        summary: `incomplete warning scan: ${incomplete}`,
      },
    }
  }

  return {
    returnCode: EXIT.pass,
    ...(incomplete !== undefined
      ? { stderrNote: `standards report run: warning: incomplete log scan (${incomplete}).\n` }
      : {}),
    record: {
      ...base,
      status: GATE_STATUS.pass,
      exitCode: EXIT.pass,
      summary: options.summary ?? 'passed',
      ...warningsFields,
    },
  }
}

function tryWriteRunRecord(dir: string, record: Omit<GateRecord, 'kind'>): void {
  try {
    writeGateRecord(dir, record)
  } catch (error) {
    const detail = redactSecrets(
      error instanceof Error ? error.message : String(error),
      collectEnvSecrets(),
    )
    safeWriteStderr(`standards report run: warning: could not write report record (${detail}).\n`)
  }
}

interface RecordOptions {
  readonly gate: string
  readonly status: GateStatus
  readonly summary: string
  readonly durationMs: number
  readonly exitCode: number
  readonly details?: string
  readonly detailsFile?: string
  readonly excerpt?: string
  readonly excerptFile?: string
  readonly logFile?: string
  readonly cache?: CacheStatus
  readonly metrics?: GateMetrics
  readonly metricsFile?: string
  readonly producerJob?: string
  readonly producerAttempt?: number
  readonly dir?: string
}

const RECORD_PARSE_OPTIONS = {
  gate: { type: 'string' },
  status: { type: 'string' },
  summary: { type: 'string' },
  'duration-ms': { type: 'string' },
  'exit-code': { type: 'string' },
  details: { type: 'string' },
  'details-file': { type: 'string' },
  excerpt: { type: 'string' },
  'excerpt-file': { type: 'string' },
  'log-file': { type: 'string' },
  cache: { type: 'string' },
  'metrics-json': { type: 'string' },
  'metrics-file': { type: 'string' },
  'producer-job': { type: 'string' },
  'producer-attempt': { type: 'string' },
  dir: { type: 'string' },
} as const

async function recordCustomGate(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseRecordArgs(args)
  const dir = options.dir ?? nonEmpty(process.env.STANDARDS_REPORT_DIR)
  if (dir === undefined) return EXIT.pass
  const details =
    options.detailsFile !== undefined
      ? readTextArgFile(cwd, options.detailsFile, '--details-file')
      : options.details
  let excerpt =
    options.excerptFile !== undefined
      ? readTextArgFile(cwd, options.excerptFile, '--excerpt-file')
      : options.excerpt
  let metrics =
    options.metricsFile !== undefined
      ? parseMetricsJson(
          readTextArgFile(cwd, options.metricsFile, '--metrics-file'),
          '--metrics-file',
        )
      : options.metrics
  if (options.cache !== undefined) {
    if (metrics?.cache !== undefined) {
      throw new GateError('pass either --cache or metrics.cache, not both.')
    }
    metrics = { ...metrics, cache: options.cache }
  }
  let warnings: string | undefined
  if (options.logFile !== undefined) {
    if (metrics?.warnings !== undefined) {
      throw new GateError('pass either --log-file or metrics.warnings, not both.')
    }
    const { scan, tests } = await scanRecordLogFile(cwd, options.logFile)
    if (scan.scanIncompleteReason !== undefined) {
      safeWriteStderr(
        `standards report record: warning: incomplete log scan (${scan.scanIncompleteReason}).\n`,
      )
    }
    if (tests.slowestOmittedDueToCap) {
      safeWriteStderr(
        `standards report record: note: omitted slowest test files for ${options.gate} (exceeded 2000 tracked files).\n`,
      )
    }
    const includeWarningsMetric = scan.scanIncompleteReason === undefined || scan.totalWarnings > 0
    metrics = buildScannedMetrics(metrics, scan, tests, includeWarningsMetric)
    if (scan.totalWarnings > 0) {
      warnings = scan.warningsText
    }
    if (options.status !== GATE_STATUS.pass && excerpt === undefined) {
      excerpt = scan.excerpt
    }
  }
  try {
    writeGateRecord(dir, {
      gate: options.gate,
      status: options.status,
      exitCode: options.exitCode,
      durationMs: options.durationMs,
      timestamp: Date.now(),
      summary: options.summary,
      excerpt,
      warnings,
      details,
      metrics,
      producerJob: options.producerJob ?? envProducerJob(),
      producerAttempt: options.producerAttempt ?? envProducerAttempt(),
    })
  } catch (error) {
    throw new GateError(
      `cannot write gate record to ${dir}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  return EXIT.pass
}

function buildScannedMetrics(
  existing: GateMetrics | undefined,
  scan: LogScanResult,
  testResult: TestTelemetryResult | undefined,
  includeWarnings: boolean,
): GateMetrics | undefined {
  const canDeriveInputs =
    existing?.inputs === undefined &&
    existing?.unit === undefined &&
    testResult?.derivedInputsCount !== undefined
  const resolvedCache = existing?.cache ?? scan.detectedCache ?? testResult?.detectedCache
  const merged: GateMetrics = {
    ...existing,
    ...(includeWarnings ? { warnings: scan.totalWarnings } : {}),
    ...(existing?.tests === undefined && testResult?.tests !== undefined
      ? { tests: testResult.tests }
      : {}),
    ...(resolvedCache !== undefined ? { cache: resolvedCache } : {}),
    ...(canDeriveInputs ? { inputs: testResult.derivedInputsCount, unit: 'tests' } : {}),
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

async function scanRecordLogFile(
  cwd: string,
  filePath: string,
): Promise<{ readonly scan: LogScanResult; readonly tests: TestTelemetryResult }> {
  const fullPath = resolve(cwd, filePath)
  const testCollector = createTestTelemetryCollector()
  try {
    const scan = await scanLogFile(fullPath, { subscribers: [testCollector] })
    return { scan, tests: testCollector.finalize(scan.scanIncompleteReason !== undefined) }
  } catch (error) {
    throw new GateError(
      `cannot read --log-file ${fullPath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
}

function parseRecordArgs(args: readonly string[]): RecordOptions {
  const values = runRecordParseArgs(args)
  const gate = requireNonBlank(values.gate, '--gate')
  const status = parseGateStatusArg(requireNonBlank(values.status, '--status'))
  const summary = requireNonBlank(values.summary, '--summary')
  const details = values.details
  const detailsFile = optionalNonBlank(values['details-file'], '--details-file')
  const excerpt = values.excerpt
  const excerptFile = optionalNonBlank(values['excerpt-file'], '--excerpt-file')
  const logFile = optionalNonBlank(values['log-file'], '--log-file')
  const cache = values.cache !== undefined ? parseCacheArg(values.cache) : undefined
  const metricsJson = optionalNonBlank(values['metrics-json'], '--metrics-json')
  const metricsFile = optionalNonBlank(values['metrics-file'], '--metrics-file')
  const producerJob = optionalNonBlank(values['producer-job'], '--producer-job')
  const producerAttempt =
    values['producer-attempt'] !== undefined
      ? parsePositiveInt(values['producer-attempt'], '--producer-attempt')
      : undefined
  const dir = optionalNonBlank(values.dir, '--dir')
  if (details !== undefined && detailsFile !== undefined) {
    throw new GateError('pass either --details or --details-file, not both.')
  }
  if (excerpt !== undefined && excerptFile !== undefined) {
    throw new GateError('pass either --excerpt or --excerpt-file, not both.')
  }
  if (metricsJson !== undefined && metricsFile !== undefined) {
    throw new GateError('pass either --metrics-json or --metrics-file, not both.')
  }
  const metrics =
    metricsJson !== undefined ? parseMetricsJson(metricsJson, '--metrics-json') : undefined
  if (logFile !== undefined && metrics?.warnings !== undefined) {
    throw new GateError('pass either --log-file or metrics.warnings, not both.')
  }
  if (cache !== undefined && metrics?.cache !== undefined) {
    throw new GateError('pass either --cache or metrics.cache, not both.')
  }
  return {
    gate,
    status,
    summary,
    durationMs:
      values['duration-ms'] !== undefined
        ? parseNonNegativeInt(values['duration-ms'], '--duration-ms')
        : 0,
    exitCode:
      values['exit-code'] !== undefined
        ? parseNonNegativeInt(values['exit-code'], '--exit-code')
        : defaultExitForStatus(status),
    details,
    detailsFile,
    excerpt,
    excerptFile,
    logFile,
    cache,
    metrics,
    metricsFile,
    producerJob,
    producerAttempt,
    dir,
  }
}

function runRecordParseArgs(args: readonly string[]): Record<string, string | undefined> {
  const parsed = parseRecordCli(args)
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    markFlagSeen(seen, `--${token.name}`)
    if (token.value === undefined || token.value === '') {
      throw new GateError(`--${token.name} needs a value.`)
    }
  }
  return parsed.values
}

function parseRecordCli(args: readonly string[]) {
  try {
    return parseCliArgs({
      args: Array.from(args),
      options: RECORD_PARSE_OPTIONS,
      allowPositionals: false,
      strict: true,
      tokens: true,
    })
  } catch (error) {
    throw new GateError(
      `${error instanceof Error ? error.message : String(error)}: ${RECORD_USAGE}.`,
    )
  }
}

function optionalNonBlank(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined
  return requireNonBlank(value, flag)
}

function optionalNonBlankWithUsage(
  value: string | undefined,
  flag: string,
  usage: string,
): string | undefined {
  if (value === undefined) return undefined
  return requireNonBlankWithUsage(value, flag, usage)
}

function requirePresent(value: string | undefined, flag: string, usage = RECORD_USAGE): string {
  if (value === undefined || value === '') throw new GateError(`missing ${flag}: ${usage}.`)
  return value
}

function requireNonBlank(value: string | undefined, flag: string): string {
  return requireNonBlankWithUsage(value, flag, RECORD_USAGE)
}

function requireNonBlankWithUsage(value: string | undefined, flag: string, usage: string): string {
  const text = requirePresent(value, flag, usage).trim()
  if (text === '') throw new GateError(`${flag} must not be blank.`)
  return text
}

function parseCacheArg(raw: string): CacheStatus {
  if (isCacheStatus(raw)) return raw
  throw new GateError(`invalid --cache "${raw}": expected hit, miss, or partial.`)
}

function parseGateStatusArg(raw: string): GateStatus {
  if (raw === GATE_STATUS.pass || raw === GATE_STATUS.findings || raw === GATE_STATUS.failed) {
    return raw
  }
  throw new GateError(`invalid --status "${raw}": expected pass, findings, or failed.`)
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed)) return parsed
  throw new GateError(`invalid ${flag} "${raw}": expected a non-negative integer.`)
}

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = PR_NUMBER.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed)) return parsed
  throw new GateError(`invalid ${flag} "${raw}": expected a positive integer.`)
}

function parseMetricsJson(raw: string, flag: string): GateMetrics {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new GateError(
      `invalid ${flag}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  const validated = validateGateMetrics(parsed, { rejectUnknownKeys: true })
  if (!validated.ok) {
    throw new GateError(`invalid ${flag}: ${validated.reason}.`)
  }
  return validated.value
}

function defaultExitForStatus(status: GateStatus): number {
  if (status === GATE_STATUS.pass) return 0
  if (status === GATE_STATUS.findings) return 1
  return 2
}

function readTextArgFile(cwd: string, filePath: string, flag: string): string {
  const fullPath = resolve(cwd, filePath)
  try {
    return readFileSync(fullPath, 'utf8')
  } catch (error) {
    throw new GateError(
      `cannot read ${flag} ${fullPath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
}

interface MutableOptions {
  status?: ReportStatus
  dir?: string
  summaryFile?: string
  comment: boolean
  repo?: string
  pr?: number
  sha?: string
  runUrl?: string
  marker?: string
  ingestUrl?: string
  ingestAudience?: string
  reportSource?: string
  ingestToken?: string
  baselineTimings?: string
}

const VALUE_FLAGS = new Set([
  '--status',
  '--dir',
  '--summary-file',
  '--repo',
  '--pr',
  '--sha',
  '--run-url',
  '--marker',
  '--baseline-timings',
  '--ingest-url',
  '--ingest-audience',
  '--report-source',
  '--ingest-token',
])

const INGEST_VALUE_FLAGS = new Set([
  '--ingest-url',
  '--ingest-audience',
  '--report-source',
  '--ingest-token',
])

function parseArgs(args: readonly string[]): ReportOptions {
  const parsed: MutableOptions = { comment: false }
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--comment') {
      markFlagSeen(seen, '--comment')
      parsed.comment = true
      continue
    }
    index += parseValueFlag(arg, args[index + 1], seen, parsed)
  }
  if (parsed.status === undefined) {
    throw new GateError(`missing --status: ${USAGE}.`)
  }
  return {
    status: parsed.status,
    dir: parsed.dir,
    summaryFile: parsed.summaryFile,
    comment: parsed.comment,
    repo: parsed.repo,
    pr: parsed.pr,
    sha: parsed.sha,
    runUrl: parsed.runUrl,
    marker: parsed.marker ?? 'check',
    ingestUrl: parsed.ingestUrl,
    ingestAudience: parsed.ingestAudience,
    reportSource: parsed.reportSource,
    ingestToken: parsed.ingestToken,
    baselineTimings: parsed.baselineTimings,
  }
}

function markFlagSeen(seen: Set<string>, flag: string): void {
  if (seen.has(flag)) throw new GateError(`duplicate ${flag} flag.`)
  seen.add(flag)
}

function parseValueFlag(
  arg: string,
  next: string | undefined,
  seen: Set<string>,
  target: MutableOptions,
): number {
  const eqIndex = arg.indexOf('=')
  const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex)
  if (!VALUE_FLAGS.has(flag)) {
    throw new GateError(`rejected argument ${arg}: ${USAGE}.`)
  }
  markFlagSeen(seen, flag)
  const value = eqIndex === -1 ? next : arg.slice(eqIndex + 1)
  if (value === undefined || (value === '' && !INGEST_VALUE_FLAGS.has(flag))) {
    throw new GateError(`${flag} needs a value.`)
  }
  assignFlag(flag, value, target)
  return eqIndex === -1 ? 1 : 0
}

function assignFlag(flag: string, value: string, target: MutableOptions): void {
  if (flag === '--status') {
    target.status = parseStatus(value)
    return
  }
  if (flag === '--marker') {
    target.marker = parseMarker(value)
    return
  }
  if (flag === '--pr') {
    target.pr = parsePrNumber(value)
    return
  }
  if (flag === '--repo') {
    target.repo = validateRepo(value)
    return
  }
  if (flag === '--dir') {
    target.dir = requireNonBlank(value, '--dir')
    return
  }
  if (flag === '--summary-file') {
    target.summaryFile = value
    return
  }
  if (flag === '--sha') {
    target.sha = requireNonBlank(value, '--sha')
    return
  }
  if (flag === '--run-url') {
    target.runUrl = value
    return
  }
  if (flag === '--ingest-url') {
    target.ingestUrl = value
    return
  }
  if (flag === '--ingest-audience') {
    target.ingestAudience = value
    return
  }
  if (flag === '--report-source') {
    target.reportSource = value
    return
  }
  if (flag === '--ingest-token') {
    target.ingestToken = value
    return
  }
  if (flag === '--baseline-timings') {
    target.baselineTimings = requireNonBlankWithUsage(value, '--baseline-timings', USAGE)
  }
}

function parseStatus(raw: string): ReportStatus {
  if (
    raw === REPORT_STATUS.success ||
    raw === REPORT_STATUS.failure ||
    raw === REPORT_STATUS.cancelled
  ) {
    return raw
  }
  throw new GateError(
    `invalid --status "${raw}": expected ${Array.from(VALID_STATUSES).join(', ')}.`,
  )
}

function parseMarker(raw: string): string {
  if (!MARKER_PATTERN.test(raw)) {
    throw new GateError('invalid --marker: must be 1-64 characters matching /^[a-z0-9._-]+$/.')
  }
  return raw
}

function parsePrNumber(raw: string): number {
  const parsed = PR_NUMBER.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed)) return parsed
  throw new GateError(`invalid --pr "${raw}": expected a positive integer.`)
}

function envRepo(env: NodeJS.ProcessEnv): string | undefined {
  const raw = nonEmpty(env.GITHUB_REPOSITORY)
  return raw === undefined ? undefined : validateRepo(raw)
}

function defaultRunUrl(env: NodeJS.ProcessEnv): string | undefined {
  const server = nonEmpty(env.GITHUB_SERVER_URL)
  const repo = nonEmpty(env.GITHUB_REPOSITORY)
  const runId = nonEmpty(env.GITHUB_RUN_ID)
  if (server === undefined || repo === undefined || runId === undefined) return undefined
  return `${trimTrailingSlashes(server)}/${repo}/actions/runs/${encodeURIComponent(runId)}`
}

function readPullRequestEvent(env: NodeJS.ProcessEnv): PullRequestEvent {
  const eventName = nonEmpty(env.GITHUB_EVENT_NAME)
  const eventPath = nonEmpty(env.GITHUB_EVENT_PATH)
  if (eventName === undefined || !PR_EVENTS.has(eventName) || eventPath === undefined) {
    return { isFork: false }
  }
  const payload = readJsonObjectQuietly(eventPath)
  if (payload === undefined) return { isFork: false }
  const pullRequest = isRecord(payload.pull_request) ? payload.pull_request : undefined
  if (pullRequest === undefined) return { isFork: false }
  const pr =
    typeof pullRequest.number === 'number' &&
    Number.isSafeInteger(pullRequest.number) &&
    pullRequest.number > 0
      ? pullRequest.number
      : undefined
  const head = isRecord(pullRequest.head) ? pullRequest.head : undefined
  const base = isRecord(pullRequest.base) ? pullRequest.base : undefined
  const sha = head !== undefined && typeof head.sha === 'string' ? nonEmpty(head.sha) : undefined
  const baseRepo = repoFullName(base?.repo)
  return { pr, sha, baseRepo, isFork: isForkPullRequest(head, base) }
}

function isForkPullRequest(
  head: Record<string, unknown> | undefined,
  base: Record<string, unknown> | undefined,
): boolean {
  if (head === undefined) return false
  if (head.repo === null) return true
  const headFull = repoFullName(head.repo)
  const baseFull = repoFullName(base?.repo)
  if (baseFull === undefined) return false
  return headFull !== baseFull
}

function repoFullName(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  return typeof value.full_name === 'string' && value.full_name !== '' ? value.full_name : undefined
}

function readJsonObjectQuietly(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

async function upsertStickyComment(input: UpsertCommentInput): Promise<void> {
  const headers = githubHeaders(input.token)
  try {
    const existing = await findStickyCommentId(input, headers)
    if (!existing.ok) {
      warnCommentApi(`failed to list comments on PR #${input.pr}`, existing.detail, input.token)
      return
    }
    const headCheck = await checkPullRequestHead(input, headers)
    if (!headCheck.shouldComment) return
    await writeStickyComment(input, headers, existing.id)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    warnCommentApi(`failed to update comment on PR #${input.pr}`, detail, input.token)
  }
}

async function checkPullRequestHead(
  input: UpsertCommentInput,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly shouldComment: boolean }> {
  const liveHead = await fetchPullRequestHeadSha(input, headers)
  if (!liveHead.ok) {
    warnCommentApi(`failed to verify current head of PR #${input.pr}`, liveHead.detail, input.token)
    return { shouldComment: false }
  }
  if (liveHead.sha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
    process.stdout.write(
      `standards report: skipping PR #${input.pr} comment (stale head ${input.expectedHeadSha.slice(0, 7)}; current PR head is ${liveHead.sha.slice(0, 7)}).\n`,
    )
    return { shouldComment: false }
  }
  return { shouldComment: true }
}

async function fetchPullRequestHeadSha(
  input: UpsertCommentInput,
  headers: Readonly<Record<string, string>>,
): Promise<
  { readonly ok: true; readonly sha: string } | { readonly ok: false; readonly detail: string }
> {
  const url = `${input.apiUrl}/repos/${input.repo}/pulls/${input.pr}`
  const response = await fetch(url, { method: 'GET', headers })
  if (!response.ok) {
    return { ok: false, detail: await describeHttpError(response) }
  }
  const payload: unknown = await response.json()
  const sha = readPullRequestHeadSha(payload)
  if (sha === undefined) {
    return {
      ok: false,
      detail: 'unexpected response from pull request endpoint (missing head.sha)',
    }
  }
  return { ok: true, sha }
}

function readPullRequestHeadSha(payload: unknown): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.head)) return undefined
  return typeof payload.head.sha === 'string' ? nonEmpty(payload.head.sha) : undefined
}

async function findStickyCommentId(
  input: UpsertCommentInput,
  headers: Readonly<Record<string, string>>,
): Promise<
  | { readonly ok: true; readonly id: number | undefined }
  | { readonly ok: false; readonly detail: string }
> {
  const expectedOrigin = new URL(input.apiUrl).origin
  const visited = new Set<string>()
  let nextUrl: string | undefined =
    `${input.apiUrl}/repos/${input.repo}/issues/${input.pr}/comments?per_page=100`
  let latestId: number | undefined

  for (let page = 0; page < MAX_COMMENT_PAGES && nextUrl !== undefined; page += 1) {
    if (visited.has(nextUrl)) break
    visited.add(nextUrl)
    const response = await fetch(nextUrl, { method: 'GET', headers })
    if (!response.ok) {
      return { ok: false, detail: await describeHttpError(response) }
    }
    const items: unknown = await response.json()
    if (!Array.isArray(items)) {
      return { ok: false, detail: 'unexpected non-array response from comments endpoint' }
    }
    latestId = matchCommentId(items, input.marker, latestId)
    nextUrl = nextPageUrl(response.headers.get('link'), expectedOrigin)
  }
  return { ok: true, id: latestId }
}

function matchCommentId(
  items: readonly unknown[],
  marker: string,
  current: number | undefined,
): number | undefined {
  let matched = current
  for (const item of items) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id)) continue
    if (isReportOwnedComment(item, marker)) matched = item.id
  }
  return matched
}

function nextPageUrl(linkHeader: string | null, expectedOrigin: string): string | undefined {
  if (!linkHeader) return undefined
  const match = NEXT_LINK_PATTERN.exec(linkHeader)
  const candidate = match?.[1]
  if (candidate === undefined) return undefined
  try {
    const parsed = new URL(candidate)
    return parsed.origin === expectedOrigin ? parsed.href : undefined
  } catch {
    return undefined
  }
}

async function writeStickyComment(
  input: UpsertCommentInput,
  headers: Readonly<Record<string, string>>,
  commentId: number | undefined,
): Promise<void> {
  const isUpdate = commentId !== undefined
  const url = isUpdate
    ? `${input.apiUrl}/repos/${input.repo}/issues/comments/${commentId}`
    : `${input.apiUrl}/repos/${input.repo}/issues/${input.pr}/comments`
  const response = await fetch(url, {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ body: input.body }),
  })
  if (!response.ok) {
    const action = isUpdate ? `update comment ${commentId}` : 'create comment'
    warnCommentApi(
      `failed to ${action} on PR #${input.pr}`,
      await describeHttpError(response),
      input.token,
    )
    return
  }
  const commentUrl = await readCommentUrl(response)
  const verb = isUpdate ? 'updated' : 'created'
  const fallback = isUpdate ? ` #${commentId}` : ''
  const suffix = commentUrl === undefined ? fallback : ` (${commentUrl})`
  process.stdout.write(`standards report: ${verb} PR #${input.pr} comment${suffix}.\n`)
}

function githubHeaders(token: string): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': '@shaulavo/standards',
    'x-github-api-version': '2022-11-28',
  }
}

async function describeHttpError(response: Response): Promise<string> {
  const status = `HTTP ${response.status}`
  try {
    const payload: unknown = await response.json()
    if (isRecord(payload) && typeof payload.message === 'string' && payload.message.trim() !== '') {
      return `${status}: ${payload.message.trim()}`
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  return status
}

async function readCommentUrl(response: Response): Promise<string | undefined> {
  try {
    const payload: unknown = await response.json()
    if (isRecord(payload) && typeof payload.html_url === 'string' && payload.html_url !== '') {
      return payload.html_url
    }
  } catch {
    // Ignore non-JSON bodies on success.
  }
  return undefined
}

function warnCommentApi(context: string, detail: string, token: string): void {
  const safeDetail = detail.replaceAll(token, '[REDACTED]')
  process.stderr.write(`standards report: warning: ${context} (${safeDetail}); continuing.\n`)
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '')
}
