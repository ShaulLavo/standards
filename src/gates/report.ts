import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { validateRepo } from '../merge/github.ts'
import {
  MAX_COMMENT_CHARS,
  markerComment,
  readReportDir,
  renderReport,
  writeGateRecord,
  type GateStatus,
  type ReportStatus,
} from '../report.ts'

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
}

interface PullRequestEvent {
  readonly pr?: number
  readonly sha?: string
  readonly isFork: boolean
}

interface UpsertCommentInput {
  readonly apiUrl: string
  readonly repo: string
  readonly pr: number
  readonly marker: string
  readonly body: string
  readonly token: string
}

const VALID_STATUSES = new Set<string>(['success', 'failure', 'cancelled'])
const MARKER_PATTERN = /^[a-z0-9._-]+$/
const PR_NUMBER = /^[1-9]\d*$/
const PR_EVENTS = new Set(['pull_request', 'pull_request_target'])
const NEXT_LINK_PATTERN = /<([^>]+)>;\s*rel="next"/
const MAX_COMMENT_PAGES = 50
const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_SERVER_URL = 'https://github.com'
const USAGE =
  'usage: standards report --status <success|failure|cancelled> [--dir <path>] [--summary-file <path>] [--comment] [--repo <owner/repo>] [--pr <number>] [--sha <sha>] [--run-url <url>] [--marker <id>]'
const RECORD_USAGE =
  'usage: standards report record --gate <name> --status <pass|findings|failed> --summary <text> [--duration-ms <n>] [--exit-code <n>] [--details <md> | --details-file <path>] [--excerpt <text> | --excerpt-file <path>] [--dir <path>]'

/**
 * `standards report`: summarizes recorded gate results into a Markdown step summary and/or
 * sticky pull request comment, or records a custom gate row via `standards report record`.
 */
export async function report(cwd: string, args: readonly string[]): Promise<number> {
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
  const sha = options.sha ?? event.sha ?? nonEmpty(env.GITHUB_SHA)

  const loaded = readReportDir(dir)
  for (const problem of loaded.invalid) {
    process.stderr.write(`standards report: invalid record ${problem.file}: ${problem.reason}.\n`)
  }

  const renderInput = {
    status: options.status,
    marker: options.marker,
    gates: loaded.gates,
    invalid: loaded.invalid,
    sha,
    repo,
    serverUrl,
    runUrl,
  }
  const summaryMarkdown = renderReport(renderInput)

  if (summaryFile !== undefined) {
    mkdirSync(dirname(summaryFile), { recursive: true })
    appendFileSync(summaryFile, summaryMarkdown)
  }

  if (!options.comment) return EXIT.pass
  if (pr === undefined) {
    process.stdout.write('standards report: skipping PR comment (not a pull request).\n')
    return EXIT.pass
  }
  if (repo === undefined) {
    process.stdout.write('standards report: skipping PR comment (missing repository).\n')
    return EXIT.pass
  }
  const token = nonEmpty(env.GITHUB_TOKEN)
  if (event.isFork || token === undefined) {
    process.stdout.write(
      'standards report: skipping PR comment: fork PR or missing GITHUB_TOKEN.\n',
    )
    return EXIT.pass
  }
  const apiUrl = trimTrailingSlashes(nonEmpty(env.GITHUB_API_URL) ?? DEFAULT_API_URL)
  const commentMarkdown = renderReport({ ...renderInput, maxChars: MAX_COMMENT_CHARS })
  await upsertStickyComment({
    apiUrl,
    repo,
    pr,
    marker: options.marker,
    body: commentMarkdown,
    token,
  })
  return EXIT.pass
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
  readonly dir?: string
}

interface MutableRecordOptions {
  gate?: string
  status?: GateStatus
  summary?: string
  durationMs?: number
  exitCode?: number
  details?: string
  detailsFile?: string
  excerpt?: string
  excerptFile?: string
  dir?: string
}

const RECORD_VALUE_FLAGS = new Set([
  '--gate',
  '--status',
  '--summary',
  '--duration-ms',
  '--exit-code',
  '--details',
  '--details-file',
  '--excerpt',
  '--excerpt-file',
  '--dir',
])

function recordCustomGate(cwd: string, args: readonly string[]): number {
  const options = parseRecordArgs(args)
  const dir = options.dir ?? nonEmpty(process.env.STANDARDS_REPORT_DIR)
  if (dir === undefined) return EXIT.pass
  const details =
    options.detailsFile !== undefined
      ? readTextArgFile(cwd, options.detailsFile, '--details-file')
      : options.details
  const excerpt =
    options.excerptFile !== undefined
      ? readTextArgFile(cwd, options.excerptFile, '--excerpt-file')
      : options.excerpt
  writeGateRecord(dir, {
    gate: options.gate,
    status: options.status,
    exitCode: options.exitCode,
    durationMs: options.durationMs,
    timestamp: Date.now(),
    summary: options.summary,
    excerpt,
    details,
  })
  return EXIT.pass
}

function parseRecordArgs(args: readonly string[]): RecordOptions {
  const parsed: MutableRecordOptions = {}
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index += 1) {
    index += parseRecordFlag(args[index] ?? '', args[index + 1], seen, parsed)
  }
  if (parsed.gate === undefined) throw new GateError(`missing --gate: ${RECORD_USAGE}.`)
  if (parsed.status === undefined) throw new GateError(`missing --status: ${RECORD_USAGE}.`)
  if (parsed.summary === undefined) throw new GateError(`missing --summary: ${RECORD_USAGE}.`)
  if (parsed.details !== undefined && parsed.detailsFile !== undefined) {
    throw new GateError('pass either --details or --details-file, not both.')
  }
  if (parsed.excerpt !== undefined && parsed.excerptFile !== undefined) {
    throw new GateError('pass either --excerpt or --excerpt-file, not both.')
  }
  return {
    gate: parsed.gate,
    status: parsed.status,
    summary: parsed.summary,
    durationMs: parsed.durationMs ?? 0,
    exitCode: parsed.exitCode ?? defaultExitForStatus(parsed.status),
    details: parsed.details,
    detailsFile: parsed.detailsFile,
    excerpt: parsed.excerpt,
    excerptFile: parsed.excerptFile,
    dir: parsed.dir,
  }
}

function parseRecordFlag(
  arg: string,
  next: string | undefined,
  seen: Set<string>,
  target: MutableRecordOptions,
): number {
  const eqIndex = arg.indexOf('=')
  const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex)
  if (!RECORD_VALUE_FLAGS.has(flag)) {
    throw new GateError(`rejected argument ${arg}: ${RECORD_USAGE}.`)
  }
  markFlagSeen(seen, flag)
  const value = eqIndex === -1 ? next : arg.slice(eqIndex + 1)
  if (value === undefined || value === '') throw new GateError(`${flag} needs a value.`)
  assignRecordFlag(flag, value, target)
  return eqIndex === -1 ? 1 : 0
}

function assignRecordFlag(flag: string, value: string, target: MutableRecordOptions): void {
  if (flag === '--gate') {
    if (value.trim() === '') throw new GateError('--gate must not be blank.')
    target.gate = value.trim()
    return
  }
  if (flag === '--status') {
    target.status = parseGateStatusArg(value)
    return
  }
  if (flag === '--summary') {
    target.summary = value
    return
  }
  if (flag === '--duration-ms') {
    target.durationMs = parseNonNegativeInt(value, '--duration-ms')
    return
  }
  if (flag === '--exit-code') {
    target.exitCode = parseNonNegativeInt(value, '--exit-code')
    return
  }
  assignRecordTextFlag(flag, value, target)
}

function assignRecordTextFlag(flag: string, value: string, target: MutableRecordOptions): void {
  if (flag === '--details') {
    target.details = value
    return
  }
  if (flag === '--details-file') {
    target.detailsFile = value
    return
  }
  if (flag === '--excerpt') {
    target.excerpt = value
    return
  }
  if (flag === '--excerpt-file') {
    target.excerptFile = value
    return
  }
  if (flag === '--dir') target.dir = value
}

function parseGateStatusArg(raw: string): GateStatus {
  if (raw === 'pass' || raw === 'findings' || raw === 'failed') return raw
  throw new GateError(`invalid --status "${raw}": expected pass, findings, or failed.`)
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed)) return parsed
  throw new GateError(`invalid ${flag} "${raw}": expected a non-negative integer.`)
}

function defaultExitForStatus(status: GateStatus): number {
  if (status === 'pass') return 0
  if (status === 'findings') return 1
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
  if (value === undefined || value === '') {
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
    target.dir = value
    return
  }
  if (flag === '--summary-file') {
    target.summaryFile = value
    return
  }
  if (flag === '--sha') {
    target.sha = value
    return
  }
  if (flag === '--run-url') {
    target.runUrl = value
  }
}

function parseStatus(raw: string): ReportStatus {
  if (raw === 'success' || raw === 'failure' || raw === 'cancelled') return raw
  throw new GateError(
    `invalid --status "${raw}": expected ${Array.from(VALID_STATUSES).join(', ')}.`,
  )
}

function parseMarker(raw: string): string {
  if (!MARKER_PATTERN.test(raw)) {
    throw new GateError(`invalid --marker "${raw}": must match /^[a-z0-9._-]+$/.`)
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
  const sha =
    head !== undefined && typeof head.sha === 'string' && head.sha !== '' ? head.sha : undefined
  return { pr, sha, isFork: isForkPullRequest(head, base) }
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
    await writeStickyComment(input, headers, existing.id)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    warnCommentApi(`failed to update comment on PR #${input.pr}`, detail, input.token)
  }
}

async function findStickyCommentId(
  input: UpsertCommentInput,
  headers: Readonly<Record<string, string>>,
): Promise<
  | { readonly ok: true; readonly id: number | undefined }
  | { readonly ok: false; readonly detail: string }
> {
  const needle = markerComment(input.marker)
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
    latestId = matchCommentId(items, needle, latestId)
    nextUrl = nextPageUrl(response.headers.get('link'), expectedOrigin)
  }
  return { ok: true, id: latestId }
}

const REPORT_BOT_LOGIN = 'github-actions[bot]'
const REPORT_APP_SLUG = 'github-actions'

function matchCommentId(
  items: readonly unknown[],
  needle: string,
  current: number | undefined,
): number | undefined {
  let matched = current
  for (const item of items) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id)) continue
    if (!isReportOwnedComment(item)) continue
    if (typeof item.body === 'string' && hasFirstLineMarker(item.body, needle)) matched = item.id
  }
  return matched
}

function isReportOwnedComment(item: Record<string, unknown>): boolean {
  if (!isRecord(item.user)) return false
  if (item.user.login !== REPORT_BOT_LOGIN || item.user.type !== 'Bot') return false
  if (item.performed_via_github_app === undefined || item.performed_via_github_app === null) {
    return true
  }
  return (
    isRecord(item.performed_via_github_app) &&
    item.performed_via_github_app.slug === REPORT_APP_SLUG
  )
}

function hasFirstLineMarker(body: string, needle: string): boolean {
  return body.split(/\r\n|\n|\r/, 1)[0] === needle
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
