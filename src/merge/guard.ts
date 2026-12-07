import { isRecord } from '../files.ts'
import { evaluateAncestry } from './ancestry.ts'
import { evaluateChecks } from './checks.ts'
import { parseCandidateVerdicts, resolveVerdicts, type VerdictResolution } from './verdicts.ts'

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
  /** Map of candidate verdict author login -> GET /repos/{owner}/{repo}/collaborators/{username}/permission */
  readonly authorPermissions?: unknown
  /**
   * GET /repos/{owner}/{repo}/branches/{base}/protection/required_status_checks,
   * or null only when GitHub returned 404 "Branch not protected" / "Required status checks not enabled".
   */
  readonly branchProtectionChecks: unknown
  /** GET /repos/{owner}/{repo}/rules/branches/{base} (flattened across pages) */
  readonly branchRules: unknown
  /** Paginated GraphQL pullRequest.commits(last: 1) statusCheckRollup response (single page or array of pages) */
  readonly statusCheckRollup: unknown
  /**
   * Structured Git post-approval history from `approvedSha` to `head`,
   * required when the resolved writer verdict is an approval at a SHA different from head.
   */
  readonly postApprovalHistory?: unknown
}

export interface ParsedMergeContext {
  readonly pr: PullRequest
  readonly verdictResult: VerdictResolution
  readonly branchProtectionChecks: unknown
  readonly branchRules: unknown
  readonly statusCheckRollup: unknown
  readonly postApprovalHistory?: unknown
}

export type MergeDecision =
  | {
      readonly verdict: 'allow'
      readonly head: string
      readonly base: string
      readonly approvedSha: string
      readonly requiredChecks: readonly string[]
      readonly postApprovalSummary?: string
      readonly verifiedBaseSha?: string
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

export function parsePullRequest(
  raw: unknown,
):
  | { readonly ok: true; readonly pr: PullRequest }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ['pull request response must be a JSON object'] }
  const errors: string[] = []
  const state = typeof raw.state === 'string' && raw.state !== '' ? raw.state : undefined
  if (state === undefined) errors.push('pull request response is missing a string "state"')
  if (typeof raw.draft !== 'boolean') {
    errors.push('pull request response is missing a boolean "draft"')
  }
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

/** Pure merge-guard decision engine over recorded GitHub API and Git inspection payloads. */
export function evaluateMerge(inputs: RawMergeInputs): MergeDecision {
  const prResult = parsePullRequest(inputs.pullRequest)
  if (!prResult.ok) return { verdict: 'invalid', errors: prResult.errors }
  const { pr } = prResult
  const candidateResult = parseCandidateVerdicts(inputs.reviews, inputs.comments)
  const verdictResult: VerdictResolution = candidateResult.ok
    ? resolveVerdicts(candidateResult.candidates, inputs.authorPermissions, pr.head)
    : candidateResult
  return evaluateParsedMerge({
    pr,
    verdictResult,
    branchProtectionChecks: inputs.branchProtectionChecks,
    branchRules: inputs.branchRules,
    statusCheckRollup: inputs.statusCheckRollup,
    postApprovalHistory: inputs.postApprovalHistory,
  })
}

/** Evaluates a merge decision using already-parsed PR and verdict resolution, avoiding double parsing. */
export function evaluateParsedMerge(context: ParsedMergeContext): MergeDecision {
  const { pr, verdictResult } = context
  const checksResult = evaluateChecks({
    base: pr.base,
    head: pr.head,
    branchProtectionChecks: context.branchProtectionChecks,
    branchRules: context.branchRules,
    statusCheckRollup: context.statusCheckRollup,
  })

  const errors: string[] = []
  if (!verdictResult.ok) errors.push(...verdictResult.errors)
  if (!checksResult.ok) errors.push(...checksResult.errors)

  const approvedSha =
    verdictResult.ok && verdictResult.outcome.kind === 'approved'
      ? verdictResult.outcome.sha
      : undefined
  const ancestryOutcome =
    approvedSha !== undefined && approvedSha !== pr.head
      ? evaluateAncestry({
          history: context.postApprovalHistory,
          approvedSha,
          head: pr.head,
          base: pr.base,
        })
      : {
          ok: true as const,
          refusals: [] as readonly string[],
          summary: undefined,
          verifiedBaseSha: undefined,
        }
  if (!ancestryOutcome.ok) errors.push(...ancestryOutcome.errors)

  if (errors.length > 0 || !verdictResult.ok || !checksResult.ok || !ancestryOutcome.ok) {
    return { verdict: 'invalid', errors }
  }

  const reasons: string[] = []
  collectPrStateRefusals(pr, reasons)
  if (verdictResult.outcome.kind === 'refused') reasons.push(verdictResult.outcome.reason)
  reasons.push(...ancestryOutcome.refusals)
  reasons.push(...checksResult.refusals)

  if (reasons.length > 0) return { verdict: 'refuse', head: pr.head, reasons }
  if (approvedSha === undefined) {
    return { verdict: 'invalid', errors: ['approval verdict was missing its 40-character SHA'] }
  }
  return {
    verdict: 'allow',
    head: pr.head,
    base: pr.base,
    approvedSha,
    requiredChecks: checksResult.requiredChecks,
    ...(ancestryOutcome.summary === undefined
      ? {}
      : { postApprovalSummary: ancestryOutcome.summary }),
    ...(ancestryOutcome.verifiedBaseSha === undefined
      ? {}
      : { verifiedBaseSha: ancestryOutcome.verifiedBaseSha }),
  }
}

function collectPrStateRefusals(pr: PullRequest, reasons: string[]): void {
  const label = pr.number === undefined ? 'PR' : `PR #${pr.number}`
  if (pr.state !== 'open') reasons.push(`${label} is ${pr.state}, not open (head ${pr.head})`)
  if (pr.draft) reasons.push(`${label} is a draft (head ${pr.head})`)
}

function parseOptionalPrNumber(value: unknown, errors: string[]): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  errors.push('pull request "number" must be a positive integer')
  return undefined
}
