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
import { ElementType, parseDocument } from 'htmlparser2'
import { marked, type Token } from 'marked'
import {
  envProducerAttempt,
  envProducerJob,
  validateGateMetrics,
  validateProducerAttempt,
  validateProducerJob,
  type ArtifactScope,
  type ArtifactSize,
  type ComplexityHotspot,
  type ComplexityScopeKind,
  type ComplexitySnapshot,
  type GateMetrics,
} from './report-metrics.ts'

export type {
  ArtifactScope,
  ArtifactSize,
  ComplexityHotspot,
  ComplexityScopeKind,
  ComplexitySnapshot,
  GateMetrics,
}

export const GATE_STATUS = {
  pass: 'pass',
  findings: 'findings',
  failed: 'failed',
} as const
export type GateStatus = (typeof GATE_STATUS)[keyof typeof GATE_STATUS]

export const REPORT_STATUS = {
  success: 'success',
  failure: 'failure',
  cancelled: 'cancelled',
} as const
export type ReportStatus = (typeof REPORT_STATUS)[keyof typeof REPORT_STATUS]

export interface GateRecord {
  readonly kind: 'gate'
  readonly gate: string
  readonly status: GateStatus
  readonly exitCode: number
  readonly durationMs: number
  readonly durationMeasured?: boolean
  readonly timestamp: number
  readonly summary?: string
  readonly excerpt?: string
  readonly warnings?: string
  readonly details?: string
  readonly metrics?: GateMetrics
  readonly producerJob?: string
  readonly producerAttempt?: number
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
  readonly metrics?: GateMetrics
  readonly producerJob?: string
  readonly producerAttempt?: number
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
  readonly baselineGateP50Ms?: Readonly<Record<string, number>>
  readonly currentAttempt?: number
}

const MAX_SUMMARY_CHARS = 500
const MAX_EXCERPT_LINES = 30
const MAX_EXCERPT_CHARS = 2000
export const MAX_WARNINGS_LINES = 80
export const MAX_WARNINGS_CHARS = 6_000
export const MAX_DETAILS_LINES = 200
export const MAX_DETAILS_CHARS = 16_000
export const MAX_COMMENT_CHARS = 60_000
const TRUNCATION_SUFFIX = '\n... (truncated)'
const REPORT_BOT_LOGIN = 'github-actions[bot]'
const REPORT_APP_SLUG = 'github-actions'
const REPORT_MARKER_LINE = /^<!-- standards:ci-report:[a-z0-9._-]+ -->$/
const DETAIL_PROBE_SENTINEL = 'standards-detail-probe-cell'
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

function capSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const flat = flattenLine(raw)
  if (flat === '') return undefined
  if (flat.length <= MAX_SUMMARY_CHARS) return flat
  return `${flat.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`
}

/** Caps an excerpt to at most 30 lines and 2000 characters, trimming surrounding blank lines. */
export function capExcerpt(raw: string | undefined): string | undefined {
  return capText(raw, MAX_EXCERPT_LINES, MAX_EXCERPT_CHARS)?.text
}

/** Caps warning text to at most 80 lines and 6000 characters (counting any truncation suffix). */
export function capWarnings(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lines = trimmed.split(/\r\n|\n|\r/)
  let body = lines.join('\n')
  if (lines.length > MAX_WARNINGS_LINES) {
    body = `${lines.slice(0, MAX_WARNINGS_LINES - 1).join('\n')}${TRUNCATION_SUFFIX}`
  }
  if (body.length > MAX_WARNINGS_CHARS) {
    const head = body.slice(0, MAX_WARNINGS_CHARS - TRUNCATION_SUFFIX.length).trimEnd()
    body = `${head}${TRUNCATION_SUFFIX}`
  }
  return body
}

function capDetails(raw: string | undefined): string | undefined {
  return capText(raw, MAX_DETAILS_LINES, MAX_DETAILS_CHARS)?.text
}

function capText(
  raw: string | undefined,
  maxLines: number,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lines = trimmed.split(/\r\n|\n|\r/)
  let truncated = false
  let body = lines.join('\n')
  if (lines.length > maxLines) {
    body = `${lines.slice(0, maxLines).join('\n')}${TRUNCATION_SUFFIX}`
    truncated = true
  }
  if (body.length > maxChars) {
    const head = body.slice(0, maxChars - TRUNCATION_SUFFIX.length).trimEnd()
    body = `${head}${TRUNCATION_SUFFIX}`
    truncated = true
  }
  return { text: body, truncated }
}

/** Returns true when a GitHub issue comment is owned by `standards report` (bot + first-line marker). */
export function isReportOwnedComment(item: Record<string, unknown>, marker?: string): boolean {
  if (!isPlainObject(item.user)) return false
  if (item.user.login !== REPORT_BOT_LOGIN || item.user.type !== 'Bot') return false
  if (!isActionsApp(item.performed_via_github_app)) return false
  if (typeof item.body !== 'string') return false
  const firstLine = item.body.split(/\r\n|\n|\r/, 1)[0] ?? ''
  return marker !== undefined
    ? firstLine === markerComment(marker)
    : REPORT_MARKER_LINE.test(firstLine)
}

function isActionsApp(value: unknown): boolean {
  if (value === undefined || value === null) return true
  return isPlainObject(value) && value.slug === REPORT_APP_SLUG
}

/** Writes one GateRecord JSON file into `dir` when `dir` is set and non-empty. */
export function writeGateRecord(
  dir: string | undefined,
  input: Omit<GateRecord, 'kind'>,
): string | undefined {
  const targetDir = dir?.trim()
  if (!targetDir) return undefined
  mkdirSync(targetDir, { recursive: true })
  const summary = capSummary(input.summary)
  const excerpt = capExcerpt(input.excerpt)
  const warnings = capWarnings(input.warnings)
  const details = capDetails(input.details)
  const metrics = resolveWriteMetrics(input.metrics)
  if (warnings !== undefined && (metrics?.warnings === undefined || metrics.warnings < 1)) {
    throw new Error('warnings text requires a positive metrics.warnings count')
  }
  const producerJob = resolveWriteProducerJob(input.producerJob)
  const producerAttempt = resolveWriteProducerAttempt(input.producerAttempt)
  const record: GateRecord = {
    kind: 'gate',
    gate: input.gate,
    status: input.status,
    exitCode: input.exitCode,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    ...(input.durationMeasured === false ? { durationMeasured: false } : {}),
    timestamp: input.timestamp,
    ...(summary !== undefined ? { summary } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
    ...(producerJob !== undefined ? { producerJob } : {}),
    ...(producerAttempt !== undefined ? { producerAttempt } : {}),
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

function resolveWriteMetrics(raw: GateMetrics | undefined): GateMetrics | undefined {
  if (raw === undefined) return undefined
  const validated = validateGateMetrics(raw)
  if (!validated.ok) throw new Error(validated.reason)
  return validated.value
}

function resolveWriteProducerJob(raw: string | undefined): string | undefined {
  if (raw === undefined) return envProducerJob()
  const validated = validateProducerJob(raw)
  if (!validated.ok) throw new Error(validated.reason)
  return validated.value
}

function resolveWriteProducerAttempt(raw: number | undefined): number | undefined {
  if (raw === undefined) return envProducerAttempt()
  const validated = validateProducerAttempt(raw)
  if (!validated.ok) throw new Error(validated.reason)
  return validated.value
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
  const header: string[] = [markerComment(input.marker), renderHeading(input.status, input.gates)]
  const meta = renderMetadata(input)
  if (meta !== undefined) header.push(meta)

  const core = Array.from(header)
  if (input.gates.length > 0) {
    core.push(renderGateTable(input.gates, input.baselineGateP50Ms, input.currentAttempt))
  }
  const statusNote = renderStatusNote(input.status, input.gates, input.runUrl)
  if (statusNote !== undefined) core.push(statusNote)
  const excerpts = renderFailureExcerpts(input.gates)
  if (excerpts.length > 0) core.push(excerpts.join('\n\n'))
  if (input.invalid.length > 0) core.push(renderInvalidRecords(input.invalid))

  const warningBlocks = renderWarningBlocks(input.gates)
  const slowestTestBlocks = renderSlowestTestBlocks(input.gates)
  const detailBlocks = warningBlocks.concat(slowestTestBlocks, renderGateDetails(input.gates))
  return fitReportText(header, core, detailBlocks, input.maxChars, input.runUrl)
}

function renderHeading(status: ReportStatus, gates: readonly GateRecord[]): string {
  const base = `### ${REPORT_HEADING[status]}`
  if (gates.length === 0) return base
  const passed = gates.filter((gate) => gate.status === GATE_STATUS.pass).length
  const failed = gates.length - passed
  const totalWarnings = gates.reduce((sum, gate) => sum + (gate.metrics?.warnings ?? 0), 0)
  const warningSuffix = totalWarnings > 0 ? ` · ${formatWarningCount(totalWarnings)}` : ''
  if (failed === 0) {
    return `${base} · ${passed}/${gates.length} ${gates.length === 1 ? 'gate' : 'gates'}${warningSuffix}`
  }
  const parts = [`${failed} failed`].concat(passed > 0 ? [`${passed} passed`] : [])
  return `${base} · ${parts.join(', ')}${warningSuffix}`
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
  if (raw.durationMeasured !== undefined && typeof raw.durationMeasured !== 'boolean') {
    return { ok: false, reason: 'durationMeasured must be a boolean when present' }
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
  if (raw.warnings !== undefined && typeof raw.warnings !== 'string') {
    return { ok: false, reason: 'warnings must be a string when present' }
  }
  if (raw.details !== undefined && typeof raw.details !== 'string') {
    return { ok: false, reason: 'details must be a string when present' }
  }
  const metrics = raw.metrics !== undefined ? validateGateMetrics(raw.metrics) : undefined
  if (metrics !== undefined && !metrics.ok) return metrics
  const producerJob =
    raw.producerJob !== undefined ? validateProducerJob(raw.producerJob) : undefined
  if (producerJob !== undefined && !producerJob.ok) return producerJob
  const producerAttempt =
    raw.producerAttempt !== undefined ? validateProducerAttempt(raw.producerAttempt) : undefined
  if (producerAttempt !== undefined && !producerAttempt.ok) return producerAttempt
  const summary = capSummary(raw.summary)
  const excerpt = capExcerpt(raw.excerpt)
  const warnings = capWarnings(raw.warnings)
  if (
    warnings !== undefined &&
    (metrics?.value.warnings === undefined || metrics.value.warnings < 1)
  ) {
    return { ok: false, reason: 'warnings text requires a positive metrics.warnings count' }
  }
  const details = capDetails(raw.details)
  return {
    ok: true,
    record: {
      kind: 'gate',
      gate: raw.gate,
      status: raw.status,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      ...(raw.durationMeasured === false ? { durationMeasured: false } : {}),
      timestamp: raw.timestamp,
      ...(summary !== undefined ? { summary } : {}),
      ...(excerpt !== undefined ? { excerpt } : {}),
      ...(warnings !== undefined ? { warnings } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(metrics !== undefined ? { metrics: metrics.value } : {}),
      ...(producerJob !== undefined ? { producerJob: producerJob.value } : {}),
      ...(producerAttempt !== undefined ? { producerAttempt: producerAttempt.value } : {}),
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

const MIN_DELTA_MS = 1_000
const MIN_DELTA_PCT = 20

function renderGateTable(
  gates: readonly GateRecord[],
  baselineGateP50Ms?: Readonly<Record<string, number>>,
  currentAttempt?: number,
): string {
  const header = ['| | Gate | Result | Time |', '| :-: | :--- | :--- | ---: |']
  const gateCounts = countGatesByName(gates)
  const rows = gates.map((gate) => {
    const icon = GATE_STATUS_ICON[gate.status]
    const name = `**${escapeTableCell(gate.gate)}**`
    const details = renderGateResultCell(gate)
    const duration = formatGateDuration(gate, gateCounts, baselineGateP50Ms, currentAttempt)
    return `| ${icon} | ${name} | ${details} | ${duration} |`
  })
  return header.concat(rows).join('\n')
}

function countGatesByName(gates: readonly GateRecord[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const gate of gates) {
    counts.set(gate.gate, (counts.get(gate.gate) ?? 0) + 1)
  }
  return counts
}

function formatGateDuration(
  gate: GateRecord,
  gateCounts: ReadonlyMap<string, number>,
  baselineGateP50Ms: Readonly<Record<string, number>> | undefined,
  currentAttempt: number | undefined,
): string {
  const base = formatDuration(gate.durationMs)
  if (gate.durationMeasured === false) return base
  if (baselineGateP50Ms === undefined) return base
  if ((gateCounts.get(gate.gate) ?? 0) > 1) return base
  if (
    gate.producerAttempt !== undefined &&
    currentAttempt !== undefined &&
    gate.producerAttempt !== currentAttempt
  ) {
    return base
  }
  if (!Object.hasOwn(baselineGateP50Ms, gate.gate)) return base
  const p50Ms = baselineGateP50Ms[gate.gate]
  if (p50Ms === undefined || !Number.isFinite(p50Ms) || p50Ms <= 0) return base
  const deltaMs = gate.durationMs - p50Ms
  if (Math.abs(deltaMs) < MIN_DELTA_MS) return base
  if (Math.abs(deltaMs) * 100 < MIN_DELTA_PCT * p50Ms) return base
  const pct = Math.round((deltaMs / p50Ms) * 100)
  const sign = pct >= 0 ? `+${pct}%` : `${pct}%`
  return `${base} (${sign})`
}

function renderGateResultCell(gate: GateRecord): string {
  const parts: string[] = []
  const summary = capSummary(gate.summary)
  if (summary !== undefined) parts.push(escapeTableCell(summary))
  const testBadge = formatTestAnnotations(gate.metrics?.tests)
  if (testBadge !== undefined) parts.push(testBadge)
  if (gate.metrics?.cache !== undefined) parts.push(`cache: ${gate.metrics.cache}`)
  const warnings = gate.metrics?.warnings
  if (warnings !== undefined && warnings > 0) {
    parts.push(`⚠️ ${formatWarningCount(warnings)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : '—'
}

function formatTestAnnotations(tests: GateMetrics['tests']): string | undefined {
  if (tests === undefined) return undefined
  const items: string[] = []
  if (tests.skipped !== undefined && tests.skipped > 0) items.push(`${tests.skipped} skipped`)
  if (tests.todo !== undefined && tests.todo > 0) items.push(`${tests.todo} todo`)
  if (tests.retried !== undefined && tests.retried > 0) items.push(`${tests.retried} retried`)
  return items.length > 0 ? items.join(', ') : undefined
}

function formatWarningCount(count: number): string {
  return `${count} ${count === 1 ? 'warning' : 'warnings'}`
}

function renderStatusNote(
  status: ReportStatus,
  gates: readonly GateRecord[],
  runUrl: string | undefined,
): string | undefined {
  const runSuffix =
    runUrl !== undefined && runUrl !== '' ? ` See the [workflow run](${runUrl}) for details.` : ''
  if (status === REPORT_STATUS.failure) {
    if (gates.length === 0) {
      return `> **Note:** No standards gates were recorded before CI failed. A non-standards step (such as install, build, or tests) failed.${runSuffix}`
    }
    if (gates.every((gate) => gate.status === GATE_STATUS.pass)) {
      return `> **Note:** Every recorded standards gate passed, but a non-standards step (such as build or tests) failed.${runSuffix}`
    }
    return undefined
  }
  if (gates.length > 0) return undefined
  if (status === REPORT_STATUS.cancelled) {
    return `> **Note:** CI was cancelled before any standards gates were recorded.${runSuffix}`
  }
  return '> **Note:** No standards gates were recorded for this run.'
}

function renderFailureExcerpts(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    if (gate.status === GATE_STATUS.pass) continue
    const excerpt = capExcerpt(gate.excerpt)
    if (excerpt === undefined) continue
    const summaryText = escapeHtml(
      flattenLine(`Failure output: ${gate.gate} (${GATE_STATUS_LABEL[gate.status]})`),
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

function renderWarningBlocks(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    const warningsCount = gate.metrics?.warnings
    if (warningsCount === undefined || warningsCount < 1) continue
    const warnings = capWarnings(gate.warnings)
    if (warnings === undefined) continue
    const summaryText = escapeHtml(flattenLine(`Warnings: ${gate.gate} (${warningsCount})`))
    blocks.push(
      [
        '<details>',
        `<summary>${summaryText}</summary>`,
        '',
        fencedCodeBlock(warnings),
        '',
        '</details>',
      ].join('\n'),
    )
  }
  return blocks
}

function renderSlowestTestBlocks(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    const slowest = gate.metrics?.tests?.slowest
    if (slowest === undefined || slowest.length === 0) continue
    const summaryText = escapeHtml(flattenLine(`Slowest tests: ${gate.gate}`))
    const rows = slowest.map(
      (entry) => `| ${escapeTableCell(entry.path)} | ${formatDuration(entry.durationMs)} |`,
    )
    const table = ['| File | Duration |', '| :--- | ---: |'].concat(rows).join('\n')
    blocks.push(
      ['<details>', `<summary>${summaryText}</summary>`, '', table, '', '</details>'].join('\n'),
    )
  }
  return blocks
}

function renderGateDetails(gates: readonly GateRecord[]): string[] {
  const blocks: string[] = []
  for (const gate of gates) {
    const capped = capText(gate.details, MAX_DETAILS_LINES, MAX_DETAILS_CHARS)
    if (capped === undefined) continue
    const summaryText = escapeHtml(flattenLine(`Details: ${gate.gate}`))
    const safeBody = isSafeMarkdownDetails(capped.text, capped.truncated)
      ? capped.text
      : fencedCodeBlock(capped.text)
    blocks.push(
      ['<details>', `<summary>${summaryText}</summary>`, '', safeBody, '', '</details>'].join('\n'),
    )
  }
  return blocks
}

type DomNode = ReturnType<typeof parseDocument>['children'][number]

function isSafeMarkdownDetails(text: string, truncated: boolean): boolean {
  if (truncated || text.endsWith(TRUNCATION_SUFFIX)) return false
  if (hasRawHtmlToken(marked.lexer(text, { gfm: true }))) return false
  const probe = [
    '<details>',
    '<summary>probe</summary>',
    '',
    text,
    '',
    '</details>',
    '',
    '<details>',
    '<summary>next</summary>',
    '',
    '| col | val |',
    '| --- | --- |',
    `| ${DETAIL_PROBE_SENTINEL} | ok |`,
    '',
    '</details>',
  ].join('\n')
  const doc = parseDocument(marked.parse(probe, { gfm: true, async: false }))
  const top = doc.children.filter(isSignificantDomNode)
  if (top.length !== 2) return false
  const [first, second] = top
  if (first === undefined || second === undefined) return false
  if (!isTagNode(first, 'details') || !isTagNode(second, 'details')) return false
  return containsSentinelTable(second)
}

function hasRawHtmlToken(tokens: readonly Token[]): boolean {
  for (const token of tokens) {
    if (tokenHasRawHtml(token)) return true
  }
  return false
}

function tokenHasRawHtml(token: Token): boolean {
  if (token.type === 'html') return true
  if ('tokens' in token && Array.isArray(token.tokens) && hasRawHtmlToken(token.tokens)) {
    return true
  }
  if ('items' in token && Array.isArray(token.items) && hasRawHtmlToken(token.items)) {
    return true
  }
  if (token.type === 'table') {
    return tableHasRawHtml(token.header, token.rows)
  }
  return false
}

function tableHasRawHtml(
  header: readonly { readonly tokens: readonly Token[] }[],
  rows: readonly (readonly { readonly tokens: readonly Token[] }[])[],
): boolean {
  if (header.some((cell) => hasRawHtmlToken(cell.tokens))) return true
  return rows.some((row) => row.some((cell) => hasRawHtmlToken(cell.tokens)))
}

function isSignificantDomNode(node: DomNode): boolean {
  if (node.type === ElementType.Tag || node.type === ElementType.Comment) return true
  return node.type === ElementType.Text && node.data.trim() !== ''
}

function isTagNode(node: DomNode | undefined, name: string): boolean {
  return node !== undefined && node.type === ElementType.Tag && node.name === name
}

function containsSentinelTable(node: DomNode): boolean {
  if (node.type === ElementType.Tag && node.name === 'table') {
    return containsSentinelCell(node)
  }
  if (!('children' in node) || !Array.isArray(node.children)) return false
  return node.children.some(containsSentinelTable)
}

function containsSentinelCell(node: DomNode): boolean {
  if (node.type === ElementType.Tag && node.name === 'td') {
    return extractDomText(node).trim() === DETAIL_PROBE_SENTINEL
  }
  if (!('children' in node) || !Array.isArray(node.children)) return false
  return node.children.some(containsSentinelCell)
}

function extractDomText(node: DomNode): string {
  if (node.type === ElementType.Text) return node.data
  if (!('children' in node) || !Array.isArray(node.children)) return ''
  return node.children.map(extractDomText).join('')
}

function fitReportText(
  header: readonly string[],
  core: readonly string[],
  detailBlocks: readonly string[],
  maxChars: number | undefined,
  runUrl: string | undefined,
): string {
  const all = core.concat(detailBlocks)
  if (maxChars === undefined) return formatBlocks(all)
  if (maxChars <= 0) return ''
  if (joinedLength(all) <= maxChars) return formatBlocks(all)
  const runSuffix =
    runUrl !== undefined && runUrl !== ''
      ? ` See the [workflow run](${runUrl}) for full output.`
      : ''
  if (joinedLength(core) > maxChars) {
    return renderCompactFallback(header, maxChars, runSuffix)
  }
  const omittedNote = `> **Note:** Additional gate details were omitted to stay within the comment size limit.${runSuffix}`
  return formatBlocks(appendFittingDetails(core, detailBlocks, maxChars, omittedNote))
}

function appendFittingDetails(
  core: readonly string[],
  detailBlocks: readonly string[],
  maxChars: number,
  omittedNote: string,
): string[] {
  const out = Array.from(core)
  let length = joinedLength(out)
  const noteOverhead = omittedNote.length + 2
  for (const block of detailBlocks) {
    if (length + block.length + 2 + noteOverhead > maxChars) {
      return appendIfFits(out, omittedNote, length, maxChars)
    }
    out.push(block)
    length += block.length + 2
  }
  return appendIfFits(out, omittedNote, length, maxChars)
}

function appendIfFits(out: string[], note: string, length: number, maxChars: number): string[] {
  if (length + note.length + 2 <= maxChars) out.push(note)
  return out
}

function renderCompactFallback(
  header: readonly string[],
  maxChars: number,
  runSuffix: string,
): string {
  const note = `> **Note:** CI report exceeded the comment size limit.${runSuffix}`
  const heading = header[1] ?? ''
  const candidates: readonly (readonly string[])[] = [
    header.concat([note]),
    header,
    header.slice(0, 2),
    header.slice(0, 1),
    [heading],
  ]
  for (const candidate of candidates) {
    if (joinedLength(candidate) <= maxChars) return formatBlocks(candidate)
  }
  if (maxChars === 1) return heading.slice(0, 1)
  return `${heading.slice(0, maxChars - 1)}\n`
}

function formatBlocks(blocks: readonly string[]): string {
  return `${blocks.join('\n\n')}\n`
}

function joinedLength(blocks: readonly string[]): number {
  return blocks.join('\n\n').length + 1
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
