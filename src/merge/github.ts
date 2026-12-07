import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { runProcess, type ToolRun } from '../package.ts'
import { fetchAndInspectPostApprovalHistory } from './git.ts'
import { parsePullRequest, type ParsedMergeContext } from './guard.ts'
import {
  candidateAuthorLogins,
  parseCandidateVerdicts,
  resolveVerdicts,
  type VerdictResolution,
} from './verdicts.ts'

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const FULL_SHA = /^[0-9a-f]{40}$/
const PROTECTION_ABSENT_MESSAGES = new Set([
  'Branch not protected',
  'Required status checks not enabled',
])

const REVIEWS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviews(first: 100, after: $endCursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          state
          authorAssociation
          body
          submittedAt
          lastEditedAt
          author {
            login
          }
          commit {
            oid
          }
        }
      }
    }
  }
}`

const ROLLUP_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100, after: $endCursor) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    databaseId
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    isRequired(pullRequestNumber: $pr)
                    checkSuite {
                      databaseId
                      app {
                        databaseId
                      }
                      workflowRun {
                        workflow {
                          databaseId
                        }
                      }
                    }
                  }
                  ... on StatusContext {
                    id
                    context
                    state
                    createdAt
                    isRequired(pullRequestNumber: $pr)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`

export type TargetRecheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/** Validates an explicit or resolved `owner/repo` string. */
export function validateRepo(repo: string): string {
  if (!REPO_PATTERN.test(repo)) {
    throw new GateError(`invalid repository "${repo}": expected <owner>/<repo>.`)
  }
  const [owner, name] = repo.split('/')
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new GateError(`invalid repository "${repo}": expected <owner>/<repo>.`)
  }
  return repo
}

/** Resolves `<owner>/<repo>` from `--repo` or the current checkout via `gh repo view`. */
export async function resolveRepo(cwd: string, explicitRepo: string | undefined): Promise<string> {
  if (explicitRepo !== undefined) return validateRepo(explicitRepo)
  const run = await runGh(cwd, ['repo', 'view', '--json', 'nameWithOwner'])
  if (run.exitCode !== 0) {
    throw new GateError(
      `cannot resolve repository via gh repo view (pass --repo <owner/repo>): ${describeFailure(run)}`,
    )
  }
  const parsed = parseJson(run.stdout, 'gh repo view')
  if (!isRecord(parsed) || typeof parsed.nameWithOwner !== 'string') {
    throw new GateError('gh repo view returned a malformed JSON payload.')
  }
  return validateRepo(parsed.nameWithOwner)
}

/** Fetches every GitHub API payload and Git post-approval proof needed to evaluate the merge guard once. */
export async function fetchMergeContext(
  cwd: string,
  repo: string,
  prNumber: number,
): Promise<ParsedMergeContext> {
  const pullRequest = await ghApiJson(cwd, `repos/${repo}/pulls/${prNumber}`)
  const parsedPr = parsePullRequest(pullRequest)
  if (!parsedPr.ok) {
    throw new GateError(`malformed pull request response:\n  ${parsedPr.errors.join('\n  ')}`)
  }
  const { pr } = parsedPr
  const encodedBase = encodeURIComponent(pr.base)
  const [owner = '', name = ''] = repo.split('/')
  const [reviews, comments, branchProtectionChecks, branchRules, statusCheckRollup] =
    await Promise.all([
      fetchGraphqlPages(cwd, 'reviews', REVIEWS_QUERY, owner, name, prNumber),
      ghApiPaginatedArray(cwd, `repos/${repo}/issues/${prNumber}/comments?per_page=100`),
      fetchBranchProtectionChecks(cwd, repo, encodedBase),
      ghApiPaginatedArray(cwd, `repos/${repo}/rules/branches/${encodedBase}?per_page=100`),
      fetchGraphqlPages(cwd, 'statusCheckRollup', ROLLUP_QUERY, owner, name, prNumber),
    ])

  const verdictResult = await resolveFetchedVerdicts(cwd, repo, reviews, comments, pr.head)
  const approvedSha =
    verdictResult.ok && verdictResult.outcome.kind === 'approved'
      ? verdictResult.outcome.sha
      : undefined

  let postApprovalHistory: unknown
  if (approvedSha !== undefined && approvedSha !== pr.head) {
    const baseSha = await fetchBaseBranchSha(cwd, repo, pr.base)
    postApprovalHistory = await fetchAndInspectPostApprovalHistory(repo, {
      approvedSha,
      head: pr.head,
      baseSha,
    })
  }

  return {
    pr,
    verdictResult,
    branchProtectionChecks,
    branchRules,
    statusCheckRollup,
    postApprovalHistory,
  }
}

/**
 * Re-verifies PR state, head, base branch target, and (when a base merge was verified) that the
 * verified base snapshot is still an ancestor of `refs/heads/<base>` right before squash-merging.
 */
export async function recheckMergeTarget(
  cwd: string,
  repo: string,
  prNumber: number,
  expected: {
    readonly head: string
    readonly base: string
    readonly verifiedBaseSha?: string
  },
): Promise<TargetRecheckResult> {
  const pullRequest = await ghApiJson(cwd, `repos/${repo}/pulls/${prNumber}`)
  const parsedPr = parsePullRequest(pullRequest)
  if (!parsedPr.ok) {
    throw new GateError(
      `malformed pull request response during pre-merge recheck:\n  ${parsedPr.errors.join('\n  ')}`,
    )
  }
  const { pr } = parsedPr
  if (pr.state !== 'open') {
    return { ok: false, reason: `PR #${prNumber} is now ${pr.state}, not open` }
  }
  if (pr.draft) {
    return { ok: false, reason: `PR #${prNumber} was converted to draft before merge` }
  }
  if (pr.head !== expected.head) {
    return {
      ok: false,
      reason: `PR #${prNumber} head changed from ${expected.head} to ${pr.head} before merge`,
    }
  }
  if (pr.base !== expected.base) {
    return {
      ok: false,
      reason: `PR #${prNumber} base branch retargeted from "${expected.base}" to "${pr.base}" before merge`,
    }
  }
  if (expected.verifiedBaseSha === undefined) return { ok: true }
  return recheckBaseSnapshot(cwd, repo, expected.base, expected.verifiedBaseSha)
}

async function recheckBaseSnapshot(
  cwd: string,
  repo: string,
  base: string,
  verifiedBaseSha: string,
): Promise<TargetRecheckResult> {
  const currentBaseSha = await fetchBaseBranchSha(cwd, repo, base)
  if (currentBaseSha === verifiedBaseSha) return { ok: true }
  const compare = await fetchCompare(cwd, repo, verifiedBaseSha, currentBaseSha)
  if (isRecord(compare) && compare.status === '404' && typeof compare.message === 'string') {
    return {
      ok: false,
      reason: `base branch "${base}" was rewritten from ${verifiedBaseSha} to ${currentBaseSha} before merge (GitHub compare returned 404: ${compare.message})`,
    }
  }
  return verifyBaseFastForward(compare, base, verifiedBaseSha, currentBaseSha)
}

function verifyBaseFastForward(
  compare: unknown,
  base: string,
  verifiedBaseSha: string,
  currentBaseSha: string,
): TargetRecheckResult {
  if (!isRecord(compare)) {
    throw new GateError(
      `compare response for base branch "${base}" (${verifiedBaseSha}...${currentBaseSha}) must be a JSON object.`,
    )
  }
  const status = compare.status
  const behindBy = compare.behind_by
  const mergeBase = isRecord(compare.merge_base_commit) ? compare.merge_base_commit.sha : undefined
  if (
    (status !== 'ahead' &&
      status !== 'behind' &&
      status !== 'diverged' &&
      status !== 'identical') ||
    typeof behindBy !== 'number' ||
    !Number.isSafeInteger(behindBy) ||
    behindBy < 0 ||
    typeof mergeBase !== 'string' ||
    !FULL_SHA.test(mergeBase)
  ) {
    throw new GateError(
      `compare response for base branch "${base}" (${verifiedBaseSha}...${currentBaseSha}) is malformed.`,
    )
  }
  if (
    (status === 'ahead' || status === 'identical') &&
    behindBy === 0 &&
    mergeBase === verifiedBaseSha
  ) {
    return { ok: true }
  }
  return {
    ok: false,
    reason: `base branch "${base}" was rewritten from ${verifiedBaseSha} to ${currentBaseSha} before merge (compare status "${status}", behind ${behindBy})`,
  }
}

async function fetchBaseBranchSha(cwd: string, repo: string, base: string): Promise<string> {
  const endpoint = `repos/${repo}/git/ref/heads/${encodeRefPath(base)}`
  const payload = await ghApiJson(cwd, endpoint)
  if (!isRecord(payload)) {
    throw new GateError(
      `gh api ${endpoint} did not return a single ref object for "refs/heads/${base}".`,
    )
  }
  const expectedRef = `refs/heads/${base}`
  if (payload.ref !== expectedRef) {
    throw new GateError(
      `gh api ${endpoint} returned ref "${String(payload.ref)}" instead of "${expectedRef}".`,
    )
  }
  const object = isRecord(payload.object) ? payload.object : undefined
  const sha =
    object !== undefined && object.type === 'commit' && typeof object.sha === 'string'
      ? object.sha
      : undefined
  if (sha === undefined || !FULL_SHA.test(sha)) {
    throw new GateError(
      `gh api ${endpoint} did not return a 40-character commit SHA for "${expectedRef}".`,
    )
  }
  return sha
}

function encodeRefPath(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/')
}

async function resolveFetchedVerdicts(
  cwd: string,
  repo: string,
  reviews: unknown,
  comments: unknown,
  head: string,
): Promise<VerdictResolution> {
  const candidateResult = parseCandidateVerdicts(reviews, comments)
  if (!candidateResult.ok) return candidateResult
  const logins = candidateAuthorLogins(candidateResult.candidates)
  const permissionEntries = await Promise.all(
    logins.map(async (login): Promise<[string, unknown]> => {
      const payload = await ghApiJson(
        cwd,
        `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
      )
      return [login.toLowerCase(), payload]
    }),
  )
  const authorPermissions = Object.fromEntries(permissionEntries)
  return resolveVerdicts(candidateResult.candidates, authorPermissions, head)
}

/** Exact `gh` argument list for squash-merging a verified PR at `head`. */
export function mergeCommandArgs(
  prNumber: number,
  head: string,
  explicitRepo: string | undefined,
): string[] {
  const repoArgs = explicitRepo === undefined ? [] : ['--repo', explicitRepo]
  return ['pr', 'merge', String(prNumber)]
    .concat(repoArgs)
    .concat(['--squash', '--match-head-commit', head])
}

/** Executes `gh pr merge ...` and fails closed on any non-zero exit. */
export async function executeMerge(cwd: string, args: readonly string[]): Promise<string> {
  const run = await runGh(cwd, args)
  if (run.exitCode !== 0) {
    throw new GateError(`gh pr merge failed (exit ${run.exitCode}): ${describeFailure(run)}`)
  }
  return run.stdout
}

async function fetchGraphqlPages(
  cwd: string,
  label: string,
  query: string,
  owner: string,
  name: string,
  prNumber: number,
): Promise<unknown[]> {
  const run = await runGh(cwd, [
    'api',
    'graphql',
    '--paginate',
    '--slurp',
    '-F',
    `owner=${owner}`,
    '-F',
    `name=${name}`,
    '-F',
    `pr=${prNumber}`,
    '-f',
    `query=${query}`,
  ])
  if (run.exitCode !== 0) {
    throw new GateError(
      `gh api graphql ${label} failed (exit ${run.exitCode}): ${describeFailure(run)}`,
    )
  }
  const pages = parseJson(run.stdout, `gh api graphql ${label}`)
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new GateError(`gh api graphql ${label} returned an empty or malformed payload.`)
  }
  return pages
}

async function fetchBranchProtectionChecks(
  cwd: string,
  repo: string,
  encodedBase: string,
): Promise<unknown> {
  const endpoint = `repos/${repo}/branches/${encodedBase}/protection/required_status_checks`
  const run = await runGh(cwd, ['api', endpoint])
  if (run.exitCode === 0) return parseJson(run.stdout, `gh api ${endpoint}`)
  const notFound = parseHttp404(run)
  if (notFound !== undefined && PROTECTION_ABSENT_MESSAGES.has(notFound.message)) {
    return null
  }
  throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
}

async function fetchCompare(
  cwd: string,
  repo: string,
  baseRef: string,
  headSha: string,
): Promise<unknown> {
  const endpoint = `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`
  const run = await runGh(cwd, ['api', endpoint])
  if (run.exitCode === 0) return parseJson(run.stdout, `gh api ${endpoint}`)
  const notFound = parseHttp404(run)
  if (notFound !== undefined) return notFound
  throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
}

async function ghApiJson(cwd: string, endpoint: string): Promise<unknown> {
  const run = await runGh(cwd, ['api', endpoint])
  if (run.exitCode !== 0) {
    throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
  }
  return parseJson(run.stdout, `gh api ${endpoint}`)
}

async function ghApiPaginatedArray(cwd: string, endpoint: string): Promise<unknown[]> {
  const run = await runGh(cwd, ['api', '--paginate', '--slurp', endpoint])
  if (run.exitCode !== 0) {
    throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
  }
  const pages = parseJson(run.stdout, `gh api ${endpoint}`)
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new GateError(`gh api ${endpoint} returned a malformed paginated array payload.`)
  }
  return pages.flat()
}

function runGh(cwd: string, args: readonly string[]): Promise<ToolRun> {
  return runProcess('gh', 'gh', args, cwd)
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new GateError(`${label} returned truncated or malformed JSON.`)
  }
}

function parseHttp404(
  run: ToolRun,
): { readonly status: '404'; readonly message: string } | undefined {
  let body: unknown
  try {
    body = JSON.parse(run.stdout)
  } catch {
    return undefined
  }
  if (!isRecord(body) || typeof body.message !== 'string') return undefined
  const is404 = body.status === '404' || run.stderr.includes('(HTTP 404)')
  if (!is404) return undefined
  return { status: '404', message: body.message }
}

function describeFailure(run: ToolRun): string {
  const detail = [run.stderr.trim(), run.stdout.trim()].filter((part) => part !== '').join('\n')
  return detail === '' ? 'no output' : detail
}
