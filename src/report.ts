import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export type GateStatus = 'pass' | 'findings' | 'failed'
export type ReportStatus = 'success' | 'failure' | 'cancelled'

export interface GateRecord {
  readonly kind: 'gate'
  readonly gate: string
  readonly status: GateStatus
  readonly exitCode: number
  readonly durationMs: number
  readonly timestamp: number
  readonly summary?: string
  readonly excerpt?: string
  readonly details?: string
}

interface InvalidRecord {
  readonly file: string
  readonly reason: string
}

interface LoadedReportRecords {
  readonly gates: readonly GateRecord[]
  readonly invalid: readonly InvalidRecord[]
}

interface GateNote {
  readonly summary: string
  readonly excerpt?: string
  readonly details?: string
}

interface RenderReportInput {
  readonly status: ReportStatus
  readonly marker: string
  readonly gates: readonly GateRecord[]
  readonly invalid: readonly InvalidRecord[]
  readonly sha?: string
  readonly repo?: string
  readonly serverUrl?: string
  readonly runUrl?: string
  readonly maxChars?: number
}

const MAX_EXCERPT_LINES = 30
const MAX_EXCERPT_CHARS = 2000
const MAX_DETAILS_LINES = 200
const MAX_DETAILS_CHARS = 16_000
export const MAX_COMMENT_CHARS = 60_000
const TRUNCATION_SUFFIX = '\n... (truncated)'
const GATE_STATUSES = new Set<string>(['pass', 'findings', 'failed'])

function isGateStatus(value: unknown): value is GateStatus {
  return typeof value === 'string' && GATE_STATUSES.has(value)
}

const REPORT_HEADING: Readonly<Record<ReportStatus, string>> = {
  success: '✅ CI Passed',
  failure: '❌ CI Failed',
  cancelled: '⚪ CI Cancelled',
}

const GATE_STATUS_ICON: Readonly<Record<GateStatus, string>> = {
  pass: '✅',
  findings: '❌',
  failed: '⚠️',
}

const GATE_STATUS_LABEL: Readonly<Record<GateStatus, string>> = {
  pass: 'Pass',
  findings: 'Findings',
  failed: 'Failed',
}

let activeNote: GateNote | undefined

/** Clears any note left from a previous in-process gate run. */
export function resetGateNote(): void {
  activeNote = undefined
}

/** Records a concise summary and optional failure excerpt for the current gate invocation. */
export function recordGateNote(note: GateNote): void {
  activeNote = note
}

/** Returns and clears the current gate invocation's recorded note. */
export function consumeGateNote(): GateNote | undefined {
  const note = activeNote
  activeNote = undefined
  return note
}

/** Maps a gate exit code to its report status. */
export function gateStatusFromExit(exitCode: number): GateStatus {
  if (exitCode === 0) return 'pass'
  if (exitCode === 1) return 'findings'
  return 'failed'
}

/** Caps an excerpt to at most 30 lines and 2000 characters, trimming surrounding blank lines. */
export function capExcerpt(raw: string | undefined): string | undefined {
  return capText(raw, MAX_EXCERPT_LINES, MAX_EXCERPT_CHARS)
}

/**
 * Caps and sanitizes a collapsible gate details Markdown block so embedded HTML tags or report
 * markers cannot break out of `<details>` or spoof sticky comment ownership.
 */
export function capDetails(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const sanitized = raw
    .replace(/<!--\s*standards:ci-report:/gi, '&lt;!-- standards:ci-report:')
    .replace(/<\/?(?:details|summary|script|style)\b[^>]*>/gi, (tag) => escapeHtml(tag))
  return capText(sanitized, MAX_DETAILS_LINES, MAX_DETAILS_CHARS)
}

function capText(raw: string | undefined, maxLines: number, maxChars: number): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lines = trimmed.split(/\r?\n/)
  const clippedLines =
    lines.length > maxLines
      ? `${lines.slice(0, maxLines).join('\n')}${TRUNCATION_SUFFIX}`
      : lines.join('\n')
  if (clippedLines.length <= maxChars) return clippedLines
  const head = clippedLines.slice(0, maxChars - TRUNCATION_SUFFIX.length).trimEnd()
  return `${head}${TRUNCATION_SUFFIX}`
}

/** Writes one GateRecord JSON file into `dir` when `dir` is set and non-empty. */
export function writeGateRecord(
  dir: string | undefined,
  input: Omit<GateRecord, 'kind'>,
): string | undefined {
  const targetDir = dir?.trim()
  if (!targetDir) return undefined
  mkdirSync(targetDir, { recursive: true })
  const excerpt = capExcerpt(input.excerpt)
  const details = capDetails(input.details)
  const record: GateRecord = {
    kind: 'gate',
    gate: input.gate,
    status: input.status,
    exitCode: input.exitCode,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    timestamp: input.timestamp,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(details !== undefined ? { details } : {}),
  }
  const safeGate = input.gate.replace(/[^a-z0-9._-]/gi, '_')
  const id = randomBytes(4).toString('hex')
  const baseName = `${record.timestamp}-${process.pid}-${id}-${safeGate}`
  const finalPath = join(targetDir, `${baseName}.json`)
  const partialPath = join(targetDir, `${baseName}.partial`)
  writeFileSync(partialPath, `${JSON.stringify(record)}\n`)
  renameSync(partialPath, finalPath)
  return finalPath
}

/** Reads and strictly validates all `.json` gate records in `dir`. */
export function readReportDir(dir: string | undefined): LoadedReportRecords {
  if (!dir || !existsSync(dir)) return { gates: [], invalid: [] }
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .toSorted()
  const gates: { readonly record: GateRecord; readonly file: string }[] = []
  const invalid: InvalidRecord[] = []
  for (const file of files) {
    loadRecordFile(join(dir, file), file, gates, invalid)
  }
  gates.sort((left, right) => {
    if (left.record.timestamp !== right.record.timestamp) {
      return left.record.timestamp - right.record.timestamp
    }
    return left.file.localeCompare(right.file)
  })
  return {
    gates: gates.map((entry) => entry.record),
    invalid,
  }
}

/** Returns the HTML marker comment used to identify a sticky PR CI report. */
export function markerComment(marker: string): string {
  return `<!-- standards:ci-report:${marker} -->`
}

/** Renders a complete CI summary comment/step summary in Markdown. */
export function renderReport(input: RenderReportInput): string {
  const core: string[] = [markerComment(input.marker), renderHeading(input.status, input.gates)]
  const meta = renderMetadata(input)
  if (meta !== undefined) core.push(meta)
  if (input.gates.length > 0) core.push(renderGateTable(input.gates))
  const statusNote = renderStatusNote(input.status, input.gates, input.runUrl)
  if (statusNote !== undefined) core.push(statusNote)
  const excerpts = renderFailureExcerpts(input.gates)
  if (excerpts.length > 0) core.push(excerpts.join('\n\n'))
  if (input.invalid.length > 0) core.push(renderInvalidRecords(input.invalid))

  const detailBlocks = renderGateDetails(input.gates)
  const finalBlocks = appendFittingDetails(core, detailBlocks, input.maxChars, input.runUrl)
  return `${finalBlocks.join('\n\n')}\n`
}

function renderHeading(status: ReportStatus, gates: readonly GateRecord[]): string {
  const base = `### ${REPORT_HEADING[status]}`
  if (gates.length === 0) return base
  const passed = gates.filter((gate) => gate.status === 'pass').length
  const failed = gates.length - passed
  if (failed === 0) {
    return `${base} · ${passed}/${gates.length} ${gates.length === 1 ? 'gate' : 'gates'}`
  }
  const parts = [`${failed} failed`].concat(passed > 0 ? [`${passed} passed`] : [])
  return `${base} · ${parts.join(', ')}`
}

function loadRecordFile(
  fullPath: string,
  file: string,
  gates: { readonly record: GateRecord; readonly file: string }[],
  invalid: InvalidRecord[],
): void {
  const parsed = parseJsonFile(fullPath)
  if (!parsed.ok) {
    invalid.push({ file, reason: parsed.reason })
    return
  }
  const value = parsed.value
  if (!isPlainObject(value)) {
    invalid.push({ file, reason: 'record must be a JSON object' })
    return
  }
  if (value.kind !== 'gate') {
    invalid.push({ file, reason: `unknown record kind ${JSON.stringify(value.kind)}` })
    return
  }
  const validated = validateGateRecord(value)
  if (!validated.ok) {
    invalid.push({ file, reason: validated.reason })
    return
  }
  gates.push({ record: validated.record, file })
}

function parseJsonFile(
  path: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

function validateGateRecord(
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly record: GateRecord }
  | { readonly ok: false; readonly reason: string } {
  if (typeof raw.gate !== 'string' || raw.gate.trim() === '') {
    return { ok: false, reason: 'gate must be a non-empty string' }
  }
  if (!isGateStatus(raw.status)) {
    return { ok: false, reason: 'status must be pass, findings, or failed' }
  }
  if (typeof raw.exitCode !== 'number' || !Number.isSafeInteger(raw.exitCode) || raw.exitCode < 0) {
    return { ok: false, reason: 'exitCode must be a non-negative integer' }
  }
  if (
    typeof raw.durationMs !== 'number' ||
    !Number.isFinite(raw.durationMs) ||
    raw.durationMs < 0
  ) {
    return { ok: false, reason: 'durationMs must be a non-negative finite number' }
  }
  if (typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp) || raw.timestamp < 0) {
    return { ok: false, reason: 'timestamp must be a non-negative finite number' }
  }
  if (raw.summary !== undefined && typeof raw.summary !== 'string') {
    return { ok: false, reason: 'summary must be a string when present' }
  }
  if (raw.excerpt !== undefined && typeof raw.excerpt !== 'string') {
    return { ok: false, reason: 'excerpt must be a string when present' }
  }
  if (raw.details !== undefined && typeof raw.details !== 'string') {
    return { ok: false, reason: 'details must be a string when present' }
  }
  const excerpt = capExcerpt(raw.excerpt)
  const details = capDetails(raw.details)
  return {
    ok: true,
    record: {
      kind: 'gate',
      gate: raw.gate,
      status: raw.status,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      timestamp: raw.timestamp,
      ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
      ...(excerpt !== undefined ? { excerpt } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  }
}

function renderMetadata(input: RenderReportInput): string | undefined {
  const parts: string[] = []
  if (input.sha !== undefined && input.sha !== '') {
    const shortSha = input.sha.slice(0, 7)
    const commitUrl =
      input.repo !== undefined && input.serverUrl !== undefined
        ? `${input.serverUrl.replace(/\/+$/, '')}/${input.repo}/commit/${encodeURIComponent(input.sha)}`
        : undefined
    parts.push(
      commitUrl !== undefined
        ? `[\`${escapeInlineCode(shortSha)}\`](${commitUrl})`
        : `\`${escapeInlineCode(shortSha)}\``,
    )
  }
  if (input.gates.length > 0) {
    const totalMs = input.gates.reduce((sum, gate) => sum + gate.durationMs, 0)
    parts.push(formatDuration(totalMs))
  }
  if (input.runUrl !== undefined && input.runUrl !== '') {
    parts.push(`[Workflow run](${input.runUrl})`)
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function renderGateTable(gates: readonly GateRecord[]): string {
  const header = ['| | Gate | Result | Time |', '| :-: | :--- | :--- | ---: |']
  const rows = gates.map((gate) => {
    const icon = GATE_STATUS_ICON[gate.status]
    const name = `**${escapeTableCell(gate.gate)}**`
    const details =
      gate.summary !== undefined && gate.summary.trim() !== '' ? escapeTableCell(gate.summary) : '—'
    const duration = formatDuration(gate.durationMs)
    return `| ${icon} | ${name} | ${details} | ${duration} |`
  })
  return header.concat(rows).join('\n')
}

function renderStatusNote(
  status: ReportStatus,
  gates: readonly GateRecord[],
  runUrl: string | undefined,
): string | undefined {
  const runSuffix =
    runUrl !== undefined && runUrl !== '' ? ` See the [workflow run](${runUrl}) for details.` : ''
  if (status === 'failure') {
    if (gates.length === 0) {
      return `> **Note:** No standards gates were recorded before CI failed. A non-standards step (such as install, build, or tests) failed.${runSuffix}`
    }
    if (gates.every((gate) => gate.status === 'pass')) {
      return `> **Note:** Every recorded standards gate passed, but a non-standards step (such as build or tests) failed.${runSuffix}`
    }
    return undefined
  }
  if (gates.length > 0) return undefined
  if (status === 'cancelled') {
    return `> **Note:** CI was cancelled before any standards gates were recorded.${runSuffix}`
  }
  return '> **Note:** No standards gates were recorded for this run.'
}

function renderFailureExcerpts(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    if (gate.status === 'pass') continue
    const excerpt = capExcerpt(gate.excerpt)
    if (excerpt === undefined) continue
    const summaryText = escapeHtml(
      `Failure output: ${gate.gate} (${GATE_STATUS_LABEL[gate.status]})`,
    )
    blocks.push(
      [
        '<details>',
        `<summary>${summaryText}</summary>`,
        '',
        fencedCodeBlock(excerpt),
        '',
        '</details>',
      ].join('\n'),
    )
  }
  return blocks
}

function renderGateDetails(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    const details = capDetails(gate.details)
    if (details === undefined) continue
    const summaryText = escapeHtml(`Details: ${gate.gate}`)
    blocks.push(
      ['<details>', `<summary>${summaryText}</summary>`, '', details, '', '</details>'].join('\n'),
    )
  }
  return blocks
}

function appendFittingDetails(
  core: readonly string[],
  detailBlocks: readonly string[],
  maxChars: number | undefined,
  runUrl: string | undefined,
): string[] {
  if (detailBlocks.length === 0) return Array.from(core)
  if (maxChars === undefined) return core.concat(detailBlocks)
  const out = Array.from(core)
  const runSuffix =
    runUrl !== undefined && runUrl !== ''
      ? ` See the [workflow run](${runUrl}) for full output.`
      : ''
  const omittedNote = `> **Note:** Additional gate details were omitted to stay within the comment size limit.${runSuffix}`
  let length = out.join('\n\n').length + 1
  for (let index = 0; index < detailBlocks.length; index += 1) {
    const block = detailBlocks[index] ?? ''
    const remaining = detailBlocks.length - index - 1
    const reserve = remaining > 0 ? omittedNote.length + 2 : 0
    if (length + block.length + 2 + reserve > maxChars) {
      out.push(omittedNote)
      return out
    }
    out.push(block)
    length += block.length + 2
  }
  return out
}

function renderInvalidRecords(invalid: readonly InvalidRecord[]): string {
  const items = invalid.map(
    (entry) => `- ${inlineCode(entry.file)}: ${escapeTableCell(entry.reason)}`,
  )
  return ['### Invalid report records', ''].concat(items).join('\n')
}

/** Wraps text in a fenced code block using enough backticks that embedded fences cannot close it. */
export function fencedCodeBlock(text: string): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
  return `${fence}text\n${text}\n${fence}`
}

/** Formats a duration in milliseconds compactly for the gate table. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = ((ms % 60_000) / 1000).toFixed(1)
  return `${minutes}m ${seconds}s`
}

/** Escapes Markdown, HTML, and GFM autolink syntax so table cells render strictly as literal text. */
export function escapeTableCell(text: string): string {
  return escapeHtml(flattenLine(text))
    .replace(/[\\|`*_[\]~]/g, (char) => `\\${char}`)
    .replaceAll('://', '&#58;//')
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}&#46;`)
    .replaceAll('@', '&#64;')
}

function inlineCode(text: string): string {
  const ticks = '`'.repeat(longestBacktickRun(text) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${ticks}${pad}${text}${pad}${ticks}`
}

function longestBacktickRun(text: string): number {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) {
    const length = match[0].length
    if (length > longest) longest = length
  }
  return longest
}

function escapeInlineCode(text: string): string {
  return text.replace(/[`\r\n]/g, '')
}

function flattenLine(text: string): string {
  return text.replace(/(?:\r\n|\r|\n)+/g, ' ').trim()
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
