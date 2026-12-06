import { isRecord } from '../files.ts'
import { evaluateChecks } from './checks.ts'
import { parseVerdicts, type ParsedVerdict } from './verdicts.ts'

export interface PullRequest {
  readonly number?: number
  readonly state: string
  readonly draft: boolean
  readonly head: string
  readonly base: string
}

export interface RawMergeInputs {
  /** GET /repos/{owner}/{repo}/pulls/{pr} */
  readonly pullRequest: unknown
  /** GET /repos/{owner}/{repo}/pulls/{pr}/reviews (flattened across pages) */
  readonly reviews: unknown
  /** GET /repos/{owner}/{repo}/issues/{pr}/comments (flattened across pages) */
  readonly comments: unknown
  /**
   * GET /repos/{owner}/{repo}/branches/{base}/protection/required_status_checks,
   * or null only when GitHub returned 404 "Branch not protected" / "Required status checks not enabled".
   */
  readonly branchProtectionChecks: unknown
  /** GET /repos/{owner}/{repo}/rules/branches/{base} (flattened across pages) */
  readonly branchRules: unknown
  /** GET /repos/{owner}/{repo}/commits/{head}/check-runs (single page or array of pages) */
  readonly checkRuns: unknown
  /** GET /repos/{owner}/{repo}/commits/{head}/status (single page or array of pages) */
  readonly commitStatus: unknown
  /**
   * GET /repos/{owner}/{repo}/compare/{approvedSha}...{head},
   * required when the latest writer verdict is an approval at a SHA different from head.
   */
  readonly compare?: unknown
}

export type MergeDecision =
  | {
      readonly verdict: 'allow'
      readonly head: string
      readonly approvedSha: string
      readonly requiredChecks: readonly string[]
    }
  | {
      readonly verdict: 'refuse'
      readonly head: string
      readonly reasons: readonly string[]
    }
  | {
      readonly verdict: 'invalid'
      readonly errors: readonly string[]
    }

const FULL_SHA = /^[0-9a-f]{40}$/
const COMPARE_STATUSES = new Set(['ahead', 'behind', 'diverged', 'identical'])
// GitHub's compare REST endpoint caps commits at 250 and files at 300.
const COMPARE_MAX_COMMITS = 250
const COMPARE_MAX_FILES = 300
const MARKDOWN_PATH = /(?:^|\/)[^/]+\.md$/i

export function parsePullRequest(
  raw: unknown,
):
  | { readonly ok: true; readonly pr: PullRequest }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ['pull request response must be a JSON object'] }
  const errors: string[] = []
  const state = typeof raw.state === 'string' && raw.state !== '' ? raw.state : undefined
  if (state === undefined) errors.push('pull request response is missing a string "state"')
  if (typeof raw.draft !== 'boolean')
    errors.push('pull request response is missing a boolean "draft"')
  const head = isRecord(raw.head) && typeof raw.head.sha === 'string' ? raw.head.sha : undefined
  if (head === undefined || !FULL_SHA.test(head)) {
    errors.push('pull request response is missing a 40-character hex "head.sha"')
  }
  const base =
    isRecord(raw.base) && typeof raw.base.ref === 'string' && raw.base.ref.trim() !== ''
      ? raw.base.ref
      : undefined
  if (base === undefined) errors.push('pull request response is missing a non-empty "base.ref"')
  const number = parseOptionalPrNumber(raw.number, errors)
  if (errors.length > 0 || state === undefined || head === undefined || base === undefined) {
    return { ok: false, errors }
  }
  return { ok: true, pr: { number, state, draft: raw.draft as boolean, head, base } }
}

/** Returns the latest writer approval SHA when reviews/comments parse cleanly and end in an approval. */
export function latestApprovalSha(rawReviews: unknown, rawComments: unknown): string | undefined {
  const parsed = parseVerdicts(rawReviews, rawComments)
  if (!parsed.ok) return undefined
  const latest = parsed.summary.latestWriter
  if (latest?.kind !== 'approve') return undefined
  return latest.sha
}

/** Pure merge-guard decision engine over recorded or fetched GitHub API JSON payloads. */
export function evaluateMerge(inputs: RawMergeInputs): MergeDecision {
  const prResult = parsePullRequest(inputs.pullRequest)
  if (!prResult.ok) return { verdict: 'invalid', errors: prResult.errors }
  const { pr } = prResult

  const verdictResult = parseVerdicts(inputs.reviews, inputs.comments)
  const checksResult = evaluateChecks({
    base: pr.base,
    head: pr.head,
    branchProtectionChecks: inputs.branchProtectionChecks,
    branchRules: inputs.branchRules,
    checkRuns: inputs.checkRuns,
    commitStatus: inputs.commitStatus,
  })

  const errors: string[] = []
  if (!verdictResult.ok) errors.push(...verdictResult.errors)
  if (!checksResult.ok) errors.push(...checksResult.errors)

  const approvedSha =
    verdictResult.ok && verdictResult.summary.latestWriter?.kind === 'approve'
      ? verdictResult.summary.latestWriter.sha
      : undefined
  const compareOutcome =
    approvedSha !== undefined && approvedSha !== pr.head
      ? checkCompare(inputs.compare, approvedSha, pr.head)
      : { ok: true as const, refusals: [] as readonly string[] }
  if (!compareOutcome.ok) errors.push(...compareOutcome.errors)

  if (errors.length > 0 || !verdictResult.ok || !checksResult.ok || !compareOutcome.ok) {
    return { verdict: 'invalid', errors }
  }

  const reasons: string[] = []
  collectPrStateRefusals(pr, reasons)
  collectVerdictRefusals(
    verdictResult.summary.latestWriter,
    verdictResult.summary.ignoredNonWriterApprovals,
    pr.head,
    reasons,
  )
  reasons.push(...compareOutcome.refusals)
  reasons.push(...checksResult.refusals)

  if (reasons.length > 0) return { verdict: 'refuse', head: pr.head, reasons }
  if (approvedSha === undefined) {
    return { verdict: 'invalid', errors: ['approval verdict was missing its 40-character SHA'] }
  }
  return {
    verdict: 'allow',
    head: pr.head,
    approvedSha,
    requiredChecks: checksResult.requiredChecks,
  }
}

function collectPrStateRefusals(pr: PullRequest, reasons: string[]): void {
  const label = pr.number === undefined ? 'PR' : `PR #${pr.number}`
  if (pr.state !== 'open') reasons.push(`${label} is ${pr.state}, not open (head ${pr.head})`)
  if (pr.draft) reasons.push(`${label} is a draft (head ${pr.head})`)
}

function collectVerdictRefusals(
  latest: ParsedVerdict | undefined,
  nonWriterApprovals: readonly ParsedVerdict[],
  head: string,
  reasons: string[],
): void {
  if (latest === undefined) {
    if (nonWriterApprovals.length > 0) {
      const ignored = nonWriterApprovals
        .map((entry) => `${entry.author} (${entry.association}) @ ${entry.sha ?? 'unknown'}`)
        .join(', ')
      reasons.push(
        `no valid approval from a writer (OWNER, MEMBER, or COLLABORATOR); ignored non-writer approval(s): ${ignored} (head ${head})`,
      )
      return
    }
    reasons.push(
      `no valid approval from a writer (OWNER, MEMBER, or COLLABORATOR) found (head ${head})`,
    )
    return
  }
  if (latest.kind === 'changes-requested') {
    const at = latest.sha === undefined ? '' : ` @ ${latest.sha}`
    reasons.push(
      `latest writer verdict is CHANGES REQUESTED${at} by ${latest.author} (${latest.association}) at ${latest.timestamp} (head ${head})`,
    )
  }
}

type CompareOutcome =
  | { readonly ok: true; readonly refusals: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] }

function checkCompare(raw: unknown, approvedSha: string, head: string): CompareOutcome {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      errors: [`compare response between ${approvedSha} and ${head} is missing`],
    }
  }
  if (!isRecord(raw)) {
    return { ok: false, errors: ['compare response must be a JSON object'] }
  }
  if (raw.status === '404' && typeof raw.message === 'string') {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (GitHub compare returned 404: ${raw.message})`,
      ],
    }
  }
  return checkCompareObject(raw, approvedSha, head)
}

function checkCompareObject(
  raw: Record<string, unknown>,
  approvedSha: string,
  head: string,
): CompareOutcome {
  const errors: string[] = []
  const status =
    typeof raw.status === 'string' && COMPARE_STATUSES.has(raw.status) ? raw.status : undefined
  if (status === undefined) {
    errors.push(`compare response has unsupported status "${String(raw.status)}"`)
  }
  const aheadBy = nonNegInt(raw.ahead_by, 'compare.ahead_by', errors)
  const behindBy = nonNegInt(raw.behind_by, 'compare.behind_by', errors)
  const totalCommits = nonNegInt(raw.total_commits, 'compare.total_commits', errors)
  const commits = Array.isArray(raw.commits) ? raw.commits : undefined
  if (commits === undefined) errors.push('compare.commits must be an array')
  const files = parseCompareFiles(raw.files, errors)
  const mergeBaseSha = parseMergeBaseSha(raw.merge_base_commit, errors)
  if (
    errors.length > 0 ||
    status === undefined ||
    aheadBy === undefined ||
    behindBy === undefined ||
    totalCommits === undefined ||
    commits === undefined ||
    files === undefined
  ) {
    return { ok: false, errors }
  }
  const truncation = checkCompareTruncation(
    approvedSha,
    head,
    status,
    aheadBy,
    totalCommits,
    commits.length,
    files.length,
  )
  if (truncation !== undefined) return { ok: false, errors: [truncation] }
  if (status !== 'ahead' || behindBy !== 0) {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (compare status "${status}", ahead ${aheadBy}, behind ${behindBy})`,
      ],
    }
  }
  if (mergeBaseSha !== undefined && mergeBaseSha !== approvedSha) {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (merge base is ${mergeBaseSha})`,
      ],
    }
  }
  const offending = nonMarkdownFiles(files)
  if (offending.length === 0) return { ok: true, refusals: [] }
  return {
    ok: true,
    refusals: [
      `non-Markdown files changed between approved SHA ${approvedSha} and head ${head}: ${offending.join(', ')}`,
    ],
  }
}

interface CompareFile {
  readonly filename: string
  readonly status: string
  readonly previousFilename?: string
}

function parseCompareFiles(raw: unknown, errors: string[]): CompareFile[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push('compare.files must be an array')
    return undefined
  }
  const parsed: CompareFile[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = parseOneCompareFile(raw[index], `compare.files[${index}]`, errors)
    if (entry !== undefined) parsed.push(entry)
  }
  return parsed
}

function parseOneCompareFile(
  item: unknown,
  label: string,
  errors: string[],
): CompareFile | undefined {
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const filename =
    typeof item.filename === 'string' && item.filename.trim() !== '' ? item.filename : undefined
  if (filename === undefined) errors.push(`${label}.filename must be a non-empty string`)
  const status = typeof item.status === 'string' && item.status !== '' ? item.status : undefined
  if (status === undefined) errors.push(`${label}.status must be a non-empty string`)
  const previous = parsePreviousFilename(item.previous_filename, status, label, errors)
  if (filename === undefined || status === undefined || previous === 'invalid') return undefined
  return { filename, status, previousFilename: previous }
}

function parsePreviousFilename(
  value: unknown,
  status: string | undefined,
  label: string,
  errors: string[],
): string | undefined | 'invalid' {
  if (value === null || value === undefined) {
    if (status === 'renamed') {
      errors.push(`${label}.previous_filename is required when status is "renamed"`)
      return 'invalid'
    }
    return undefined
  }
  if (typeof value === 'string' && value.trim() !== '') return value
  errors.push(`${label}.previous_filename must be a non-empty string`)
  return 'invalid'
}

function parseMergeBaseSha(raw: unknown, errors: string[]): string | undefined {
  if (raw === null || raw === undefined) return undefined
  if (!isRecord(raw) || typeof raw.sha !== 'string' || !FULL_SHA.test(raw.sha)) {
    errors.push('compare.merge_base_commit.sha must be a 40-character hex SHA')
    return undefined
  }
  return raw.sha
}

function checkCompareTruncation(
  approvedSha: string,
  head: string,
  status: string,
  aheadBy: number,
  totalCommits: number,
  returnedCommits: number,
  returnedFiles: number,
): string | undefined {
  if (
    totalCommits > COMPARE_MAX_COMMITS ||
    totalCommits > returnedCommits ||
    aheadBy > returnedCommits
  ) {
    return `compare response between ${approvedSha} and ${head} is truncated (${returnedCommits} of ${totalCommits} commits returned; GitHub compare API caps at ${COMPARE_MAX_COMMITS} commits)`
  }
  if (returnedFiles >= COMPARE_MAX_FILES) {
    return `compare response between ${approvedSha} and ${head} returned ${returnedFiles} files and may be truncated (GitHub compare API caps at ${COMPARE_MAX_FILES} files)`
  }
  if (status === 'ahead' && (aheadBy === 0 || totalCommits === 0)) {
    return `compare response between ${approvedSha} and ${head} reports status "ahead" with zero commits`
  }
  return undefined
}

function nonMarkdownFiles(files: readonly CompareFile[]): string[] {
  const offending: string[] = []
  for (const file of files) {
    const newOk = isMarkdownPath(file.filename)
    const prevOk = file.previousFilename === undefined || isMarkdownPath(file.previousFilename)
    if (newOk && prevOk) continue
    offending.push(
      file.previousFilename === undefined
        ? file.filename
        : `${file.previousFilename} -> ${file.filename}`,
    )
  }
  return offending
}

function isMarkdownPath(path: string): boolean {
  return MARKDOWN_PATH.test(path)
}

function parseOptionalPrNumber(value: unknown, errors: string[]): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  errors.push('pull request "number" must be a positive integer')
  return undefined
}

function nonNegInt(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  errors.push(`${label} must be a non-negative integer`)
  return undefined
}
