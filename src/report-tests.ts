import {
  MAX_SLOWEST_TEST_FILES,
  MAX_TEST_FILE_PATH_LEN,
  type CacheStatus,
  type SlowestTestFile,
  type TestMetrics,
} from './report-metrics.ts'
import type { CleanedLogLine, LogLineSubscriber, LogStreamName } from './report-warnings.ts'

export const MAX_TRACKED_TEST_FILES = 2_000
const MAX_TRACKED_SCOPES = 2_000

const SHELL_ECHO_PATTERN = /^(?:\$|\+|echo)\s/

const BUN_FILE_HEADER_PATTERN =
  /^(?:##\[group\]|::group::)?([^\s:]+[._](?:test|spec)\.[cm]?[jt]sx?):$/
const BUN_TEST_LINE_PATTERN = /^(?:\((?:pass|fail|skip|todo)\)|[✓✗])\s+.*\[([\d.]+)(ms|s)\]$/
const BUN_COUNT_LINE_PATTERN = /^\s+(\d+)\s+(pass|fail|skip|todo)$/
const BUN_RAN_LINE_PATTERN = /^Ran\s+(\d+)\s+tests?\s+across\s+\d+\s+files?\./

const VITEST_FILE_SUMMARY_PATTERN =
  /^\s*[✓×❯]\s+(?:\|[^|]+\|\s+)?([^\s>]+[._](?:test|spec)\.[cm]?[jt]sx?)\s+\(\d+(?:\s+tests?)?\).*?([\d.]+)(ms|s)$/
const VITEST_TEST_LINE_PATTERN =
  /^\s*[✓×❯]\s+(?:\S+\s+)?([^\s>]+[._](?:test|spec)\.[cm]?[jt]sx?)\s+>.*?\s([\d.]+)(ms|s)$/
const VITEST_TESTS_SUMMARY_PATTERN = /^\s*Tests\s+(.+?)\s+\((\d+)\)$/
const VITEST_SEGMENT_PATTERN = /^(\d+)\s+(passed|failed|skipped|todo|flaky|retried)$/

const PLAYWRIGHT_HEADER_PATTERN = /^Running\s+(\d+)\s+tests?\s+using\s+\d+\s+workers?$/
const PLAYWRIGHT_ROW_PATTERN =
  /^\s*[✓✘×°↻]\s+\d+\s+(?:\[[^\]]+\]\s+›\s+)?([^:\s]+):.*?\(([\d.]+)(ms|s|m)\)$/
const PLAYWRIGHT_SUMMARY_LINE_PATTERN =
  /^\s+(\d+)\s+(passed|failed|flaky|skipped|did not run|interrupted)(?:\s+\(([\d.]+)(ms|s|m|h)\))?$/

const CARGO_RUNNING_PATTERN = /^\s*Running\s+(?:unittests\s+)?([^\s(]+)\s+\([^)]*[/\\][^)]+\)\s*$/
const CARGO_DOCTEST_PATTERN = /^\s{3}Doc-tests\s+([A-Za-z_][A-Za-z0-9_-]*)\s*$/
const CARGO_RESULT_PATTERN =
  /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;\s+\d+\s+measured;\s+\d+\s+filtered out;\s+finished in\s+([\d.]+)s$/

const GO_OK_PKG_PATTERN =
  /^ok {2}\t(\S+)\t(?:(\d+(?:\.\d+)?)s|(\(cached\)))(?:\tcoverage: (?:\d+(?:\.\d+)?% of statements(?: in [^\t]+)?|\[no statements\]))?(?:\s?\[(?:no tests to run|no fuzz tests to fuzz|-fuzz matches more than one fuzz test, won't fuzz)\])?$/
const GO_FAIL_PKG_PATTERN = /^FAIL\t(\S+)\t(\d+(?:\.\d+)?)s$/
const GO_FAIL_UNTIMED_PKG_PATTERN = /^FAIL\t(\S+) \[(?:build|setup) failed\]$/
const GO_VERBOSE_TEST_PATTERN = /^--- (PASS|FAIL|SKIP):\s+\S+\s+\([\d.]+s\)$/

export interface TestTelemetryResult {
  readonly tests?: TestMetrics
  readonly derivedInputsCount?: number
  readonly slowestOmittedDueToCap: boolean
  readonly detectedCache?: CacheStatus
}

export interface TestTelemetryCollector extends LogLineSubscriber {
  finalize(scanIncomplete: boolean): TestTelemetryResult
}

interface BunPendingCounts {
  pass?: number
  fail?: number
  skip?: number
  todo?: number
}

interface PlaywrightPendingCounts {
  passed?: number
  failed?: number
  flaky?: number
  skipped?: number
  didNotRun?: number
  interrupted?: number
  hasAny: boolean
}

interface ScopeState {
  bunFile?: string
  bunPending: BunPendingCounts
  playwrightSeen: boolean
  playwrightPlannedTotal?: number
  playwrightPending: PlaywrightPendingCounts
  goVerboseSeen: boolean
  goVerbosePassed: number
  goVerboseFailed: number
  goVerboseSkipped: number
}

interface FileDurationEntry {
  readonly displayPath: string
  durationMs: number
  fromFileSummary: boolean
}

/**
 * Streaming test-runner telemetry collector for `bun test`, Vitest, Playwright, `cargo test`,
 * and `go test`. Keeps unknown counters distinct from zero, scopes multi-line state lazily by
 * `(stream, taskPrefix)`, keys file timing by `(stream, taskPrefix, fullPath)`, and omits
 * `slowest` if tracked files exceed 2,000.
 */
interface CargoSplitQueue {
  readonly targets: string[]
  readonly results: { readonly stream: LogStreamName; readonly durationMs: number }[]
  overflowed: boolean
}

export function createTestTelemetryCollector(): TestTelemetryCollector {
  const scopes = new Map<string, ScopeState>()
  const cargoCombinedTargets = new Map<string, string>()
  const cargoSplitQueues = new Map<string, CargoSplitQueue>()
  let queuedCargoSplitTargets = 0
  let queuedCargoSplitResults = 0
  const fileDurations = new Map<string, FileDurationEntry>()
  let slowestOmittedDueToCap = false

  let passed: number | undefined
  let failed: number | undefined
  let skipped: number | undefined
  let todo: number | undefined
  let retried: number | undefined
  let sawAnySummary = false
  let hasUnreconciledRunner = false
  let reconciledTotal = 0
  let goCachedPackages = 0
  let goUncachedPackages = 0

  function scopeKey(line: CleanedLogLine): string {
    return `${line.stream}\0${line.taskPrefix}`
  }

  function peekScope(line: CleanedLogLine): ScopeState | undefined {
    return scopes.get(scopeKey(line))
  }

  function ensureScope(line: CleanedLogLine): ScopeState | undefined {
    const key = scopeKey(line)
    const existing = scopes.get(key)
    if (existing !== undefined) return existing
    if (scopes.size >= MAX_TRACKED_SCOPES) {
      hasUnreconciledRunner = true
      slowestOmittedDueToCap = true
      return undefined
    }
    const created: ScopeState = {
      bunPending: {},
      playwrightSeen: false,
      playwrightPending: { hasAny: false },
      goVerboseSeen: false,
      goVerbosePassed: 0,
      goVerboseFailed: 0,
      goVerboseSkipped: 0,
    }
    scopes.set(key, created)
    return created
  }

  function pruneIfIdle(key: string, scope: ScopeState): void {
    if (!isScopeIdle(scope)) return
    scopes.delete(key)
  }

  function addCount(current: number | undefined, delta: number): number {
    return (current ?? 0) + delta
  }

  function recordFileDuration(
    stream: LogStreamName,
    taskPrefix: string,
    rawPath: string,
    durationMs: number,
    fromFileSummary: boolean,
  ): void {
    const cleanPath = rawPath.trim()
    if (cleanPath === '') return
    const key = `${stream}\0${taskPrefix}\0${cleanPath}`
    const existing = fileDurations.get(key)
    if (existing !== undefined) {
      if (fromFileSummary && !existing.fromFileSummary) {
        existing.durationMs = durationMs
        existing.fromFileSummary = true
        return
      }
      if (!fromFileSummary && existing.fromFileSummary) return
      existing.durationMs += durationMs
      return
    }
    if (fileDurations.size >= MAX_TRACKED_TEST_FILES) {
      slowestOmittedDueToCap = true
      return
    }
    fileDurations.set(key, {
      displayPath: formatDisplayPath(taskPrefix, cleanPath),
      durationMs,
      fromFileSummary,
    })
  }

  function commitPlaywrightPending(scope: ScopeState): void {
    const pending = scope.playwrightPending
    const planned = scope.playwrightPlannedTotal
    if (!pending.hasAny) {
      if (planned !== undefined && planned > 0) {
        hasUnreconciledRunner = true
      }
      scope.playwrightPlannedTotal = undefined
      scope.playwrightSeen = false
      return
    }
    sawAnySummary = true
    const pPassed = pending.passed ?? 0
    const pFailed = pending.failed ?? 0
    const pSkipped = pending.skipped ?? 0
    const pFlaky = pending.flaky ?? 0
    const pDidNotRun = pending.didNotRun ?? 0
    const pInterrupted = pending.interrupted ?? 0
    const observed = pPassed + pFailed + pSkipped + pFlaky
    passed = addCount(passed, pPassed)
    failed = addCount(failed, pFailed)
    skipped = addCount(skipped, pSkipped)
    retried = addCount(retried, pFlaky)
    // Playwright counts flaky tests separately from passed.
    reconciledTotal += observed
    const plannedMismatch = planned !== undefined && observed !== planned
    if (pDidNotRun > 0 || pInterrupted > 0 || plannedMismatch) {
      hasUnreconciledRunner = true
    }
    scope.playwrightPending = { hasAny: false }
    scope.playwrightPlannedTotal = undefined
    scope.playwrightSeen = false
  }

  function commitGoVerbose(scope: ScopeState, reconciled: boolean): void {
    if (!scope.goVerboseSeen) return
    sawAnySummary = true
    passed = addCount(passed, scope.goVerbosePassed)
    failed = addCount(failed, scope.goVerboseFailed)
    skipped = addCount(skipped, scope.goVerboseSkipped)
    if (reconciled) {
      reconciledTotal += scope.goVerbosePassed + scope.goVerboseFailed + scope.goVerboseSkipped
    } else {
      hasUnreconciledRunner = true
    }
    scope.goVerboseSeen = false
    scope.goVerbosePassed = 0
    scope.goVerboseFailed = 0
    scope.goVerboseSkipped = 0
  }

  function handleBunLine(line: CleanedLogLine): boolean {
    const { stream, matchLine, taskPrefix } = line
    if (matchLine === '##[endgroup]' || matchLine === '::endgroup::') {
      const scope = peekScope(line)
      if (scope !== undefined) {
        scope.bunFile = undefined
        pruneIfIdle(scopeKey(line), scope)
      }
      return true
    }
    const header = BUN_FILE_HEADER_PATTERN.exec(matchLine)
    if (header?.[1] !== undefined) {
      const scope = ensureScope(line)
      if (scope !== undefined) scope.bunFile = header[1]
      return true
    }
    const testRow = BUN_TEST_LINE_PATTERN.exec(matchLine)
    if (testRow !== null) {
      const scope = peekScope(line)
      if (scope?.bunFile === undefined) return false
      const ms = parseDurationToMs(testRow[1], testRow[2])
      if (ms !== undefined) recordFileDuration(stream, taskPrefix, scope.bunFile, ms, false)
      return true
    }
    const countMatch = BUN_COUNT_LINE_PATTERN.exec(matchLine)
    if (countMatch !== null) {
      const scope = ensureScope(line)
      if (scope !== undefined) applyBunCount(scope.bunPending, countMatch[2], Number(countMatch[1]))
      return true
    }
    const ranMatch = BUN_RAN_LINE_PATTERN.exec(matchLine)
    if (ranMatch === null) return false
    commitBunRun(line, Number(ranMatch[1]))
    return true
  }

  function commitBunRun(line: CleanedLogLine, ranTotal: number): void {
    const scope = peekScope(line)
    const pending = scope?.bunPending
    const bPass = pending?.pass ?? 0
    const bFail = pending?.fail ?? 0
    const bSkip = pending?.skip ?? 0
    const bTodo = pending?.todo ?? 0
    if (scope !== undefined) {
      scope.bunPending = {}
      scope.bunFile = undefined
      pruneIfIdle(scopeKey(line), scope)
    }
    sawAnySummary = true
    passed = addCount(passed, bPass)
    failed = addCount(failed, bFail)
    skipped = addCount(skipped, bSkip)
    todo = addCount(todo, bTodo)
    reconciledTotal += bPass + bFail + bSkip + bTodo
    if (bPass + bFail + bSkip + bTodo !== ranTotal) {
      hasUnreconciledRunner = true
    }
  }

  function handleVitestLine(line: CleanedLogLine): boolean {
    const { stream, matchLine, taskPrefix } = line
    const fileRow = VITEST_FILE_SUMMARY_PATTERN.exec(matchLine)
    if (fileRow?.[1] !== undefined) {
      const ms = parseDurationToMs(fileRow[2], fileRow[3])
      if (ms !== undefined) recordFileDuration(stream, taskPrefix, fileRow[1], ms, true)
      return true
    }
    const testRow = VITEST_TEST_LINE_PATTERN.exec(matchLine)
    if (testRow?.[1] !== undefined) {
      const ms = parseDurationToMs(testRow[2], testRow[3])
      if (ms !== undefined) recordFileDuration(stream, taskPrefix, testRow[1], ms, false)
      return true
    }
    const summary = VITEST_TESTS_SUMMARY_PATTERN.exec(matchLine)
    if (summary?.[1] === undefined || summary[2] === undefined) return false
    return commitVitestSummary(summary[1], Number(summary[2]))
  }

  function commitVitestSummary(rawSegments: string, expectedTotal: number): boolean {
    const segments = rawSegments.split('|').map((part) => part.trim())
    let vPass = 0
    let vFail = 0
    let vSkip = 0
    let vTodo = 0
    let vRetried: number | undefined
    let matchedSegment = false
    for (const seg of segments) {
      const parsed = VITEST_SEGMENT_PATTERN.exec(seg)
      if (parsed === null) continue
      matchedSegment = true
      const n = Number(parsed[1])
      const label = parsed[2]
      if (label === 'passed') vPass += n
      if (label === 'failed') vFail += n
      if (label === 'skipped') vSkip += n
      if (label === 'todo') vTodo += n
      if (label === 'flaky' || label === 'retried') vRetried = (vRetried ?? 0) + n
    }
    if (!matchedSegment) return false
    sawAnySummary = true
    passed = addCount(passed, vPass)
    failed = addCount(failed, vFail)
    skipped = addCount(skipped, vSkip)
    todo = addCount(todo, vTodo)
    if (vRetried !== undefined) retried = addCount(retried, vRetried)
    reconciledTotal += vPass + vFail + vSkip + vTodo
    if (vPass + vFail + vSkip + vTodo !== expectedTotal) {
      hasUnreconciledRunner = true
    }
    return true
  }

  function startPlaywrightRun(line: CleanedLogLine, plannedTotal: number): void {
    const scope = ensureScope(line)
    if (scope === undefined) return
    if (hasPendingPlaywrightState(scope)) commitPlaywrightPending(scope)
    scope.playwrightSeen = true
    scope.playwrightPlannedTotal = plannedTotal
  }

  function handlePlaywrightLine(line: CleanedLogLine): boolean {
    const { stream, matchLine, taskPrefix } = line
    const header = PLAYWRIGHT_HEADER_PATTERN.exec(matchLine)
    if (header?.[1] !== undefined) {
      startPlaywrightRun(line, Number(header[1]))
      return true
    }
    const row = PLAYWRIGHT_ROW_PATTERN.exec(matchLine)
    if (row?.[1] !== undefined) {
      const scope = ensureScope(line)
      if (scope !== undefined) scope.playwrightSeen = true
      const ms = parseDurationToMs(row[2], row[3])
      if (ms !== undefined) recordFileDuration(stream, taskPrefix, row[1], ms, false)
      return true
    }
    const summary = PLAYWRIGHT_SUMMARY_LINE_PATTERN.exec(matchLine)
    if (summary === null) return false
    const scope = ensureScope(line)
    if (scope === undefined) return true
    applyPlaywrightCount(scope.playwrightPending, summary[2], Number(summary[1]))
    if (summary[3] !== undefined) {
      commitPlaywrightPending(scope)
      pruneIfIdle(scopeKey(line), scope)
    }
    return true
  }

  function getOrCreateCargoSplitQueue(taskPrefix: string): CargoSplitQueue | undefined {
    const existing = cargoSplitQueues.get(taskPrefix)
    if (existing !== undefined) return existing
    if (cargoSplitQueues.size >= MAX_TRACKED_SCOPES) {
      return undefined
    }
    const created: CargoSplitQueue = { targets: [], results: [], overflowed: false }
    cargoSplitQueues.set(taskPrefix, created)
    return created
  }

  function recordCargoTarget(stream: LogStreamName, taskPrefix: string, target: string): void {
    if (stream === 'combined') {
      if (
        !cargoCombinedTargets.has(taskPrefix) &&
        cargoCombinedTargets.size >= MAX_TRACKED_SCOPES
      ) {
        return
      }
      // Chronological log: a new heading ends any prior unmatched (e.g. harness = false) target.
      cargoCombinedTargets.set(taskPrefix, target)
      return
    }
    const queue = getOrCreateCargoSplitQueue(taskPrefix)
    if (queue === undefined || queue.overflowed) return
    if (queuedCargoSplitTargets >= MAX_TRACKED_TEST_FILES) {
      queue.overflowed = true
      return
    }
    queue.targets.push(target)
    queuedCargoSplitTargets += 1
  }

  function recordCargoResult(stream: LogStreamName, taskPrefix: string, durationMs: number): void {
    if (stream === 'combined') {
      const target = cargoCombinedTargets.get(taskPrefix)
      if (target !== undefined) {
        recordFileDuration(stream, taskPrefix, target, durationMs, true)
        cargoCombinedTargets.delete(taskPrefix)
      }
      return
    }
    const queue = getOrCreateCargoSplitQueue(taskPrefix)
    if (queue === undefined || queue.overflowed) return
    if (queuedCargoSplitResults >= MAX_TRACKED_TEST_FILES) {
      queue.overflowed = true
      return
    }
    queue.results.push({ stream, durationMs })
    queuedCargoSplitResults += 1
  }

  function pairCargoSplitQueue(taskPrefix: string, queue: CargoSplitQueue): void {
    // On split stdout/stderr pipes, only pair timings when heading and result counts match 1:1;
    // otherwise a harness = false target makes pairing ambiguous and timings are omitted.
    if (queue.overflowed || queue.targets.length !== queue.results.length) return
    for (let i = 0; i < queue.targets.length; i += 1) {
      const target = queue.targets[i]
      const result = queue.results[i]
      if (target !== undefined && result !== undefined) {
        recordFileDuration(result.stream, taskPrefix, target, result.durationMs, true)
      }
    }
  }

  function finalizeCargoSplitQueues(): void {
    for (const [taskPrefix, queue] of cargoSplitQueues) {
      pairCargoSplitQueue(taskPrefix, queue)
    }
    cargoSplitQueues.clear()
    queuedCargoSplitTargets = 0
    queuedCargoSplitResults = 0
    cargoCombinedTargets.clear()
  }

  function handleCargoLine(line: CleanedLogLine): boolean {
    const { stream, matchLine, taskPrefix } = line
    const running = CARGO_RUNNING_PATTERN.exec(matchLine)
    if (running?.[1] !== undefined) {
      recordCargoTarget(stream, taskPrefix, running[1])
      return true
    }
    const docTest = CARGO_DOCTEST_PATTERN.exec(matchLine)
    if (docTest?.[1] !== undefined) {
      recordCargoTarget(stream, taskPrefix, `doc-tests:${docTest[1]}`)
      return true
    }
    const result = CARGO_RESULT_PATTERN.exec(matchLine)
    if (result === null) return false
    const cPass = Number(result[1])
    const cFail = Number(result[2])
    const cIgnored = Number(result[3])
    const ms = parseDurationToMs(result[4], 's')
    sawAnySummary = true
    passed = addCount(passed, cPass)
    failed = addCount(failed, cFail)
    skipped = addCount(skipped, cIgnored)
    reconciledTotal += cPass + cFail + cIgnored
    if (ms !== undefined) {
      recordCargoResult(stream, taskPrefix, ms)
    }
    return true
  }

  function handleGoLine(line: CleanedLogLine): boolean {
    const { stream, matchLine, taskPrefix } = line
    const verbose = GO_VERBOSE_TEST_PATTERN.exec(matchLine)
    if (verbose !== null) {
      const scope = ensureScope(line)
      if (scope === undefined) return true
      scope.goVerboseSeen = true
      if (verbose[1] === 'PASS') scope.goVerbosePassed += 1
      if (verbose[1] === 'FAIL') scope.goVerboseFailed += 1
      if (verbose[1] === 'SKIP') scope.goVerboseSkipped += 1
      return true
    }
    const pkg = parseGoPackageLine(matchLine)
    if (pkg === undefined) return false
    if (pkg.cached) {
      goCachedPackages += 1
    } else {
      goUncachedPackages += 1
      const ms = parseDurationToMs(pkg.durationSeconds, 's')
      if (ms !== undefined) recordFileDuration(stream, taskPrefix, pkg.pkg, ms, true)
    }
    const scope = peekScope(line)
    if (scope !== undefined) {
      commitGoVerbose(scope, true)
      pruneIfIdle(scopeKey(line), scope)
    }
    return true
  }

  function flushStreamScopes(stream: LogStreamName): void {
    const prefix = `${stream}\0`
    for (const [key, scope] of Array.from(scopes.entries())) {
      if (!key.startsWith(prefix)) continue
      if (
        scope.playwrightSeen ||
        scope.playwrightPlannedTotal !== undefined ||
        scope.playwrightPending.hasAny
      ) {
        commitPlaywrightPending(scope)
      }
      commitGoVerbose(scope, false)
      scopes.delete(key)
    }
  }

  return {
    onLine(line) {
      const trimmed = line.matchLine.trim()
      if (trimmed === '' || SHELL_ECHO_PATTERN.test(trimmed)) return
      if (handleBunLine(line)) return
      if (handleVitestLine(line)) return
      if (handlePlaywrightLine(line)) return
      if (handleCargoLine(line)) return
      handleGoLine(line)
    },

    onStreamEnd(stream) {
      flushStreamScopes(stream)
    },

    finalize(scanIncomplete) {
      for (const scope of scopes.values()) {
        if (
          scope.playwrightSeen ||
          scope.playwrightPlannedTotal !== undefined ||
          scope.playwrightPending.hasAny
        ) {
          commitPlaywrightPending(scope)
        }
        commitGoVerbose(scope, false)
      }
      scopes.clear()
      finalizeCargoSplitQueues()
      const detectedCache = scanIncomplete
        ? undefined
        : resolveGoCacheStatus(goCachedPackages, goUncachedPackages)
      const slowest = slowestOmittedDueToCap ? undefined : selectTopSlowest(fileDurations)
      const hasCounts = sawAnySummary
      const hasSlowest = slowest !== undefined && slowest.length > 0
      if (!hasCounts && !hasSlowest) {
        return {
          slowestOmittedDueToCap,
          ...(detectedCache !== undefined ? { detectedCache } : {}),
        }
      }
      const tests: TestMetrics = {
        ...(passed !== undefined ? { passed } : {}),
        ...(failed !== undefined ? { failed } : {}),
        ...(skipped !== undefined ? { skipped } : {}),
        ...(todo !== undefined ? { todo } : {}),
        ...(retried !== undefined ? { retried } : {}),
        ...(hasSlowest ? { slowest } : {}),
      }
      const canDeriveInputs =
        !scanIncomplete &&
        sawAnySummary &&
        !hasUnreconciledRunner &&
        passed !== undefined &&
        failed !== undefined &&
        reconciledTotal > 0
      return {
        tests,
        ...(canDeriveInputs ? { derivedInputsCount: reconciledTotal } : {}),
        slowestOmittedDueToCap,
        ...(detectedCache !== undefined ? { detectedCache } : {}),
      }
    },
  }
}

function hasPendingPlaywrightState(scope: ScopeState): boolean {
  return (
    scope.playwrightSeen ||
    scope.playwrightPlannedTotal !== undefined ||
    scope.playwrightPending.hasAny
  )
}

function isScopeIdle(scope: ScopeState): boolean {
  const hasBunCounts =
    scope.bunPending.pass !== undefined ||
    scope.bunPending.fail !== undefined ||
    scope.bunPending.skip !== undefined ||
    scope.bunPending.todo !== undefined
  return (
    scope.bunFile === undefined &&
    !hasBunCounts &&
    !scope.playwrightSeen &&
    scope.playwrightPlannedTotal === undefined &&
    !scope.playwrightPending.hasAny &&
    !scope.goVerboseSeen
  )
}

function applyBunCount(pending: BunPendingCounts, kind: string | undefined, value: number): void {
  if (kind === 'pass') pending.pass = value
  if (kind === 'fail') pending.fail = value
  if (kind === 'skip') pending.skip = value
  if (kind === 'todo') pending.todo = value
}

function applyPlaywrightCount(
  pending: PlaywrightPendingCounts,
  kind: string | undefined,
  value: number,
): void {
  pending.hasAny = true
  if (kind === 'passed') pending.passed = (pending.passed ?? 0) + value
  if (kind === 'failed') pending.failed = (pending.failed ?? 0) + value
  if (kind === 'flaky') pending.flaky = (pending.flaky ?? 0) + value
  if (kind === 'skipped') pending.skipped = (pending.skipped ?? 0) + value
  if (kind === 'did not run') pending.didNotRun = (pending.didNotRun ?? 0) + value
  if (kind === 'interrupted') pending.interrupted = (pending.interrupted ?? 0) + value
}

interface ParsedGoPackage {
  readonly pkg: string
  readonly durationSeconds?: string
  readonly cached: boolean
}

function parseGoPackageLine(matchLine: string): ParsedGoPackage | undefined {
  const okPkg = GO_OK_PKG_PATTERN.exec(matchLine)
  if (okPkg?.[1] !== undefined) {
    return {
      pkg: okPkg[1],
      durationSeconds: okPkg[2],
      cached: okPkg[3] !== undefined,
    }
  }
  const failPkg = GO_FAIL_PKG_PATTERN.exec(matchLine)
  if (failPkg?.[1] !== undefined) {
    return {
      pkg: failPkg[1],
      durationSeconds: failPkg[2],
      cached: false,
    }
  }
  const untimedFail = GO_FAIL_UNTIMED_PKG_PATTERN.exec(matchLine)
  if (untimedFail?.[1] !== undefined) {
    return {
      pkg: untimedFail[1],
      cached: false,
    }
  }
  return undefined
}

function resolveGoCacheStatus(cached: number, timed: number): CacheStatus | undefined {
  if (cached === 0 && timed === 0) return undefined
  if (cached > 0 && timed === 0) return 'hit'
  if (cached > 0 && timed > 0) return 'partial'
  return 'miss'
}

function selectTopSlowest(
  durations: ReadonlyMap<string, FileDurationEntry>,
): readonly SlowestTestFile[] {
  const entries = Array.from(durations.entries(), ([key, entry]) => ({
    key,
    path: entry.displayPath,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
  }))
  entries.sort((left, right) => {
    if (left.durationMs !== right.durationMs) return right.durationMs - left.durationMs
    const byDisplay = left.path.localeCompare(right.path)
    return byDisplay !== 0 ? byDisplay : left.key.localeCompare(right.key)
  })
  return entries.slice(0, MAX_SLOWEST_TEST_FILES).map(({ path, durationMs }) => ({
    path,
    durationMs,
  }))
}

function parseDurationToMs(
  rawNum: string | undefined,
  unit: string | undefined,
): number | undefined {
  if (rawNum === undefined || unit === undefined) return undefined
  const value = Number(rawNum)
  if (!Number.isFinite(value) || value < 0) return undefined
  if (unit === 'ms') return value
  if (unit === 's') return value * 1000
  if (unit === 'm') return value * 60_000
  if (unit === 'h') return value * 3_600_000
  return undefined
}

function formatDisplayPath(taskPrefix: string, cleanPath: string): string {
  const scoped = taskPrefix !== '' ? `${taskPrefix.replace(/:$/, '')} ${cleanPath}` : cleanPath
  if (scoped.length <= MAX_TEST_FILE_PATH_LEN) return scoped
  return `${scoped.slice(0, MAX_TEST_FILE_PATH_LEN - 3)}...`
}
