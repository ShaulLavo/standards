import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { runProcess, type ToolRun } from '../package.ts'
import { fetchAndInspectPostApprovalHistory, type GitRemoteTarget } from './git.ts'
import { parsePullRequest, type ParsedMergeContext } from './guard.ts'
import {
  candidateAuthorLogins,
  parseCandidateVerdicts,
  resolveVerdicts,
  type VerdictResolution,
} from './verdicts.ts'

const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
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

export type RepoTarget = GitRemoteTarget

export type ExplicitRepoSpec =
  | { readonly kind: 'pinned'; readonly target: RepoTarget }
  | { readonly kind: 'hostless'; readonly repo: string }

export type TargetRecheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/** Validates a plain `<owner>/<repo>` string. */
export function validateRepo(repo: string): string {
  const parts = repo.split('/')
  if (parts.length !== 2) {
    throw new GateError(`invalid repository "${repo}": expected <owner>/<repo>.`)
  }
  return validateOwnerRepo(parts[0] ?? '', parts[1] ?? '', repo)
}

/** Validates an explicit `[<host>/]<owner>/<repo>` specification. */
export function parseRepoSpec(spec: string): ExplicitRepoSpec {
  const parts = spec.split('/')
  if (parts.length === 2) {
    const [owner = '', name = ''] = parts
    return { kind: 'hostless', repo: validateOwnerRepo(owner, name, spec) }
  }
  if (parts.length === 3) {
    const [host = '', owner = '', name = ''] = parts
    const validHost = validateHost(host, `repository "${spec}"`)
    const repo = validateOwnerRepo(owner, name, spec)
    return { kind: 'pinned', target: { host: validHost, repo } }
  }
  throw new GateError(`invalid repository "${spec}": expected [<host>/]<owner>/<repo>.`)
}

/**
 * Resolves a single canonical `(host, owner/repo)` identity from `--repo` or the current checkout.
 * Hostless `<owner>/<repo>` and omitted `--repo` both resolve through `gh repo view --json nameWithOwner,url`
 * so `gh`'s configured Enterprise host and `GH_HOST` precedence apply identically to API, Git fetch, and merge.
 */
export async function resolveRepo(
  cwd: string,
  explicitRepo: ExplicitRepoSpec | undefined,
): Promise<RepoTarget> {
  if (explicitRepo?.kind === 'pinned') return explicitRepo.target
  const viewArgs =
    explicitRepo?.kind === 'hostless'
      ? ['repo', 'view', explicitRepo.repo, '--json', 'nameWithOwner,url']
      : ['repo', 'view', '--json', 'nameWithOwner,url']
  const run = await runGh(cwd, viewArgs)
  if (run.exitCode !== 0) {
    throw new GateError(
      `cannot resolve repository via gh repo view (pass --repo [<host>/]<owner>/<repo>): ${describeFailure(run)}`,
    )
  }
  const parsed = parseJson(run.stdout, 'gh repo view')
  if (
    !isRecord(parsed) ||
    typeof parsed.nameWithOwner !== 'string' ||
    typeof parsed.url !== 'string'
  ) {
    throw new GateError(
      'gh repo view returned a malformed JSON payload (expected nameWithOwner and url).',
    )
  }
  return parseResolvedRepoView(parsed.nameWithOwner, parsed.url)
}

function parseResolvedRepoView(nameWithOwner: string, rawUrl: string): RepoTarget {
  const parts = nameWithOwner.split('/')
  if (parts.length !== 2) {
    throw new GateError(`gh repo view returned invalid nameWithOwner "${nameWithOwner}".`)
  }
  const repo = validateOwnerRepo(parts[0] ?? '', parts[1] ?? '', nameWithOwner)
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new GateError(`gh repo view returned invalid repository URL "${rawUrl}".`)
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new GateError(`gh repo view returned non-HTTPS repository URL "${rawUrl}".`)
  }
  if (parsedUrl.port !== '') {
    throw new GateError(`gh repo view returned port-qualified repository URL "${rawUrl}".`)
  }
  const host = validateHost(parsedUrl.hostname, 'gh repo view url')
  const normalizedPath = parsedUrl.pathname.replace(/^\/+|\/+$/g, '').toLowerCase()
  if (normalizedPath !== repo.toLowerCase()) {
    throw new GateError(`gh repo view URL "${rawUrl}" does not match nameWithOwner "${repo}".`)
  }
  return { host, repo }
}

function validateHost(rawHost: string, label: string): string {
  const host = rawHost.toLowerCase()
  if (host.includes(':')) {
    throw new GateError(
      `invalid hostname "${rawHost}" from ${label}: port numbers are not supported.`,
    )
  }
  if (host.startsWith('www.')) {
    throw new GateError(
      `invalid hostname "${rawHost}" from ${label}: omit leading "www." so API, Git fetch, and gh pr merge target the same canonical host.`,
    )
  }
  if (!HOST_PATTERN.test(host) || !host.includes('.')) {
    throw new GateError(`invalid hostname "${rawHost}" from ${label}: expected a canonical FQDN.`)
  }
  return host
}

function validateOwnerRepo(owner: string, name: string, raw: string): string {
  if (
    !REPO_SEGMENT.test(owner) ||
    !REPO_SEGMENT.test(name) ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..'
  ) {
    throw new GateError(`invalid repository "${raw}": expected [<host>/]<owner>/<repo>.`)
  }
  return `${owner}/${name}`
}

/** Fetches every GitHub API payload and Git post-approval proof pinned to one `(host, owner/repo)`. */
export async function fetchMergeContext(
  cwd: string,
  target: RepoTarget,
  prNumber: number,
): Promise<ParsedMergeContext> {
  const { host, repo } = target
  const pullRequest = await ghApiJson(cwd, host, `repos/${repo}/pulls/${prNumber}`)
  const parsedPr = parsePullRequest(pullRequest)
  if (!parsedPr.ok) {
    throw new GateError(`malformed pull request response:\n  ${parsedPr.errors.join('\n  ')}`)
  }
  const { pr } = parsedPr
  const encodedBase = encodeURIComponent(pr.base)
  const [owner = '', name = ''] = repo.split('/')
  const [reviews, comments, branchProtectionChecks, branchRules, statusCheckRollup] =
    await Promise.all([
      fetchGraphqlPages(cwd, host, 'reviews', REVIEWS_QUERY, owner, name, prNumber),
      ghApiPaginatedArray(cwd, host, `repos/${repo}/issues/${prNumber}/comments?per_page=100`),
      fetchBranchProtectionChecks(cwd, host, repo, encodedBase),
      ghApiPaginatedArray(cwd, host, `repos/${repo}/rules/branches/${encodedBase}?per_page=100`),
      fetchGraphqlPages(cwd, host, 'statusCheckRollup', ROLLUP_QUERY, owner, name, prNumber),
    ])

  const verdictResult = await resolveFetchedVerdicts(cwd, target, reviews, comments, pr.head)
  const approvedSha =
    verdictResult.ok && verdictResult.outcome.kind === 'approved'
      ? verdictResult.outcome.sha
      : undefined

  let postApprovalHistory: unknown
  if (approvedSha !== undefined && approvedSha !== pr.head) {
    const baseSha = await fetchBaseBranchSha(cwd, target, pr.base)
    postApprovalHistory = await fetchAndInspectPostApprovalHistory(target, {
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
  target: RepoTarget,
  prNumber: number,
  expected: {
    readonly head: string
    readonly base: string
    readonly verifiedBaseSha?: string
  },
): Promise<TargetRecheckResult> {
  const pullRequest = await ghApiJson(cwd, target.host, `repos/${target.repo}/pulls/${prNumber}`)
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
  return recheckBaseSnapshot(cwd, target, expected.base, expected.verifiedBaseSha)
}

async function recheckBaseSnapshot(
  cwd: string,
  target: RepoTarget,
  base: string,
  verifiedBaseSha: string,
): Promise<TargetRecheckResult> {
  const currentBaseSha = await fetchBaseBranchSha(cwd, target, base)
  if (currentBaseSha === verifiedBaseSha) return { ok: true }
  const compare = await fetchCompare(cwd, target, verifiedBaseSha, currentBaseSha)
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
    (status !== 'ahead' && status !== 'behind' && status !== 'diverged') ||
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
  if (status === 'ahead' && behindBy === 0 && mergeBase === verifiedBaseSha) {
    return { ok: true }
  }
  return {
    ok: false,
    reason: `base branch "${base}" was rewritten from ${verifiedBaseSha} to ${currentBaseSha} before merge (compare status "${status}", behind ${behindBy})`,
  }
}

async function fetchBaseBranchSha(cwd: string, target: RepoTarget, base: string): Promise<string> {
  const endpoint = `repos/${target.repo}/git/ref/heads/${encodeRefPath(base)}`
  const payload = await ghApiJson(cwd, target.host, endpoint)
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
  target: RepoTarget,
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
        target.host,
        `repos/${target.repo}/collaborators/${encodeURIComponent(login)}/permission`,
      )
      return [login.toLowerCase(), payload]
    }),
  )
  const authorPermissions = Object.fromEntries(permissionEntries)
  return resolveVerdicts(candidateResult.candidates, authorPermissions, head)
}

/** Exact `gh` argument list for squash-merging a verified PR pinned to `(host, owner/repo)` and `head`. */
export function mergeCommandArgs(prNumber: number, head: string, target: RepoTarget): string[] {
  return [
    'pr',
    'merge',
    String(prNumber),
    '--repo',
    `${target.host}/${target.repo}`,
    '--squash',
    '--match-head-commit',
    head,
  ]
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
  host: string,
  label: string,
  query: string,
  owner: string,
  name: string,
  prNumber: number,
): Promise<unknown[]> {
  const run = await runGh(cwd, [
    'api',
    '--hostname',
    host,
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
  host: string,
  repo: string,
  encodedBase: string,
): Promise<unknown> {
  const endpoint = `repos/${repo}/branches/${encodedBase}/protection/required_status_checks`
  const run = await runGh(cwd, ['api', '--hostname', host, endpoint])
  if (run.exitCode === 0) return parseJson(run.stdout, `gh api ${endpoint}`)
  const notFound = parseHttp404(run)
  if (notFound !== undefined && PROTECTION_ABSENT_MESSAGES.has(notFound.message)) {
    return null
  }
  throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
}

async function fetchCompare(
  cwd: string,
  target: RepoTarget,
  baseRef: string,
  headSha: string,
): Promise<unknown> {
  const endpoint = `repos/${target.repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`
  const run = await runGh(cwd, ['api', '--hostname', target.host, endpoint])
  if (run.exitCode === 0) return parseJson(run.stdout, `gh api ${endpoint}`)
  const notFound = parseHttp404(run)
  if (notFound !== undefined) return notFound
  throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
}

async function ghApiJson(cwd: string, host: string, endpoint: string): Promise<unknown> {
  const run = await runGh(cwd, ['api', '--hostname', host, endpoint])
  if (run.exitCode !== 0) {
    throw new GateError(`gh api ${endpoint} failed (exit ${run.exitCode}): ${describeFailure(run)}`)
  }
  return parseJson(run.stdout, `gh api ${endpoint}`)
}

async function ghApiPaginatedArray(
  cwd: string,
  host: string,
  endpoint: string,
): Promise<unknown[]> {
  const run = await runGh(cwd, ['api', '--hostname', host, '--paginate', '--slurp', endpoint])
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
