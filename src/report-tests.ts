import {
  MAX_SLOWEST_TEST_FILES,
  MAX_TEST_FILE_PATH_LEN,
  type SlowestTestFile,
  type TestMetrics,
} from './report-metrics.ts'
import type { CleanedLogLine, LogLineSubscriber, LogStreamName } from './report-warnings.ts'

export const MAX_TRACKED_TEST_FILES = 2_000

const SHELL_ECHO_PATTERN = /^(?:\$|\+|echo)\s/

const BUN_FILE_HEADER_PATTERN = /^(?:##\[group\])?([^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?):$/
const BUN_TEST_LINE_PATTERN = /^(?:\((?:pass|fail|skip|todo)\)|[✓✗])\s+.*\[([\d.]+)(ms|s)\]$/
const BUN_COUNT_LINE_PATTERN = /^\s+(\d+)\s+(pass|fail|skip|todo)$/
const BUN_RAN_LINE_PATTERN = /^Ran\s+(\d+)\s+tests?\s+across\s+\d+\s+files?\./

const VITEST_FILE_SUMMARY_PATTERN =
  /^\s*[✓×❯]\s+(?:\|[^|]+\|\s+)?([^\s>]+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\(\d+(?:\s+tests?)?\).*?([\d.]+)(ms|s)$/
const VITEST_TEST_LINE_PATTERN =
  /^\s*[✓×❯]\s+(?:\S+\s+)?([^\s>]+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>.*?\s([\d.]+)(ms|s)$/
const VITEST_TESTS_SUMMARY_PATTERN = /^\s*Tests\s+(.+?)\s+\((\d+)\)$/
const VITEST_SEGMENT_PATTERN = /^(\d+)\s+(passed|failed|skipped|todo|flaky|retried)$/

const PLAYWRIGHT_HEADER_PATTERN = /^Running\s+\d+\s+tests?\s+using\s+\d+\s+workers?$/
const PLAYWRIGHT_ROW_PATTERN =
  /^\s*[✓✘×°↻]\s+\d+\s+\[[^\]]+\]\s+›\s+([^:\s]+):.*?\(([\d.]+)(ms|s|m)\)$/
const PLAYWRIGHT_SUMMARY_LINE_PATTERN =
  /^\s+(\d+)\s+(passed|failed|flaky|skipped|did not run|interrupted)(?:\s+\(([\d.]+)(ms|s|m|h)\))?$/

const CARGO_RUNNING_PATTERN = /^\s*Running\s+(?:unittests\s+)?([^\s(]+)/
const CARGO_DOCTEST_PATTERN = /^\s*Doc-tests\s+(\S+)/
const CARGO_RESULT_PATTERN =
  /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;\s+\d+\s+measured;\s+\d+\s+filtered out;\s+finished in\s+([\d.]+)s$/

const GO_PKG_PATTERN = /^(?:ok|FAIL)\s+(\S+)\s+(?:([\d.]+)s|(\(cached\)))/
const GO_VERBOSE_TEST_PATTERN = /^--- (PASS|FAIL|SKIP):\s+\S+\s+\([\d.]+s\)$/

export interface TestTelemetryResult {
  readonly tests?: TestMetrics
  readonly derivedInputsCount?: number
  readonly slowestOmittedDueToCap: boolean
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
  playwrightPending: PlaywrightPendingCounts
  cargoTarget?: string
  goVerboseSeen: boolean
  goVerbosePassed: number
  goVerboseFailed: number
  goVerboseSkipped: number
}

interface FileDurationEntry {
  durationMs: number
  fromFileSummary: boolean
}

/**
 * Streaming test-runner telemetry collector for `bun test`, Vitest, Playwright, `cargo test`,
 * and `go test`. Keeps unknown counters distinct from zero, scopes multi-line state by
 * `(stream, taskPrefix)`, and omits `slowest` if tracked files exceed 2,000.
 */
export function createTestTelemetryCollector(): TestTelemetryCollector {
  const scopes = new Map<string, ScopeState>()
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

  function getScope(line: CleanedLogLine): ScopeState {
    const key = `${line.stream}\0${line.taskPrefix}`
    const existing = scopes.get(key)
    if (existing !== undefined) return existing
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

  function addCount(current: number | undefined, delta: number): number {
    return (current ?? 0) + delta
  }

  function recordFileDuration(
    taskPrefix: string,
    rawPath: string,
    durationMs: number,
    fromFileSummary: boolean,
  ): void {
    const cleanPath = sanitizeFilePath(taskPrefix, rawPath)
    if (cleanPath === undefined) return
    const existing = fileDurations.get(cleanPath)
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
    fileDurations.set(cleanPath, { durationMs, fromFileSummary })
  }

  function commitPlaywrightPending(scope: ScopeState): void {
    const pending = scope.playwrightPending
    if (!pending.hasAny) return
    sawAnySummary = true
    const pPassed = pending.passed ?? 0
    const pFailed = pending.failed ?? 0
    const pSkipped = pending.skipped ?? 0
    const pFlaky = pending.flaky ?? 0
    const pDidNotRun = pending.didNotRun ?? 0
    const pInterrupted = pending.interrupted ?? 0
    passed = addCount(passed, pPassed)
    failed = addCount(failed, pFailed)
    skipped = addCount(skipped, pSkipped)
    retried = addCount(retried, pFlaky)
    // Playwright counts flaky tests separately from passed.
    reconciledTotal += pPassed + pFailed + pSkipped + pFlaky
    if (pDidNotRun > 0 || pInterrupted > 0) {
      hasUnreconciledRunner = true
    }
    scope.playwrightPending = { hasAny: false }
  }

  function commitGoVerbose(scope: ScopeState): void {
    if (!scope.goVerboseSeen) return
    sawAnySummary = true
    passed = addCount(passed, scope.goVerbosePassed)
    failed = addCount(failed, scope.goVerboseFailed)
    skipped = addCount(skipped, scope.goVerboseSkipped)
    reconciledTotal += scope.goVerbosePassed + scope.goVerboseFailed + scope.goVerboseSkipped
    scope.goVerboseSeen = false
    scope.goVerbosePassed = 0
    scope.goVerboseFailed = 0
    scope.goVerboseSkipped = 0
  }

  function handleBunLine(line: CleanedLogLine, scope: ScopeState): boolean {
    const { matchLine, taskPrefix } = line
    if (matchLine === '##[endgroup]') {
      scope.bunFile = undefined
      return true
    }
    const header = BUN_FILE_HEADER_PATTERN.exec(matchLine)
    if (header?.[1] !== undefined) {
      scope.bunFile = header[1]
      return true
    }
    const testRow = BUN_TEST_LINE_PATTERN.exec(matchLine)
    if (testRow !== null && scope.bunFile !== undefined) {
      const ms = parseDurationToMs(testRow[1], testRow[2])
      if (ms !== undefined) recordFileDuration(taskPrefix, scope.bunFile, ms, false)
      return true
    }
    const countMatch = BUN_COUNT_LINE_PATTERN.exec(matchLine)
    if (countMatch !== null) {
      const n = Number(countMatch[1])
      const kind = countMatch[2]
      if (kind === 'pass') scope.bunPending.pass = n
      if (kind === 'fail') scope.bunPending.fail = n
      if (kind === 'skip') scope.bunPending.skip = n
      if (kind === 'todo') scope.bunPending.todo = n
      return true
    }
    const ranMatch = BUN_RAN_LINE_PATTERN.exec(matchLine)
    if (ranMatch === null) return false
    const ranTotal = Number(ranMatch[1])
    const bPass = scope.bunPending.pass ?? 0
    const bFail = scope.bunPending.fail ?? 0
    const bSkip = scope.bunPending.skip ?? 0
    const bTodo = scope.bunPending.todo ?? 0
    scope.bunPending = {}
    scope.bunFile = undefined
    sawAnySummary = true
    passed = addCount(passed, bPass)
    failed = addCount(failed, bFail)
    skipped = addCount(skipped, bSkip)
    todo = addCount(todo, bTodo)
    reconciledTotal += bPass + bFail + bSkip + bTodo
    if (bPass + bFail + bSkip + bTodo !== ranTotal) {
      hasUnreconciledRunner = true
    }
    return true
  }

  function handleVitestLine(line: CleanedLogLine): boolean {
    const { matchLine, taskPrefix } = line
    const fileRow = VITEST_FILE_SUMMARY_PATTERN.exec(matchLine)
    if (fileRow?.[1] !== undefined) {
      const ms = parseDurationToMs(fileRow[2], fileRow[3])
      if (ms !== undefined) recordFileDuration(taskPrefix, fileRow[1], ms, true)
      return true
    }
    const testRow = VITEST_TEST_LINE_PATTERN.exec(matchLine)
    if (testRow?.[1] !== undefined) {
      const ms = parseDurationToMs(testRow[2], testRow[3])
      if (ms !== undefined) recordFileDuration(taskPrefix, testRow[1], ms, false)
      return true
    }
    const summary = VITEST_TESTS_SUMMARY_PATTERN.exec(matchLine)
    if (summary?.[1] === undefined || summary[2] === undefined) return false
    const expectedTotal = Number(summary[2])
    const segments = summary[1].split('|').map((part) => part.trim())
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

  function handlePlaywrightLine(line: CleanedLogLine, scope: ScopeState): boolean {
    const { matchLine, taskPrefix } = line
    if (PLAYWRIGHT_HEADER_PATTERN.test(matchLine)) {
      scope.playwrightSeen = true
      return true
    }
    const row = PLAYWRIGHT_ROW_PATTERN.exec(matchLine)
    if (row?.[1] !== undefined) {
      scope.playwrightSeen = true
      const ms = parseDurationToMs(row[2], row[3])
      if (ms !== undefined) recordFileDuration(taskPrefix, row[1], ms, false)
      return true
    }
    const summary = PLAYWRIGHT_SUMMARY_LINE_PATTERN.exec(matchLine)
    if (summary === null) return false
    const n = Number(summary[1])
    const kind = summary[2]
    const hasDuration = summary[3] !== undefined
    const pending = scope.playwrightPending
    pending.hasAny = true
    if (kind === 'passed') pending.passed = (pending.passed ?? 0) + n
    if (kind === 'failed') pending.failed = (pending.failed ?? 0) + n
    if (kind === 'flaky') pending.flaky = (pending.flaky ?? 0) + n
    if (kind === 'skipped') pending.skipped = (pending.skipped ?? 0) + n
    if (kind === 'did not run') pending.didNotRun = (pending.didNotRun ?? 0) + n
    if (kind === 'interrupted') pending.interrupted = (pending.interrupted ?? 0) + n
    if (hasDuration) {
      commitPlaywrightPending(scope)
    }
    return true
  }

  function handleCargoLine(line: CleanedLogLine, scope: ScopeState): boolean {
    const { matchLine, taskPrefix } = line
    const running = CARGO_RUNNING_PATTERN.exec(matchLine)
    if (running?.[1] !== undefined) {
      scope.cargoTarget = running[1]
      return true
    }
    const docTest = CARGO_DOCTEST_PATTERN.exec(matchLine)
    if (docTest?.[1] !== undefined) {
      scope.cargoTarget = `doc-tests:${docTest[1]}`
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
    if (ms !== undefined && scope.cargoTarget !== undefined) {
      recordFileDuration(taskPrefix, scope.cargoTarget, ms, true)
    }
    scope.cargoTarget = undefined
    return true
  }

  function handleGoLine(line: CleanedLogLine, scope: ScopeState): boolean {
    const { matchLine, taskPrefix } = line
    const verbose = GO_VERBOSE_TEST_PATTERN.exec(matchLine)
    if (verbose !== null) {
      scope.goVerboseSeen = true
      if (verbose[1] === 'PASS') scope.goVerbosePassed += 1
      if (verbose[1] === 'FAIL') scope.goVerboseFailed += 1
      if (verbose[1] === 'SKIP') scope.goVerboseSkipped += 1
      return true
    }
    const pkg = GO_PKG_PATTERN.exec(matchLine)
    if (pkg?.[1] === undefined) return false
    const isCached = pkg[3] !== undefined
    if (!isCached) {
      const ms = parseDurationToMs(pkg[2], 's')
      if (ms !== undefined) recordFileDuration(taskPrefix, pkg[1], ms, true)
    }
    return true
  }

  function flushStreamScopes(stream: LogStreamName): void {
    for (const [key, scope] of scopes) {
      if (!key.startsWith(`${stream}\0`)) continue
      if (scope.playwrightSeen) commitPlaywrightPending(scope)
      commitGoVerbose(scope)
    }
  }

  return {
    onLine(line) {
      const trimmed = line.matchLine.trim()
      if (trimmed === '' || SHELL_ECHO_PATTERN.test(trimmed)) return
      const scope = getScope(line)
      if (handleBunLine(line, scope)) return
      if (handleVitestLine(line)) return
      if (handlePlaywrightLine(line, scope)) return
      if (handleCargoLine(line, scope)) return
      handleGoLine(line, scope)
    },

    onStreamEnd(stream) {
      flushStreamScopes(stream)
    },

    finalize(scanIncomplete) {
      for (const scope of scopes.values()) {
        if (scope.playwrightSeen) commitPlaywrightPending(scope)
        commitGoVerbose(scope)
      }
      const slowest = slowestOmittedDueToCap ? undefined : selectTopSlowest(fileDurations)
      const hasCounts = sawAnySummary
      const hasSlowest = slowest !== undefined && slowest.length > 0
      if (!hasCounts && !hasSlowest) {
        return { slowestOmittedDueToCap }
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
      }
    },
  }
}

function selectTopSlowest(
  durations: ReadonlyMap<string, FileDurationEntry>,
): readonly SlowestTestFile[] {
  const entries = Array.from(durations.entries(), ([path, entry]) => ({
    path,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
  }))
  entries.sort((left, right) => {
    if (left.durationMs !== right.durationMs) return right.durationMs - left.durationMs
    return left.path.localeCompare(right.path)
  })
  return entries.slice(0, MAX_SLOWEST_TEST_FILES)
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

function sanitizeFilePath(taskPrefix: string, rawPath: string): string | undefined {
  const clean = rawPath.trim()
  if (clean === '') return undefined
  const scoped = taskPrefix !== '' ? `${taskPrefix.replace(/:$/, '')} ${clean}` : clean
  if (scoped.length <= MAX_TEST_FILE_PATH_LEN) return scoped
  return `${scoped.slice(0, MAX_TEST_FILE_PATH_LEN - 3)}...`
}
