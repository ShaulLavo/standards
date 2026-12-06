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

type GateStatus = 'pass' | 'findings' | 'failed'
type SectionStatus = GateStatus | 'info'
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
}

export interface SectionRecord {
  readonly kind: 'section'
  readonly id: string
  readonly title: string
  readonly status: SectionStatus
  readonly markdown: string
  readonly order?: number
}

interface InvalidRecord {
  readonly file: string
  readonly reason: string
}

interface LoadedReportRecords {
  readonly gates: readonly GateRecord[]
  readonly sections: readonly SectionRecord[]
  readonly invalid: readonly InvalidRecord[]
}

interface GateNote {
  readonly summary: string
  readonly excerpt?: string
}

interface RenderReportInput {
  readonly status: ReportStatus
  readonly marker: string
  readonly gates: readonly GateRecord[]
  readonly sections: readonly SectionRecord[]
  readonly invalid: readonly InvalidRecord[]
  readonly sha?: string
  readonly repo?: string
  readonly serverUrl?: string
  readonly runUrl?: string
}

const MAX_EXCERPT_LINES = 30
const MAX_EXCERPT_CHARS = 2000
const TRUNCATION_SUFFIX = '\n... (truncated)'
const GATE_STATUSES = new Set<string>(['pass', 'findings', 'failed'])
const SECTION_STATUSES = new Set<string>(['pass', 'findings', 'failed', 'info'])
const TOP_LEVEL_VERDICT = /^\s*(?:Verdict:|(?:APPROVE|CHANGES REQUESTED)\s+@\s+[0-9a-f]{40}\s*$)/i

function isGateStatus(value: unknown): value is GateStatus {
  return typeof value === 'string' && GATE_STATUSES.has(value)
}

function isSectionStatus(value: unknown): value is SectionStatus {
  return typeof value === 'string' && SECTION_STATUSES.has(value)
}

const REPORT_HEADING: Readonly<Record<ReportStatus, string>> = {
  success: 'CI Passed',
  failure: 'CI Failed',
  cancelled: 'CI Cancelled',
}

const GATE_STATUS_LABEL: Readonly<Record<GateStatus, string>> = {
  pass: 'Pass',
  findings: 'Findings',
  failed: 'Failed',
}

const SECTION_STATUS_LABEL: Readonly<Record<SectionStatus, string>> = {
  pass: 'Pass',
  findings: 'Findings',
  failed: 'Failed',
  info: 'Info',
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
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lines = trimmed.split(/\r?\n/)
  const clippedLines =
    lines.length > MAX_EXCERPT_LINES
      ? `${lines.slice(0, MAX_EXCERPT_LINES).join('\n')}${TRUNCATION_SUFFIX}`
      : lines.join('\n')
  if (clippedLines.length <= MAX_EXCERPT_CHARS) return clippedLines
  const head = clippedLines.slice(0, MAX_EXCERPT_CHARS - TRUNCATION_SUFFIX.length).trimEnd()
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
  const record: GateRecord = {
    kind: 'gate',
    gate: input.gate,
    status: input.status,
    exitCode: input.exitCode,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    timestamp: input.timestamp,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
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

/** Reads and strictly validates all `.json` gate and section records in `dir`. */
export function readReportDir(dir: string | undefined): LoadedReportRecords {
  if (!dir || !existsSync(dir)) return { gates: [], sections: [], invalid: [] }
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .toSorted()
  const gates: { readonly record: GateRecord; readonly file: string }[] = []
  const sections: SectionRecord[] = []
  const invalid: InvalidRecord[] = []
  for (const file of files) {
    loadRecordFile(join(dir, file), file, gates, sections, invalid)
  }
  gates.sort((left, right) => {
    if (left.record.timestamp !== right.record.timestamp) {
      return left.record.timestamp - right.record.timestamp
    }
    return left.file.localeCompare(right.file)
  })
  sections.sort(compareSections)
  return {
    gates: gates.map((entry) => entry.record),
    sections,
    invalid,
  }
}

/** Returns the HTML marker comment used to identify a sticky PR CI report. */
export function markerComment(marker: string): string {
  return `<!-- standards:ci-report:${marker} -->`
}

/** Renders a complete CI summary comment/step summary in Markdown. */
export function renderReport(input: RenderReportInput): string {
  const blocks: string[] = [markerComment(input.marker), `## ${REPORT_HEADING[input.status]}`]
  const meta = renderMetadata(input)
  if (meta !== undefined) blocks.push(meta)
  if (input.gates.length > 0) blocks.push(renderGateTable(input.gates))
  const statusNote = renderStatusNote(input.status, input.gates, input.runUrl)
  if (statusNote !== undefined) blocks.push(statusNote)
  const excerpts = renderFailureExcerpts(input.gates)
  if (excerpts.length > 0) blocks.push(excerpts.join('\n\n'))
  if (input.sections.length > 0) blocks.push(renderSections(input.sections))
  if (input.invalid.length > 0) blocks.push(renderInvalidRecords(input.invalid))
  return `${blocks.join('\n\n')}\n`
}

function loadRecordFile(
  fullPath: string,
  file: string,
  gates: { readonly record: GateRecord; readonly file: string }[],
  sections: SectionRecord[],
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
  if (value.kind === 'gate') {
    const validated = validateGateRecord(value)
    if (!validated.ok) {
      invalid.push({ file, reason: validated.reason })
      return
    }
    gates.push({ record: validated.record, file })
    return
  }
  if (value.kind === 'section') {
    const validated = validateSectionRecord(value)
    if (!validated.ok) {
      invalid.push({ file, reason: validated.reason })
      return
    }
    sections.push(validated.record)
    return
  }
  invalid.push({ file, reason: `unknown record kind ${JSON.stringify(value.kind)}` })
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
  const excerpt = capExcerpt(raw.excerpt)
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
    },
  }
}

function validateSectionRecord(
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly record: SectionRecord }
  | { readonly ok: false; readonly reason: string } {
  if (typeof raw.id !== 'string' || raw.id.trim() === '') {
    return { ok: false, reason: 'id must be a non-empty string' }
  }
  if (typeof raw.title !== 'string' || raw.title.trim() === '') {
    return { ok: false, reason: 'title must be a non-empty string' }
  }
  if (!isSectionStatus(raw.status)) {
    return { ok: false, reason: 'status must be pass, findings, failed, or info' }
  }
  if (typeof raw.markdown !== 'string') {
    return { ok: false, reason: 'markdown must be a string' }
  }
  if (raw.order !== undefined && (typeof raw.order !== 'number' || !Number.isFinite(raw.order))) {
    return { ok: false, reason: 'order must be a finite number when present' }
  }
  return {
    ok: true,
    record: {
      kind: 'section',
      id: raw.id,
      title: raw.title,
      status: raw.status,
      markdown: raw.markdown,
      ...(raw.order !== undefined ? { order: raw.order } : {}),
    },
  }
}

function compareSections(left: SectionRecord, right: SectionRecord): number {
  const leftOrder = left.order ?? Number.POSITIVE_INFINITY
  const rightOrder = right.order ?? Number.POSITIVE_INFINITY
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
  return left.id.localeCompare(right.id)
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
        ? `Commit [\`${escapeInlineCode(shortSha)}\`](${commitUrl})`
        : `Commit \`${escapeInlineCode(shortSha)}\``,
    )
  }
  if (input.runUrl !== undefined && input.runUrl !== '') {
    parts.push(`[Workflow run](${input.runUrl})`)
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function renderGateTable(gates: readonly GateRecord[]): string {
  const header = ['| Gate | Status | Details | Duration |', '| --- | --- | --- | --- |']
  const rows = gates.map((gate) => {
    const name = inlineCode(escapeTableCell(gate.gate))
    const status = GATE_STATUS_LABEL[gate.status]
    const details =
      gate.summary !== undefined && gate.summary.trim() !== '' ? escapeTableCell(gate.summary) : '—'
    const duration = formatDuration(gate.durationMs)
    return `| ${name} | ${status} | ${details} | ${duration} |`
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

function renderSections(sections: readonly SectionRecord[]): string {
  return sections
    .map((section) => {
      const heading =
        section.status === 'info'
          ? `### ${flattenLine(section.title)}`
          : `### ${flattenLine(section.title)} (${SECTION_STATUS_LABEL[section.status]})`
      const body = sanitizeSectionMarkdown(section.markdown.trim())
      return body === '' ? heading : `${heading}\n\n${body}`
    })
    .join('\n\n')
}

function renderInvalidRecords(invalid: readonly InvalidRecord[]): string {
  const items = invalid.map((entry) => `- ${inlineCode(entry.file)}: ${flattenLine(entry.reason)}`)
  return ['### Invalid report records', ''].concat(items).join('\n')
}

/** Prevents custom section bodies from emitting top-level verdict paragraphs recognized by `standards merge`. */
function sanitizeSectionMarkdown(markdown: string): string {
  if (markdown === '') return ''
  return markdown
    .split(/\r?\n/)
    .map((line) => (TOP_LEVEL_VERDICT.test(line) ? `> ${line}` : line))
    .join('\n')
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

/** Escapes Markdown table cell delimiters and flattens newlines to spaces. */
export function escapeTableCell(text: string): string {
  return flattenLine(text).replace(/\|/g, '\\|')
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
  return text.replace(/\r?\n+/g, ' ').trim()
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
