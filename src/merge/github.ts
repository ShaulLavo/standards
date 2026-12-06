import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { runProcess, type ToolRun } from '../package.ts'
import { latestApprovalSha, parsePullRequest, type RawMergeInputs } from './guard.ts'

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PROTECTION_ABSENT_MESSAGES = new Set([
  'Branch not protected',
  'Required status checks not enabled',
])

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

/** Fetches every GitHub API payload needed to evaluate the merge guard for one PR. */
export async function fetchMergeInputs(
  cwd: string,
  repo: string,
  prNumber: number,
): Promise<RawMergeInputs> {
  const pullRequest = await ghApiJson(cwd, `repos/${repo}/pulls/${prNumber}`)
  const parsedPr = parsePullRequest(pullRequest)
  if (!parsedPr.ok) {
    throw new GateError(`malformed pull request response:\n  ${parsedPr.errors.join('\n  ')}`)
  }
  const { head, base } = parsedPr.pr
  const encodedBase = encodeURIComponent(base)
  const [reviews, comments, branchProtectionChecks, branchRules, checkRuns, commitStatus] =
    await Promise.all([
      ghApiPaginatedArray(cwd, `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`),
      ghApiPaginatedArray(cwd, `repos/${repo}/issues/${prNumber}/comments?per_page=100`),
      fetchBranchProtectionChecks(cwd, repo, encodedBase),
      ghApiPaginatedArray(cwd, `repos/${repo}/rules/branches/${encodedBase}?per_page=100`),
      ghApiPaginatedPages(cwd, `repos/${repo}/commits/${head}/check-runs?per_page=100`),
      ghApiPaginatedPages(cwd, `repos/${repo}/commits/${head}/status?per_page=100`),
    ])
  const approvedSha = latestApprovalSha(reviews, comments)
  const compare =
    approvedSha !== undefined && approvedSha !== head
      ? await fetchCompare(cwd, repo, approvedSha, head)
      : undefined
  return {
    pullRequest,
    reviews,
    comments,
    branchProtectionChecks,
    branchRules,
    checkRuns,
    commitStatus,
    compare,
  }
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
  baseSha: string,
  headSha: string,
): Promise<unknown> {
  const endpoint = `repos/${repo}/compare/${baseSha}...${headSha}`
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

async function ghApiSlurp(cwd: string, endpoint: string): Promise<unknown[]> {
  const run = await runGh(cwd, ['api', '--paginate', '--slurp', endpoint])
  if (run.exitCode !== 0) {
    throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
  }
  const pages = parseJson(run.stdout, `gh api ${endpoint}`)
  if (!Array.isArray(pages)) {
    throw new GateError(`gh api ${endpoint} returned a malformed paginated payload.`)
  }
  return pages
}

async function ghApiPaginatedArray(cwd: string, endpoint: string): Promise<unknown[]> {
  const pages = await ghApiSlurp(cwd, endpoint)
  if (!pages.every(Array.isArray)) {
    throw new GateError(`gh api ${endpoint} returned a malformed paginated array payload.`)
  }
  return pages.flat()
}

async function ghApiPaginatedPages(cwd: string, endpoint: string): Promise<unknown[]> {
  const pages = await ghApiSlurp(cwd, endpoint)
  if (pages.length === 0) {
    throw new GateError(`gh api ${endpoint} returned an empty paginated payload.`)
  }
  return pages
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
