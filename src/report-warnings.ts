import { createReadStream } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import type { CacheStatus } from './report-metrics.ts'

export const MAX_LINE_BUFFER_CHARS = 16_384
export const MAX_WARNING_LINE_CHARS = 500
const MAX_WARNING_BLOCK_LINES = 8
export const MAX_UNIQUE_WARNINGS = 50
const MAX_TAIL_LINES = 30

const OVERSIZED_LINE_PLACEHOLDER = '[omitted oversized line (>16 KiB)]'
const TRUNCATED_LINE_SUFFIX = '...'
const MIN_SECRET_LEN = 8
const ENV_SECRET_KEYS = ['GITHUB_TOKEN', 'NPM_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'] as const

const BEARER_PATTERN = /\bBearer\s+\S+/gi
const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+:[^/\s@]*|[^/\s@]+)@/gi
const KNOWN_TOKEN_PATTERN = /\b(?:ghp|gho|ghs|ghu|github_pat|npm)_[A-Za-z0-9_]{8,}\b/g
const LEADING_TIMESTAMP_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})|\d{2}:\d{2}:\d{2})\s+/
const TASK_PREFIX_PATTERN = /^((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+:[a-z0-9._-]+:) /

const SHELL_ECHO_PATTERN = /^(?:\$|\+|echo)\s/
const CARGO_SUMMARY_PATTERNS: readonly RegExp[] = [
  /^warning:\s+`[^`]+`\s+\([^)]+\)\s+generated\s+\d+\s+warnings?\b/,
  /^warning:\s+\d+\s+warnings?\s+emitted\b/,
  /^warning:\s+build failed, waiting for other jobs to finish/,
]
const NODE_TRACE_HINT_PATTERN =
  /^\(Use\s+`(?:node|bun)\s+--trace-[^`]+`\s+to show where the warning was created\)$/

const BARE_PLUGIN_HEADER_PATTERN = /^(?:\[WARN\]\s+(?:\[vite\]\s+)?)?\[plugin\s+[^\]]+\]\s*$/
const EXPLICIT_PLUGIN_WARN_PATTERN =
  /^(?:\[WARN\]\s+(?:\[vite\]\s+)?\[plugin\s+[^\]]+\]\s+\S|\[plugin\s+[^\]]+\]\s+(?:\(!\)|(?:warn|warning):)\s*\S)/i
const ROLLUP_CODE_PATTERN = /^\[([A-Z][A-Z0-9_]+)\]\s+\S/
const VITE_BANG_PATTERN = /^\(!\)\s+\S/
const VITE_URL_PATTERN = /^new URL\([^)]+\)\s+doesn't exist at build time,/
const ESBUILD_WARN_PATTERN = /^▲\s+\[WARNING\]\s+\S/
const WARN_PREFIX_PATTERN =
  /^(?:(?:warn|WARN):\s+\S|\[WARN\](?:\s+\[[^\]]+\])?\s+\S|(?:npm|pnpm|yarn|bun)\s+(?:warn|WARN)\s+\S)/
const CARGO_WARN_PATTERN = /^warning(?:\[[A-Za-z0-9_:-]+\])?:\s+\S/
const TSC_WARN_PATTERN =
  /^(?:\S+\(\d+,\d+\):\s+warning\s+TS\d+:|(?:\S+:\d+:\d+\s+-\s+warning\s+TS\d+:))/
const COMPILER_WARN_PATTERN =
  /^(?:\S+:\d+(?::\d+)?:\s+warning(?:\[[^\]]+\])?:\s+\S|(?:go|ld|wasm-ld|lld|clang|gcc|cc|c\+\+|g\+\+|ld\.lld|rustc|cargo|vite|rollup|rolldown|esbuild|tsc|webpack|astro|vitest|playwright):\s+warning:\s+\S)/i
const NODE_RUNTIME_WARN_PATTERN =
  /^\((node|bun):\d+\)\s+(?:\[[A-Z0-9_-]+\]\s+)?[A-Za-z]*Warning:\s+\S/
const RUNTIME_ERROR_PATTERNS: readonly RegExp[] = [
  /^Warning:\s+\S/,
  /^(?:An update to .+ inside a test was not wrapped in act\(|Each child in a list should have a unique "key" prop\.|Hydration failed because |There was an error while hydrating|Maximum update depth exceeded)/,
  /^(?:UnhandledPromiseRejection(?:Warning)?|Unhandled promise rejection|Unhandled rejection|error:\s+Unhandled error(?: between tests)?|Uncaught (?:TypeError|ReferenceError|RangeError|SyntaxError|DOMException|Error)):\s*\S/,
  /^(?:console\.error:|\[console\.error\]|pageerror:|PageError:|\[pageerror\]|\[browser error\])\s*\S/,
]
const GH_WARNING_PATTERN = /^::warning(?:\s+[^:]+)?::\s*\S/
const TURBO_FULL_CACHE_PATTERN = /^>>> FULL TURBO$/
const TURBO_CACHED_SUMMARY_PATTERN = /^\s*Cached:\s+(\d+)\s+cached,\s+(\d+)\s+total$/

// Curated Rollup/Rolldown warning-only codes. Excludes mixed-use or fatal error codes such as
// UNRESOLVED_IMPORT, PARSE_ERROR, and PLUGIN_ERROR, which require explicit warning severity.
const ROLLUP_WARNING_ONLY_CODES = new Set<string>([
  'CANNOT_CALL_NAMESPACE',
  'CIRCULAR_DEPENDENCY',
  'COMMONJS_VARIABLE_IN_ESM',
  'CONFIGURATION_FIELD_CONFLICT',
  'CYCLIC_CROSS_CHUNK_REEXPORT',
  'DEPRECATED_FEATURE',
  'EMPTY_BUNDLE',
  'EMPTY_IMPORT_META',
  'EVAL',
  'FILENAME_CONFLICT',
  'FILE_NAME_CONFLICT',
  'IMPORT_IS_UNDEFINED',
  'INEFFECTIVE_DYNAMIC_IMPORT',
  'INVALID_ANNOTATION',
  'MISSING_GLOBAL_NAME',
  'MIXED_EXPORTS',
  'MODULE_LEVEL_DIRECTIVE',
  'NAMESPACE_CONFLICT',
  'PLUGIN_WARNING',
  'PREFER_NAMED_EXPORTS',
  'SHIMMED_EXPORT',
  'SOURCEMAP_BROKEN',
  'THIS_IS_UNDEFINED',
  'TOLERATED_TRANSFORM',
  'UNKNOWN_OPTION',
  'UNUSED_EXTERNAL_IMPORT',
])

export type LogStreamName = 'stdout' | 'stderr' | 'combined'

export interface CleanedLogLine {
  readonly stream: LogStreamName
  readonly taskPrefix: string
  readonly displayLine: string
  readonly matchLine: string
}

export interface LogLineSubscriber {
  onLine(line: CleanedLogLine): void
  onStreamEnd?(stream: LogStreamName): void
}

export interface LogScanResult {
  readonly totalWarnings: number
  readonly warningsText?: string
  readonly excerpt?: string
  readonly scanIncompleteReason?: string
  readonly droppedOversizedLines: number
  readonly detectedCache?: CacheStatus
}

export interface LogScanner {
  pushChunk(stream: LogStreamName, chunk: string | Uint8Array): void
  endStream(stream: LogStreamName): void
  markIncomplete(reason: string): void
  finalize(): LogScanResult
}

interface LogScannerOptions {
  readonly extraSecrets?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly subscribers?: readonly LogLineSubscriber[]
}

/** Collects non-empty well-known CI token values from `env` (length >= 8) for redaction. */
export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const out: string[] = []
  for (const key of ENV_SECRET_KEYS) {
    const value = env[key]?.trim()
    if (value !== undefined && value.length >= MIN_SECRET_LEN) {
      out.push(value)
    }
  }
  return out
}

/**
 * Redacts explicit secret values, `Bearer` credentials, URL userinfo, and common CI/registry token
 * prefixes from a line or message. Runs before any display truncation.
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text
  for (const secret of extraSecrets) {
    if (secret !== '') out = out.replaceAll(secret, '[REDACTED]')
  }
  out = out.replace(BEARER_PATTERN, 'Bearer [REDACTED]')
  out = out.replace(URL_CREDENTIALS_PATTERN, '$1[REDACTED]@')
  out = out.replace(KNOWN_TOKEN_PATTERN, '[REDACTED]')
  return out
}

type WarningBlockKind =
  | 'vite-plugin'
  | 'vite-bang'
  | 'rollup-code'
  | 'esbuild'
  | 'cargo'
  | 'runtime-error'
  | 'single'

interface ActiveBlock {
  readonly kind: WarningBlockKind
  readonly maxLines: number
  readonly startSeq: number
  readonly lines: string[]
  sawBlankAfterHeader: boolean
}

interface StoredWarning {
  readonly text: string
  startSeq: number
  count: number
  countUncertain: boolean
}

class WarningAccumulator {
  private readonly entries: StoredWarning[] = []
  private readonly indexByKey = new Map<string, number>()
  private nextSeq = 0
  total = 0
  omittedAdditional = false

  reserveSeq(): number {
    const seq = this.nextSeq
    this.nextSeq += 1
    return seq
  }

  add(startSeq: number, lines: readonly string[]): void {
    const trimmed = trimTrailingBlankLines(lines)
    if (trimmed.length === 0) return
    const text = trimmed.join('\n')
    this.total += 1
    const existingIndex = this.indexByKey.get(text)
    if (existingIndex !== undefined) {
      this.recordDuplicate(existingIndex, startSeq)
      return
    }
    if (this.entries.length < MAX_UNIQUE_WARNINGS) {
      this.indexByKey.set(text, this.entries.length)
      this.entries.push({ text, startSeq, count: 1, countUncertain: false })
      return
    }
    const hadPriorOmission = this.omittedAdditional
    this.omittedAdditional = true
    const latestIndex = this.findLatestEntryIndex()
    const latest = latestIndex === -1 ? undefined : this.entries[latestIndex]
    if (latest === undefined || startSeq >= latest.startSeq) return
    this.indexByKey.delete(latest.text)
    this.entries[latestIndex] = {
      text,
      startSeq,
      count: 1,
      countUncertain: hadPriorOmission,
    }
    this.indexByKey.set(text, latestIndex)
  }

  format(incompleteReason: string | undefined): string | undefined {
    if (this.total === 0) return undefined
    const ordered = this.entries.toSorted((left, right) => left.startSeq - right.startSeq)
    const blocks: string[] = []
    if (incompleteReason !== undefined) {
      blocks.push(`[scan incomplete: ${incompleteReason}]`)
    }
    for (const entry of ordered) {
      blocks.push(formatStoredWarning(entry))
    }
    if (this.omittedAdditional) {
      blocks.push('... (additional warnings omitted)')
    }
    const hasMultiLine = ordered.some((entry) => entry.text.includes('\n'))
    return blocks.join(hasMultiLine ? '\n\n' : '\n')
  }

  private recordDuplicate(index: number, startSeq: number): void {
    const entry = this.entries[index]
    if (entry === undefined) return
    entry.count += 1
    if (startSeq < entry.startSeq) entry.startSeq = startSeq
  }

  private findLatestEntryIndex(): number {
    let latestIndex = -1
    let latestSeq = -1
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index]
      if (entry !== undefined && entry.startSeq > latestSeq) {
        latestSeq = entry.startSeq
        latestIndex = index
      }
    }
    return latestIndex
  }
}

function formatStoredWarning(entry: StoredWarning): string {
  if (entry.countUncertain) return `(×${entry.count}+) ${entry.text}`
  return entry.count > 1 ? `(×${entry.count}) ${entry.text}` : entry.text
}

interface PendingPluginHeader {
  readonly text: string
  readonly startSeq: number
}

class WarningStreamParser {
  private active: ActiveBlock | undefined
  private pendingPluginHeader: PendingPluginHeader | undefined

  constructor(private readonly accumulator: WarningAccumulator) {}

  feed(line: CleanedLogLine): void {
    const { matchLine, displayLine } = line
    const startLine = line.taskPrefix !== '' ? matchLine.trimStart() : matchLine
    if (startLine.trim() === '') {
      this.handleBlankLine()
      return
    }
    if (this.isExcludedLine(startLine)) {
      this.pendingPluginHeader = undefined
      if (!NODE_TRACE_HINT_PATTERN.test(startLine)) {
        this.commitActive()
      }
      return
    }

    if (this.pendingPluginHeader !== undefined) {
      const header = this.pendingPluginHeader
      this.pendingPluginHeader = undefined
      if (VITE_BANG_PATTERN.test(startLine)) {
        this.commitActive()
        this.active = {
          kind: 'vite-plugin',
          maxLines: MAX_WARNING_BLOCK_LINES,
          startSeq: header.startSeq,
          lines: [header.text, truncateDisplayLine(displayLine)],
          sawBlankAfterHeader: false,
        }
        return
      }
    }

    if (BARE_PLUGIN_HEADER_PATTERN.test(startLine)) {
      this.commitActive()
      this.pendingPluginHeader = {
        text: truncateDisplayLine(displayLine),
        startSeq: this.accumulator.reserveSeq(),
      }
      return
    }

    const started = this.matchStart(startLine, displayLine)
    if (started !== undefined) {
      this.commitActive()
      if (started.kind === 'single') {
        this.accumulator.add(started.startSeq, started.lines)
      } else {
        this.active = started
      }
      return
    }

    if (this.tryContinueActive(matchLine, displayLine)) return
    this.commitActive()
  }

  flush(): void {
    this.pendingPluginHeader = undefined
    this.commitActive()
  }

  private handleBlankLine(): void {
    this.pendingPluginHeader = undefined
    if (
      this.active !== undefined &&
      this.active.kind === 'esbuild' &&
      this.active.lines.length === 1 &&
      !this.active.sawBlankAfterHeader
    ) {
      this.active.sawBlankAfterHeader = true
      return
    }
    this.commitActive()
  }

  private isExcludedLine(matchLine: string): boolean {
    if (SHELL_ECHO_PATTERN.test(matchLine)) return true
    if (NODE_TRACE_HINT_PATTERN.test(matchLine)) return true
    return CARGO_SUMMARY_PATTERNS.some((pattern) => pattern.test(matchLine))
  }

  private matchStart(matchLine: string, displayLine: string): ActiveBlock | undefined {
    const text = truncateDisplayLine(displayLine)
    if (EXPLICIT_PLUGIN_WARN_PATTERN.test(matchLine)) {
      return makeBlock('vite-plugin', MAX_WARNING_BLOCK_LINES, this.accumulator.reserveSeq(), text)
    }
    const rollupCode = ROLLUP_CODE_PATTERN.exec(matchLine)?.[1]
    if (rollupCode !== undefined && ROLLUP_WARNING_ONLY_CODES.has(rollupCode)) {
      return makeBlock('rollup-code', 6, this.accumulator.reserveSeq(), text)
    }
    if (VITE_BANG_PATTERN.test(matchLine)) {
      return makeBlock('vite-bang', MAX_WARNING_BLOCK_LINES, this.accumulator.reserveSeq(), text)
    }
    if (VITE_URL_PATTERN.test(matchLine)) {
      return makeBlock('single', 1, this.accumulator.reserveSeq(), text)
    }
    if (ESBUILD_WARN_PATTERN.test(matchLine)) {
      return makeBlock('esbuild', 6, this.accumulator.reserveSeq(), text)
    }
    if (WARN_PREFIX_PATTERN.test(matchLine)) {
      return makeBlock('single', 1, this.accumulator.reserveSeq(), text)
    }
    if (CARGO_WARN_PATTERN.test(matchLine)) {
      return makeBlock('cargo', 6, this.accumulator.reserveSeq(), text)
    }
    if (TSC_WARN_PATTERN.test(matchLine) || COMPILER_WARN_PATTERN.test(matchLine)) {
      return makeBlock('single', 1, this.accumulator.reserveSeq(), text)
    }
    if (NODE_RUNTIME_WARN_PATTERN.test(matchLine)) {
      return makeBlock('single', 1, this.accumulator.reserveSeq(), normalizeRuntimePid(text))
    }
    if (RUNTIME_ERROR_PATTERNS.some((pattern) => pattern.test(matchLine))) {
      return makeBlock('runtime-error', 3, this.accumulator.reserveSeq(), text)
    }
    if (GH_WARNING_PATTERN.test(matchLine)) {
      return makeBlock('single', 1, this.accumulator.reserveSeq(), text)
    }
    return undefined
  }

  private tryContinueActive(matchLine: string, displayLine: string): boolean {
    const active = this.active
    if (active === undefined || active.lines.length >= active.maxLines) return false
    if (!matchesContinuation(active, matchLine)) return false
    active.lines.push(truncateDisplayLine(displayLine))
    return true
  }

  private commitActive(): void {
    if (this.active === undefined) return
    this.accumulator.add(this.active.startSeq, this.active.lines)
    this.active = undefined
  }
}

function makeBlock(
  kind: WarningBlockKind,
  maxLines: number,
  startSeq: number,
  firstLine: string,
): ActiveBlock {
  return { kind, maxLines, startSeq, lines: [firstLine], sawBlankAfterHeader: false }
}

function matchesContinuation(active: ActiveBlock, matchLine: string): boolean {
  if (active.kind === 'vite-plugin' || active.kind === 'vite-bang') {
    return /^-\s+\S/.test(matchLine) || /^\s{2,}\S/.test(matchLine)
  }
  if (active.kind === 'rollup-code') {
    return /^\s{2,}\S/.test(matchLine) || /^(?:at\s+\S|file:\s*\S|https?:\/\/\S)/.test(matchLine)
  }
  if (active.kind === 'esbuild') {
    return /^\s+\S/.test(matchLine)
  }
  if (active.kind === 'cargo') {
    return /^\s*(?:-->\s+|\d*\s*\||=\s*(?:note|help):)/.test(matchLine)
  }
  if (active.kind === 'runtime-error') {
    return /^\s+at\s+\S/.test(matchLine)
  }
  return false
}

class TailBuffer {
  private readonly lines: string[] = []

  push(line: string): void {
    if (this.lines.length >= MAX_TAIL_LINES) {
      this.lines.shift()
    }
    this.lines.push(line)
  }

  toExcerpt(): string | undefined {
    const text = this.lines.join('\n').trim()
    return text === '' ? undefined : text
  }
}

interface StreamState {
  readonly decoder: StringDecoder
  readonly parser: WarningStreamParser
  buffer: string
  oversized: boolean
  ended: boolean
}

/**
 * Creates a bounded O(1)-memory streaming log scanner that splits chunks into lines, strips ANSI
 * sequences, redacts secrets before truncation, extracts deduplicated warnings/runtime errors per
 * stream, maintains a chronological 30-line tail excerpt, and notifies optional subscribers.
 */
export function createLogScanner(options: LogScannerOptions = {}): LogScanner {
  const secrets = collectEnvSecrets(options.env).concat(options.extraSecrets ?? [])
  const subscribers = options.subscribers ?? []
  const accumulator = new WarningAccumulator()
  const tail = new TailBuffer()
  const streams = new Map<LogStreamName, StreamState>()
  let droppedOversizedLines = 0
  let forcedIncompleteReason: string | undefined
  let turboCache: CacheStatus | undefined

  function getStream(name: LogStreamName): StreamState {
    const existing = streams.get(name)
    if (existing !== undefined) return existing
    const created: StreamState = {
      decoder: new StringDecoder('utf8'),
      parser: new WarningStreamParser(accumulator),
      buffer: '',
      oversized: false,
      ended: false,
    }
    streams.set(name, created)
    return created
  }

  function handleCompletedLine(streamName: LogStreamName, state: StreamState, raw: string): void {
    if (state.oversized) {
      droppedOversizedLines += 1
      tail.push(OVERSIZED_LINE_PLACEHOLDER)
      state.parser.flush()
      state.oversized = false
      return
    }
    const cleaned = preprocessLine(streamName, raw, secrets)
    tail.push(cleaned.displayLine)
    const detected =
      cleaned.taskPrefix === '' && !SHELL_ECHO_PATTERN.test(cleaned.matchLine.trim())
        ? detectTurboCache(cleaned.matchLine)
        : undefined
    if (detected !== undefined) turboCache = mergeCacheStatus(turboCache, detected)
    state.parser.feed(cleaned)
    for (const sub of subscribers) {
      sub.onLine(cleaned)
    }
  }

  function appendText(streamName: LogStreamName, state: StreamState, text: string): void {
    let offset = 0
    while (offset < text.length) {
      const nl = text.indexOf('\n', offset)
      if (nl === -1) {
        appendSpan(state, text, offset, text.length)
        return
      }
      appendSpan(state, text, offset, nl)
      const rawLine = state.buffer
      state.buffer = ''
      handleCompletedLine(streamName, state, rawLine)
      offset = nl + 1
    }
  }

  function closeStream(
    streamName: LogStreamName,
    state: StreamState,
    discardFragment: boolean,
  ): void {
    if (state.ended) return
    if (discardFragment) {
      state.decoder.end()
      state.buffer = ''
      state.oversized = false
    } else {
      const trailing = state.decoder.end()
      if (trailing.length > 0) appendText(streamName, state, trailing)
      if (state.oversized || state.buffer.length > 0) {
        const rawLine = state.buffer
        state.buffer = ''
        handleCompletedLine(streamName, state, rawLine)
      }
    }
    state.parser.flush()
    state.ended = true
    for (const sub of subscribers) {
      sub.onStreamEnd?.(streamName)
    }
  }

  return {
    pushChunk(streamName, chunk) {
      const state = getStream(streamName)
      if (state.ended) return
      const text = typeof chunk === 'string' ? chunk : state.decoder.write(chunk)
      if (text.length > 0) appendText(streamName, state, text)
    },

    endStream(streamName) {
      const state = getStream(streamName)
      closeStream(streamName, state, false)
    },

    markIncomplete(reason) {
      if (forcedIncompleteReason === undefined) {
        forcedIncompleteReason = reason
      }
    },

    finalize() {
      const discardFragments = forcedIncompleteReason !== undefined
      for (const [name, state] of streams) {
        if (!state.ended) {
          closeStream(name, state, discardFragments)
        }
      }
      const incompleteReason = resolveIncompleteReason(
        forcedIncompleteReason,
        droppedOversizedLines,
      )
      return {
        totalWarnings: accumulator.total,
        warningsText: accumulator.format(incompleteReason),
        excerpt: tail.toExcerpt(),
        ...(incompleteReason !== undefined ? { scanIncompleteReason: incompleteReason } : {}),
        droppedOversizedLines,
        ...(incompleteReason === undefined && turboCache !== undefined
          ? { detectedCache: turboCache }
          : {}),
      }
    },
  }
}

function detectTurboCache(matchLine: string): CacheStatus | undefined {
  if (TURBO_FULL_CACHE_PATTERN.test(matchLine.trim())) return 'hit'
  const match = TURBO_CACHED_SUMMARY_PATTERN.exec(matchLine)
  if (match === null) return undefined
  const cached = Number(match[1])
  const total = Number(match[2])
  if (
    !Number.isSafeInteger(cached) ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    cached < 0 ||
    cached > total
  ) {
    return undefined
  }
  if (cached === total) return 'hit'
  if (cached > 0) return 'partial'
  return 'miss'
}

function mergeCacheStatus(current: CacheStatus | undefined, next: CacheStatus): CacheStatus {
  if (current === undefined || current === next) return next
  return 'partial'
}

function appendSpan(state: StreamState, text: string, start: number, end: number): void {
  if (state.oversized || start >= end) return
  if (state.buffer.length + (end - start) > MAX_LINE_BUFFER_CHARS) {
    state.buffer = ''
    state.oversized = true
    return
  }
  state.buffer += text.slice(start, end)
}

function resolveIncompleteReason(
  forcedReason: string | undefined,
  droppedOversizedLines: number,
): string | undefined {
  const parts: string[] = []
  if (forcedReason !== undefined) parts.push(forcedReason)
  if (droppedOversizedLines > 0) {
    const unit = droppedOversizedLines === 1 ? 'line' : 'lines'
    parts.push(`dropped ${droppedOversizedLines} oversized ${unit} exceeding 16 KiB`)
  }
  return parts.length > 0 ? parts.join('; ') : undefined
}

function preprocessLine(
  stream: LogStreamName,
  raw: string,
  secrets: readonly string[],
): CleanedLogLine {
  const withoutTrailingCr = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  const resolved = resolveCarriageReturn(withoutTrailingCr)
  const stripped = stripControlChars(stripVTControlCharacters(resolved))
  const redacted = redactSecrets(stripped, secrets).trimEnd()
  const withoutTimestamp = redacted.replace(LEADING_TIMESTAMP_PATTERN, '')
  const taskMatch = TASK_PREFIX_PATTERN.exec(withoutTimestamp)
  const taskPrefix = taskMatch?.[1] ?? ''
  const matchLine =
    taskMatch !== null ? withoutTimestamp.slice(taskMatch[0].length) : withoutTimestamp
  const displayLine = taskPrefix !== '' ? `${taskPrefix} ${matchLine}` : matchLine
  return { stream, taskPrefix, displayLine, matchLine }
}

function stripControlChars(text: string): string {
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) continue
    out += text[index]
  }
  return out
}

function resolveCarriageReturn(line: string): string {
  if (!line.includes('\r')) return line
  const parts = line.split('\r')
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]
    if (part !== undefined && part.trim() !== '') return part
  }
  return ''
}

function normalizeRuntimePid(line: string): string {
  return line.replace(/\((node|bun):\d+\)/, '($1)')
}

function truncateDisplayLine(line: string): string {
  if (line.length <= MAX_WARNING_LINE_CHARS) return line
  return `${line.slice(0, MAX_WARNING_LINE_CHARS - TRUNCATED_LINE_SUFFIX.length).trimEnd()}${TRUNCATED_LINE_SUFFIX}`
}

function trimTrailingBlankLines(lines: readonly string[]): readonly string[] {
  let end = lines.length
  while (end > 0 && (lines[end - 1]?.trim() ?? '') === '') {
    end -= 1
  }
  return lines.slice(0, end)
}

/** Extracts warnings and redacted tail excerpt from an in-memory log string. */
export function extractWarningsFromText(
  text: string,
  options: LogScannerOptions = {},
): LogScanResult {
  const scanner = createLogScanner(options)
  scanner.pushChunk('combined', text)
  scanner.endStream('combined')
  return scanner.finalize()
}

/** Streams a log file in bounded 64 KiB chunks through `createLogScanner`. */
export async function scanLogFile(
  filePath: string,
  options: LogScannerOptions = {},
): Promise<LogScanResult> {
  const scanner = createLogScanner(options)
  await new Promise<void>((resolveRead, rejectRead) => {
    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 })
    stream.on('data', (chunk: string | Buffer) => {
      scanner.pushChunk('combined', chunk)
    })
    stream.on('error', rejectRead)
    stream.on('end', () => {
      scanner.endStream('combined')
      resolveRead()
    })
  })
  return scanner.finalize()
}
