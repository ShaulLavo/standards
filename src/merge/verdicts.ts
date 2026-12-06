import { Parser } from 'htmlparser2'
import { Lexer, marked, type Token } from 'marked'
import { isRecord } from '../files.ts'

type CandidateKind = 'approve' | 'changes-requested' | 'ambiguous'

export interface CandidateVerdict {
  readonly kind: CandidateKind
  readonly sha?: string
  readonly detail?: string
  readonly author: string | null
  readonly association: string
  readonly createdAt: string
  readonly createdAtMs: number
  readonly updatedAt: string
  readonly updatedAtMs: number
  readonly source: 'review' | 'comment'
  readonly id: number
}

export type CandidateParseResult =
  | { readonly ok: true; readonly candidates: readonly CandidateVerdict[] }
  | { readonly ok: false; readonly errors: readonly string[] }

type VerdictOutcome =
  | { readonly kind: 'approved'; readonly sha: string }
  | { readonly kind: 'refused'; readonly reason: string }

export type VerdictResolution =
  | { readonly ok: true; readonly outcome: VerdictOutcome }
  | { readonly ok: false; readonly errors: readonly string[] }

const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
const NON_WRITE_PERMISSIONS = new Set(['read', 'triage', 'none'])
const SKIPPED_REVIEW_STATES = new Set(['PENDING', 'DISMISSED'])
const FULL_SHA = /^[0-9a-f]{40}$/
const VERDICT_LINE = /^(?:Verdict:\s*)?(APPROVE|CHANGES REQUESTED) @ ([0-9a-f]{40})$/

interface BodyVerdict {
  readonly kind: 'approve' | 'changes-requested'
  readonly sha: string
}

interface VerifiedVerdict extends CandidateVerdict {
  readonly permission: string
}

/**
 * Parses GitHub PR reviews and issue comments into candidate verdict entries.
 * Only visible top-level CommonMark verdict paragraphs (and native CHANGES_REQUESTED reviews) produce candidates.
 */
export function parseCandidateVerdicts(
  rawReviews: unknown,
  rawComments: unknown,
): CandidateParseResult {
  const errors: string[] = []
  const candidates: CandidateVerdict[] = []
  collectReviews(rawReviews, candidates, errors)
  collectComments(rawComments, candidates, errors)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, candidates }
}

/** Returns unique candidate author logins that need effective repository permission checks. */
export function candidateAuthorLogins(candidates: readonly CandidateVerdict[]): string[] {
  const seen = new Map<string, string>()
  for (const candidate of candidates) {
    if (candidate.author === null) continue
    const key = candidate.author.toLowerCase()
    if (!seen.has(key)) seen.set(key, candidate.author)
  }
  return Array.from(seen.values())
}

/**
 * Evaluates candidate verdicts using each candidate author's effective repository permission,
 * enforcing fail-closed edit windows and same-second timestamp groups.
 */
export function resolveVerdicts(
  candidates: readonly CandidateVerdict[],
  rawAuthorPermissions: unknown,
  head: string,
): VerdictResolution {
  const checked = classifyByPermission(candidates, rawAuthorPermissions)
  if (!checked.ok) return checked
  const { writers, ignoredApprovals } = checked
  if (writers.length === 0) {
    return {
      ok: true,
      outcome: { kind: 'refused', reason: noWriterApprovalReason(ignoredApprovals, head) },
    }
  }
  return { ok: true, outcome: evaluateWriterVerdicts(writers, head) }
}

function classifyByPermission(
  candidates: readonly CandidateVerdict[],
  rawPermissions: unknown,
):
  | {
      readonly ok: true
      readonly writers: readonly VerifiedVerdict[]
      readonly ignoredApprovals: readonly VerifiedVerdict[]
    }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = []
  const permissionMap = buildPermissionLookup(rawPermissions, candidates.length > 0, errors)
  if (errors.length > 0) return { ok: false, errors }
  const writers: VerifiedVerdict[] = []
  const ignoredApprovals: VerifiedVerdict[] = []
  for (const candidate of candidates) {
    const permission = lookupAuthorPermission(candidate.author, permissionMap, errors)
    if (permission === undefined) continue
    const verified: VerifiedVerdict = { ...candidate, permission }
    if (WRITE_PERMISSIONS.has(permission)) {
      writers.push(verified)
      continue
    }
    if (candidate.kind === 'approve') ignoredApprovals.push(verified)
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, writers, ignoredApprovals }
}

function buildPermissionLookup(
  raw: unknown,
  needed: boolean,
  errors: string[],
): ReadonlyMap<string, unknown> {
  if (!needed && (raw === undefined || raw === null)) return new Map()
  if (!isRecord(raw)) {
    errors.push('author permissions response map must be a JSON object')
    return new Map()
  }
  const map = new Map<string, unknown>()
  for (const [login, value] of Object.entries(raw)) {
    map.set(login.toLowerCase(), value)
  }
  return map
}

function lookupAuthorPermission(
  author: string | null,
  permissionMap: ReadonlyMap<string, unknown>,
  errors: string[],
): string | undefined {
  if (author === null) return 'none'
  const key = author.toLowerCase()
  if (!permissionMap.has(key)) {
    errors.push(`missing effective repository permission for verdict author "${author}"`)
    return undefined
  }
  const entry = permissionMap.get(key)
  if (!isRecord(entry) || typeof entry.permission !== 'string') {
    errors.push(`malformed repository permission response for verdict author "${author}"`)
    return undefined
  }
  const level = entry.permission
  if (WRITE_PERMISSIONS.has(level) || NON_WRITE_PERMISSIONS.has(level)) return level
  errors.push(`unrecognized repository permission "${level}" for verdict author "${author}"`)
  return undefined
}

function evaluateWriterVerdicts(writers: readonly VerifiedVerdict[], head: string): VerdictOutcome {
  const approvals = writers.filter((entry) => entry.kind === 'approve')
  const vetoes = writers.filter((entry) => entry.kind !== 'approve')
  const latestVetoMs = maxNumber(vetoes.map((entry) => entry.updatedAtMs))
  const latestApproveCreatedMs = maxNumber(approvals.map((entry) => entry.createdAtMs))

  if (approvals.length === 0 || latestApproveCreatedMs <= latestVetoMs) {
    return {
      kind: 'refused',
      reason: vetoRefusalReason(writers, latestVetoMs, latestApproveCreatedMs, head),
    }
  }

  const newestGroup = writers.filter((entry) => entry.createdAtMs === latestApproveCreatedMs)
  const groupProblem = checkNewestGroup(newestGroup, latestApproveCreatedMs, head)
  if (groupProblem !== undefined) return { kind: 'refused', reason: groupProblem }

  const approvedSha = newestGroup[0]?.sha
  if (approvedSha === undefined) {
    return {
      kind: 'refused',
      reason: `latest writer approval is missing a commit SHA (head ${head})`,
    }
  }

  const editedConflict = approvals.find(
    (entry) =>
      entry.createdAtMs < latestApproveCreatedMs &&
      entry.updatedAtMs >= latestApproveCreatedMs &&
      entry.sha !== approvedSha,
  )
  if (editedConflict !== undefined) {
    return {
      kind: 'refused',
      reason: `edited approval in ${formatEntry(editedConflict)} (updated ${editedConflict.updatedAt}) makes the latest approved SHA ambiguous; post a fresh verdict (head ${head})`,
    }
  }
  return { kind: 'approved', sha: approvedSha }
}

function checkNewestGroup(
  group: readonly VerifiedVerdict[],
  timestampMs: number,
  head: string,
): string | undefined {
  const nonApprove = group.find((entry) => entry.kind !== 'approve')
  if (nonApprove !== undefined) {
    const iso = new Date(timestampMs).toISOString()
    return `same-second tie at ${iso} includes ${describeVeto(nonApprove)}; post a fresh verdict (head ${head})`
  }
  const shas = Array.from(
    new Set(group.map((entry) => entry.sha).filter((sha) => sha !== undefined)),
  )
  if (shas.length > 1) {
    const iso = new Date(timestampMs).toISOString()
    return `same-second tie at ${iso} contains approvals for multiple SHAs (${shas.join(', ')}); post a fresh verdict (head ${head})`
  }
  return undefined
}

function vetoRefusalReason(
  writers: readonly VerifiedVerdict[],
  latestVetoMs: number,
  latestApproveCreatedMs: number,
  head: string,
): string {
  const newestVetoes = writers.filter(
    (entry) => entry.kind !== 'approve' && entry.updatedAtMs === latestVetoMs,
  )
  const veto = newestVetoes[0]
  if (veto === undefined) {
    return `no valid approval from a writer (permission write, maintain, or admin) found (head ${head})`
  }
  const editedApproveAfterVeto = writers.find(
    (entry) =>
      entry.kind === 'approve' &&
      entry.createdAtMs <= latestVetoMs &&
      entry.updatedAtMs > latestVetoMs,
  )
  if (editedApproveAfterVeto !== undefined) {
    return `ambiguous verdict order: ${formatEntry(editedApproveAfterVeto)} was edited at ${editedApproveAfterVeto.updatedAt} after ${describeVeto(veto)}; post a fresh verdict (head ${head})`
  }
  if (latestApproveCreatedMs === latestVetoMs) {
    return `same-second tie at ${veto.updatedAt} includes ${describeVeto(veto)} alongside an approval; post a fresh verdict (head ${head})`
  }
  const editNote =
    veto.updatedAtMs > veto.createdAtMs
      ? ` (edited at ${veto.updatedAt}, created ${veto.createdAt})`
      : ` at ${veto.createdAt}`
  return `latest writer verdict is ${describeVeto(veto)}${editNote} (head ${head})`
}

function describeVeto(entry: VerifiedVerdict): string {
  if (entry.kind === 'ambiguous') {
    return `ambiguous conflicting verdicts in ${formatEntry(entry)} (${entry.detail ?? 'conflicting verdicts'})`
  }
  const at = entry.sha === undefined ? '' : ` @ ${entry.sha}`
  return `CHANGES REQUESTED${at} by ${entry.author ?? 'unknown'} (${entry.permission})`
}

function formatEntry(entry: VerifiedVerdict): string {
  return `${entry.source} #${entry.id} by ${entry.author ?? 'unknown'} (${entry.permission})`
}

function noWriterApprovalReason(ignored: readonly VerifiedVerdict[], head: string): string {
  if (ignored.length === 0) {
    return `no valid approval from a writer (permission write, maintain, or admin) found (head ${head})`
  }
  const listed = ignored
    .map(
      (entry) =>
        `${entry.author ?? 'unknown'} (${entry.association}, permission=${entry.permission}) @ ${entry.sha ?? 'unknown'}`,
    )
    .join(', ')
  return `no valid approval from a writer (permission write, maintain, or admin); ignored approval(s) from non-writer(s): ${listed} (head ${head})`
}

/** Extracts visible top-level CommonMark verdict paragraphs from a review or comment body. */
function extractBodyVerdicts(body: string): BodyVerdict[] {
  const tokens = Lexer.lex(body, { gfm: true })
  const verdicts: BodyVerdict[] = []
  let detailsDepth = 0
  const htmlParser = new Parser(
    {
      onopentagname(name) {
        if (name === 'details') detailsDepth += 1
      },
      onclosetag(name, isImplied) {
        if (name === 'details' && !isImplied) detailsDepth = Math.max(0, detailsDepth - 1)
      },
    },
    { decodeEntities: false },
  )
  for (const token of tokens) {
    const found =
      token.type === 'paragraph' && detailsDepth === 0 ? verdictFromParagraph(token) : null
    if (found !== null) {
      verdicts.push(found)
      continue
    }
    feedHtmlTokens(token, htmlParser)
  }
  htmlParser.end()
  return verdicts
}

function feedHtmlTokens(token: Token, htmlParser: Parser): void {
  marked.walkTokens([token], (nested) => {
    if (nested.type === 'html' && typeof nested.raw === 'string') htmlParser.write(nested.raw)
  })
}

function verdictFromParagraph(token: Token): BodyVerdict | null {
  if (token.type !== 'paragraph') return null
  if (!('tokens' in token) || !Array.isArray(token.tokens) || token.tokens.length !== 1) return null
  const sole = token.tokens[0]
  if (sole === undefined || sole.type !== 'text' || typeof sole.text !== 'string') return null
  const match = VERDICT_LINE.exec(sole.text.trim())
  if (!match) return null
  return {
    kind: match[1] === 'APPROVE' ? 'approve' : 'changes-requested',
    sha: match[2] ?? '',
  }
}

function summarizeBodyVerdicts(
  verdicts: readonly BodyVerdict[],
): { readonly kind: CandidateKind; readonly sha?: string; readonly detail?: string } | null {
  const unique = deduplicateBodyVerdicts(verdicts)
  if (unique.length === 0) return null
  if (unique.length === 1) {
    const sole = unique[0]
    return sole === undefined ? null : { kind: sole.kind, sha: sole.sha }
  }
  const detail = unique
    .map((entry) => `${entry.kind === 'approve' ? 'APPROVE' : 'CHANGES REQUESTED'} @ ${entry.sha}`)
    .join('; ')
  return { kind: 'ambiguous', detail }
}

function deduplicateBodyVerdicts(verdicts: readonly BodyVerdict[]): BodyVerdict[] {
  const seen = new Set<string>()
  const unique: BodyVerdict[] = []
  for (const entry of verdicts) {
    const key = `${entry.kind}\0${entry.sha}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(entry)
  }
  return unique
}

function collectReviews(raw: unknown, out: CandidateVerdict[], errors: string[]): void {
  const pages = normalizeGraphqlPages(raw)
  if (pages === null || pages.length === 0) {
    errors.push('pull request reviews GraphQL response must be a non-empty array or page object')
    return
  }
  let position = 0
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const isLast = pageIndex === pages.length - 1
    position = parseReviewsPage(pages[pageIndex], pageIndex + 1, isLast, position, out, errors)
  }
}

function normalizeGraphqlPages(raw: unknown): readonly unknown[] | null {
  if (Array.isArray(raw)) return raw
  if (isRecord(raw)) return [raw]
  return null
}

function parseReviewsPage(
  page: unknown,
  pageNumber: number,
  isLast: boolean,
  startPosition: number,
  out: CandidateVerdict[],
  errors: string[],
): number {
  const label = `reviews page ${pageNumber}`
  if (!isRecord(page)) {
    errors.push(`${label} must be an object`)
    return startPosition
  }
  if (Array.isArray(page.errors) && page.errors.length > 0) {
    errors.push(`${label} returned GraphQL errors`)
    return startPosition
  }
  const connection = readReviewsConnection(page, label, errors)
  if (connection === undefined) return startPosition
  if (isLast && connection.hasNextPage) {
    errors.push('pull request reviews pagination was truncated (hasNextPage is true on final page)')
  }
  let position = startPosition
  for (const node of connection.nodes) {
    position += 1
    parseOneReview(node, position, out, errors)
  }
  return position
}

function readReviewsConnection(
  page: Record<string, unknown>,
  label: string,
  errors: string[],
): { readonly nodes: readonly unknown[]; readonly hasNextPage: boolean } | undefined {
  const data = page.data
  const repo = isRecord(data) ? data.repository : undefined
  const pr = isRecord(repo) ? repo.pullRequest : undefined
  const reviews = isRecord(pr) ? pr.reviews : undefined
  if (!isRecord(reviews) || !Array.isArray(reviews.nodes) || !isRecord(reviews.pageInfo)) {
    errors.push(`${label} is missing data.repository.pullRequest.reviews connection`)
    return undefined
  }
  if (typeof reviews.pageInfo.hasNextPage !== 'boolean') {
    errors.push(`${label}.reviews.pageInfo.hasNextPage must be a boolean`)
    return undefined
  }
  return { nodes: reviews.nodes, hasNextPage: reviews.pageInfo.hasNextPage }
}

function parseOneReview(
  item: unknown,
  position: number,
  out: CandidateVerdict[],
  errors: string[],
): void {
  const label = `review ${position}`
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return
  }
  const id = safeIntField(item.databaseId, `${label}.databaseId`, errors)
  const state = nonEmptyStringField(item.state, `${label}.state`, errors)
  const association = nonEmptyStringField(
    item.authorAssociation,
    `${label}.authorAssociation`,
    errors,
  )
  const body = optionalStringField(item.body, `${label}.body`, errors)
  const author = authorLogin(item.author, `${label}.author`, errors)
  const commitId = reviewCommitOid(item.commit, `${label}.commit`, errors)
  if (state === undefined || SKIPPED_REVIEW_STATES.has(state)) return
  const created = timestampField(item.submittedAt, `${label}.submittedAt`, errors)
  const updated =
    item.lastEditedAt === undefined
      ? missingRequiredNullableField(`${label}.lastEditedAt`, errors)
      : optionalUpdatedField(item.lastEditedAt, created, `${label}.lastEditedAt`, errors, true)
  if (
    id === undefined ||
    association === undefined ||
    body === undefined ||
    created === undefined ||
    updated === undefined
  ) {
    return
  }
  const bodyVerdicts = extractBodyVerdicts(body)
  if (state === 'CHANGES_REQUESTED') {
    const explicit = bodyVerdicts.findLast((entry) => entry.kind === 'changes-requested')
    const sha = explicit?.sha ?? (FULL_SHA.test(commitId ?? '') ? commitId : undefined)
    out.push({
      kind: 'changes-requested',
      sha,
      author,
      association,
      createdAt: created.raw,
      createdAtMs: created.ms,
      updatedAt: updated.raw,
      updatedAtMs: updated.ms,
      source: 'review',
      id,
    })
    return
  }
  const summarized = summarizeBodyVerdicts(bodyVerdicts)
  if (summarized === null) return
  out.push({
    ...summarized,
    author,
    association,
    createdAt: created.raw,
    createdAtMs: created.ms,
    updatedAt: updated.raw,
    updatedAtMs: updated.ms,
    source: 'review',
    id,
  })
}

function reviewCommitOid(value: unknown, label: string, errors: string[]): string | undefined {
  if (value === null || value === undefined) return undefined
  if (!isRecord(value)) {
    errors.push(`${label} must be an object or null`)
    return undefined
  }
  return optionalStringField(value.oid, `${label}.oid`, errors)
}

function collectComments(raw: unknown, out: CandidateVerdict[], errors: string[]): void {
  if (!Array.isArray(raw)) {
    errors.push('issue comments response must be a JSON array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    parseOneComment(raw[index], index + 1, out, errors)
  }
}

function parseOneComment(
  item: unknown,
  position: number,
  out: CandidateVerdict[],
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
  const created = timestampField(item.created_at, `${label}.created_at`, errors)
  const updated = optionalUpdatedField(item.updated_at, created, `${label}.updated_at`, errors)
  if (
    id === undefined ||
    association === undefined ||
    body === undefined ||
    created === undefined ||
    updated === undefined
  ) {
    return
  }
  const summarized = summarizeBodyVerdicts(extractBodyVerdicts(body))
  if (summarized === null) return
  out.push({
    ...summarized,
    author,
    association,
    createdAt: created.raw,
    createdAtMs: created.ms,
    updatedAt: updated.raw,
    updatedAtMs: updated.ms,
    source: 'comment',
    id,
  })
}

function maxNumber(values: readonly number[]): number {
  let max = Number.NEGATIVE_INFINITY
  for (const value of values) {
    if (value > max) max = value
  }
  return max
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

function authorLogin(value: unknown, label: string, errors: string[]): string | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) {
    errors.push(`${label} must be an object or null`)
    return null
  }
  if (typeof value.login === 'string' && value.login.trim() !== '') return value.login
  return null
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

function missingRequiredNullableField(label: string, errors: string[]): undefined {
  errors.push(`${label} must be an ISO timestamp string or null`)
  return undefined
}

function optionalUpdatedField(
  value: unknown,
  created: { readonly raw: string; readonly ms: number } | undefined,
  label: string,
  errors: string[],
  clampEarlier = false,
): { readonly raw: string; readonly ms: number } | undefined {
  if (value === null || value === undefined) return created
  const parsed = timestampField(value, label, errors)
  if (parsed === undefined || created === undefined) return parsed
  if (parsed.ms < created.ms) {
    if (clampEarlier) return created
    errors.push(`${label} (${parsed.raw}) precedes creation timestamp (${created.raw})`)
    return undefined
  }
  return parsed
}
