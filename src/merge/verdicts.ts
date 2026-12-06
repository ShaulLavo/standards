import { isRecord } from '../files.ts'

type VerdictKind = 'approve' | 'changes-requested'

export interface ParsedVerdict {
  readonly kind: VerdictKind
  readonly sha?: string
  readonly author: string
  readonly association: string
  readonly timestamp: string
  readonly timestampMs: number
  readonly source: 'review' | 'comment'
  readonly id: number
  readonly lineIndex: number
}

interface VerdictSummary {
  readonly latestWriter: ParsedVerdict | undefined
  readonly ignoredNonWriterApprovals: readonly ParsedVerdict[]
}

export type VerdictParseResult =
  | { readonly ok: true; readonly summary: VerdictSummary }
  | { readonly ok: false; readonly errors: readonly string[] }

const WRITER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const SKIPPED_REVIEW_STATES = new Set(['PENDING', 'DISMISSED'])
const FULL_SHA = /^[0-9a-f]{40}$/
const VERDICT_LINE = /^(?:Verdict:\s*)?(APPROVE|CHANGES REQUESTED) @ ([0-9a-f]{40})$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const INDENTED_CODE = /^(?: {4}|\t)/
const BLOCKQUOTE = /^ {0,3}>/

interface BodyVerdict {
  readonly kind: VerdictKind
  readonly sha: string
  readonly lineIndex: number
}

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
}

/**
 * Parses GitHub PR reviews and issue comments into chronological verdict events.
 * Only authors with write access (OWNER, MEMBER, COLLABORATOR) count as reviewers.
 */
export function parseVerdicts(rawReviews: unknown, rawComments: unknown): VerdictParseResult {
  const errors: string[] = []
  const events: ParsedVerdict[] = []
  collectReviews(rawReviews, events, errors)
  collectComments(rawComments, events, errors)
  if (errors.length > 0) return { ok: false, errors }
  const writerEvents = events.filter((event) => WRITER_ASSOCIATIONS.has(event.association))
  writerEvents.sort(compareVerdicts)
  const ignoredNonWriterApprovals = events
    .filter((event) => !WRITER_ASSOCIATIONS.has(event.association) && event.kind === 'approve')
    .toSorted(compareVerdicts)
  return {
    ok: true,
    summary: {
      latestWriter: writerEvents.at(-1),
      ignoredNonWriterApprovals,
    },
  }
}

/** Extracts standalone verdict lines outside fenced code blocks, indented code and blockquotes. */
function extractBodyVerdicts(body: string): BodyVerdict[] {
  const verdicts: BodyVerdict[] = []
  let fence: FenceState | null = null
  const lines = body.split(/\r?\n/)
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    if (fence !== null) {
      fence = closesFence(line, fence) ? null : fence
      continue
    }
    const opened = opensFence(line)
    if (opened !== null) {
      fence = opened
      continue
    }
    const verdict = matchVerdictLine(line, lineIndex)
    if (verdict !== null) verdicts.push(verdict)
  }
  return verdicts
}

function opensFence(line: string): FenceState | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) return null
  const marker = match[1] ?? ''
  const rest = match[2] ?? ''
  const char = marker[0]
  if (char !== '`' && char !== '~') return null
  // Per CommonMark, a backtick code fence info string cannot contain backticks.
  if (char === '`' && rest.includes('`')) return null
  return { char, length: marker.length }
}

function closesFence(line: string, fence: FenceState): boolean {
  const match = FENCE_CLOSE.exec(line)
  if (!match) return false
  const marker = match[1] ?? ''
  return marker[0] === fence.char && marker.length >= fence.length
}

function matchVerdictLine(line: string, lineIndex: number): BodyVerdict | null {
  if (INDENTED_CODE.test(line) || BLOCKQUOTE.test(line)) return null
  const match = VERDICT_LINE.exec(line.trim())
  if (!match) return null
  const label = match[1]
  const sha = match[2] ?? ''
  return {
    kind: label === 'APPROVE' ? 'approve' : 'changes-requested',
    sha,
    lineIndex,
  }
}

function collectReviews(raw: unknown, events: ParsedVerdict[], errors: string[]): void {
  if (!Array.isArray(raw)) {
    errors.push('pull request reviews response must be a JSON array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    parseOneReview(raw[index], index + 1, events, errors)
  }
}

function parseOneReview(
  item: unknown,
  position: number,
  events: ParsedVerdict[],
  errors: string[],
): void {
  const label = `review ${position}`
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return
  }
  const id = safeIntField(item.id, `${label}.id`, errors)
  const state = nonEmptyStringField(item.state, `${label}.state`, errors)
  const association = nonEmptyStringField(
    item.author_association,
    `${label}.author_association`,
    errors,
  )
  const body = optionalStringField(item.body, `${label}.body`, errors)
  const author = authorLogin(item.user, `${label}.user`, errors)
  const commitId = optionalStringField(item.commit_id, `${label}.commit_id`, errors)
  if (state === undefined || SKIPPED_REVIEW_STATES.has(state)) return
  const timestamp = timestampField(item.submitted_at, `${label}.submitted_at`, errors)
  if (
    id === undefined ||
    association === undefined ||
    body === undefined ||
    timestamp === undefined
  )
    return
  if (state === 'CHANGES_REQUESTED') {
    const bodyVerdicts = extractBodyVerdicts(body)
    const explicit = bodyVerdicts.findLast((entry) => entry.kind === 'changes-requested')
    const sha = explicit?.sha ?? (FULL_SHA.test(commitId ?? '') ? commitId : undefined)
    events.push({
      kind: 'changes-requested',
      sha,
      author,
      association,
      timestamp: timestamp.raw,
      timestampMs: timestamp.ms,
      source: 'review',
      id,
      lineIndex: explicit?.lineIndex ?? 0,
    })
    return
  }
  for (const found of extractBodyVerdicts(body)) {
    events.push({
      kind: found.kind,
      sha: found.sha,
      author,
      association,
      timestamp: timestamp.raw,
      timestampMs: timestamp.ms,
      source: 'review',
      id,
      lineIndex: found.lineIndex,
    })
  }
}

function collectComments(raw: unknown, events: ParsedVerdict[], errors: string[]): void {
  if (!Array.isArray(raw)) {
    errors.push('issue comments response must be a JSON array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    parseOneComment(raw[index], index + 1, events, errors)
  }
}

function parseOneComment(
  item: unknown,
  position: number,
  events: ParsedVerdict[],
  errors: string[],
): void {
  const label = `comment ${position}`
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return
  }
  const id = safeIntField(item.id, `${label}.id`, errors)
  const association = nonEmptyStringField(
    item.author_association,
    `${label}.author_association`,
    errors,
  )
  const body = optionalStringField(item.body, `${label}.body`, errors)
  const author = authorLogin(item.user, `${label}.user`, errors)
  const timestamp = timestampField(item.created_at, `${label}.created_at`, errors)
  if (
    id === undefined ||
    association === undefined ||
    body === undefined ||
    timestamp === undefined
  )
    return
  for (const found of extractBodyVerdicts(body)) {
    events.push({
      kind: found.kind,
      sha: found.sha,
      author,
      association,
      timestamp: timestamp.raw,
      timestampMs: timestamp.ms,
      source: 'comment',
      id,
      lineIndex: found.lineIndex,
    })
  }
}

function compareVerdicts(a: ParsedVerdict, b: ParsedVerdict): number {
  if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs
  if (a.source === b.source) {
    if (a.id !== b.id) return a.id - b.id
    return a.lineIndex - b.lineIndex
  }
  // On an exact-second tie across review and comment, changes-requested wins (fail closed).
  if (a.kind !== b.kind) return a.kind === 'approve' ? -1 : 1
  return a.source === 'comment' ? -1 : 1
}

function safeIntField(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  errors.push(`${label} must be an integer`)
  return undefined
}

function nonEmptyStringField(value: unknown, label: string, errors: string[]): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value
  errors.push(`${label} must be a non-empty string`)
  return undefined
}

function optionalStringField(value: unknown, label: string, errors: string[]): string | undefined {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  errors.push(`${label} must be a string or null`)
  return undefined
}

function authorLogin(value: unknown, label: string, errors: string[]): string {
  if (value === null || value === undefined) return 'unknown'
  if (!isRecord(value)) {
    errors.push(`${label} must be an object or null`)
    return 'unknown'
  }
  if (typeof value.login === 'string' && value.login.trim() !== '') return value.login
  return 'unknown'
}

function timestampField(
  value: unknown,
  label: string,
  errors: string[],
): { readonly raw: string; readonly ms: number } | undefined {
  if (typeof value !== 'string') {
    errors.push(`${label} must be an ISO timestamp string`)
    return undefined
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) {
    errors.push(`${label} is not a valid timestamp (${value})`)
    return undefined
  }
  return { raw: value, ms }
}
